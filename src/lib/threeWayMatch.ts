import {
  DocumentRecord,
  GeneratedMatchException,
  LineItemRecord,
  MatchOutcome,
  ThreeWayLineStatus,
  ThreeWayMatchLine,
  ThreeWayMatchResult,
  UnitConversionRule,
} from '../types/ap.ts';
import {
  absDecimal,
  addDecimal,
  ExactDecimal,
  formatDecimal,
  formatQty,
  mulDecimal,
  parseDecimal,
  roundToCents,
  subDecimal,
  tryParseDecimal,
} from './decimal.ts';
import { normalizeSku, normalizeUom } from './extractionValidator.ts';
import { convertUomAmount } from './uomConversion.ts';

export interface ThreeWayToleranceConfig {
  /** Exact decimal string tolerance for unit price variance (e.g. "0.00" or "0.05") */
  unitPriceTolerance: string;
  /** Exact decimal string tolerance for quantity variance (e.g. "0") */
  quantityTolerance: string;
  /** Exact decimal string tolerance for tax amount variance (e.g. "0.05") */
  taxTolerance?: string;
  /** Exact decimal string tolerance for freight/shipping variance (e.g. "0.00") */
  freightTolerance?: string;
}

export interface ThreeWayMatchContext {
  tolerances?: ThreeWayToleranceConfig;
  unitConversions?: UnitConversionRule[];
  /** Other invoices in the same organization for deterministic duplicate invoice detection */
  existingInvoices?: DocumentRecord[];
}

export const DEFAULT_TOLERANCE: ThreeWayToleranceConfig = {
  unitPriceTolerance: '0.00',
  quantityTolerance: '0',
  taxTolerance: '0.02',
  freightTolerance: '0.00',
};

const DESCRIPTION_STOPWORDS = new Set([
  'THE',
  'AND',
  'FOR',
  'WITH',
  'PER',
  'PACK',
  'BOX',
  'CASE',
  'EACH',
  'UNIT',
  'PCS',
  'OF',
  'IN',
  'TO',
]);

export function normalizeVendorName(name: string | null | undefined): string {
  if (!name) return '';
  return name
    .toUpperCase()
    .replace(/\b(INC|INCORPORATED|CORP|CORPORATION|LLC|LTD|LIMITED|CO|COMPANY|LP|LLP)\b\.?/g, '')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

export function normalizeTaxId(taxId: string | null | undefined): string {
  if (!taxId) return '';
  return taxId.replace(/[^A-Z0-9]/gi, '').toUpperCase();
}

function tokenizeDescription(desc: string): Set<string> {
  const tokens = desc
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 && !DESCRIPTION_STOPWORDS.has(t));
  return new Set(tokens);
}

/**
 * Deterministic Jaccard token similarity between two item descriptions (0..1).
 */
export function computeDescriptionSimilarity(a: string, b: string): number {
  const setA = tokenizeDescription(a);
  const setB = tokenizeDescription(b);
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function vendorsMatch(invoice: DocumentRecord, po: DocumentRecord): {
  matched: boolean;
  reason: string;
} {
  const invTax = normalizeTaxId(invoice.extraction.vendorTaxId);
  const poTax = normalizeTaxId(po.extraction.vendorTaxId);

  if (invTax && poTax && invTax !== poTax) {
    return {
      matched: false,
      reason: `Vendor Tax ID mismatch: Invoice has "${invoice.extraction.vendorTaxId}", PO has "${po.extraction.vendorTaxId}".`,
    };
  }

  const invName = normalizeVendorName(invoice.extraction.vendorName);
  const poName = normalizeVendorName(po.extraction.vendorName);

  if (!invName || !poName) {
    return {
      matched: false,
      reason: 'Vendor name is missing on either the invoice or purchase order.',
    };
  }

  if (invName === poName) {
    return { matched: true, reason: 'Normalized vendor names match exactly.' };
  }

  // Allow clear prefix/containment match if Tax IDs match or one has division suffix
  const sim = computeDescriptionSimilarity(invName, poName);
  if (sim >= 0.75 || (invTax && poTax && invTax === poTax)) {
    return { matched: true, reason: 'Vendor identity verified via Tax ID and normalized name.' };
  }

  return {
    matched: false,
    reason: `Vendor mismatch: Invoice supplier "${invoice.extraction.vendorName}" does not match PO supplier "${po.extraction.vendorName}".`,
  };
}

interface AggregatedReceiptLine {
  sku: string | null;
  description: string;
  uom: string;
  totalReceivedQty: ExactDecimal;
  receiptDocIds: string[];
  uomConversionConflict?: string;
}

function aggregateReceiptLines(
  receipts: DocumentRecord[],
  rules: UnitConversionRule[],
): AggregatedReceiptLine[] {
  const byKey = new Map<string, AggregatedReceiptLine>();

  for (const receipt of receipts) {
    for (const line of receipt.extraction.lineItems) {
      const normSku = normalizeSku(line.normalizedSku ?? line.vendorSku);
      const key = normSku ?? `DESC:${line.description.trim().toUpperCase()}`;
      const lineUom = normalizeUom(line.normalizedUom ?? line.rawUom).normalized;
      const lineQty = tryParseDecimal(line.quantity) ?? 0n;

      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          sku: normSku,
          description: line.description,
          uom: lineUom,
          totalReceivedQty: lineQty,
          receiptDocIds: [receipt.id],
        });
      } else {
        if (!existing.receiptDocIds.includes(receipt.id)) {
          existing.receiptDocIds.push(receipt.id);
        }
        if (existing.uom === lineUom) {
          existing.totalReceivedQty = addDecimal(existing.totalReceivedQty, lineQty);
        } else {
          const conv = convertUomAmount({
            quantity: lineQty,
            fromUom: lineUom,
            toUom: existing.uom,
            sku: normSku,
            rules,
          });
          if (conv.ok && conv.convertedQty !== null) {
            existing.totalReceivedQty = addDecimal(existing.totalReceivedQty, conv.convertedQty);
          } else {
            existing.uomConversionConflict =
              conv.reason ?? `Cannot aggregate receipt UOM ${lineUom} into ${existing.uom}.`;
          }
        }
      }
    }
  }

  return Array.from(byKey.values());
}

function detectDuplicateInvoice(
  invoice: DocumentRecord,
  existingInvoices: DocumentRecord[],
): DocumentRecord | null {
  const invNum = invoice.extraction.documentNumber?.trim().toUpperCase();
  const invVendor = normalizeVendorName(invoice.extraction.vendorName);

  for (const other of existingInvoices) {
    if (other.id === invoice.id || other.documentType !== 'invoice') continue;
    // Exact SHA-256 binary match
    if (invoice.sha256Hash && other.sha256Hash && invoice.sha256Hash === other.sha256Hash) {
      return other;
    }
    // Same vendor + same invoice number
    const otherNum = other.extraction.documentNumber?.trim().toUpperCase();
    const otherVendor = normalizeVendorName(other.extraction.vendorName);
    if (invNum && otherNum && invNum === otherNum && invVendor && otherVendor && invVendor === otherVendor) {
      return other;
    }
  }
  return null;
}

/**
 * Pure deterministic three-way matching engine comparing:
 *   Supplier Invoice <-> Purchase Order <-> One or more Goods Receipts (Packing Slips)
 *
 * Uses strictly BigInt fixed-point decimal arithmetic (`src/lib/decimal.ts`).
 * Never auto-approves; returns explicit structured outcomes, explanations,
 * and evidence records ready for PostgreSQL persistence.
 */
export function runThreeWayMatch(
  invoice: DocumentRecord,
  purchaseOrder: DocumentRecord | null,
  packingSlipsInput: DocumentRecord | DocumentRecord[] | null,
  tolerancesOrContext: ThreeWayToleranceConfig | ThreeWayMatchContext = DEFAULT_TOLERANCE,
): ThreeWayMatchResult {
  const ctx: ThreeWayMatchContext =
    'unitPriceTolerance' in tolerancesOrContext
      ? { tolerances: tolerancesOrContext }
      : tolerancesOrContext;

  const tolerances: ThreeWayToleranceConfig = {
    ...DEFAULT_TOLERANCE,
    ...(ctx.tolerances ?? {}),
  };
  const unitConversions = ctx.unitConversions ?? [];
  const existingInvoices = ctx.existingInvoices ?? [];

  const receipts: DocumentRecord[] = Array.isArray(packingSlipsInput)
    ? packingSlipsInput
    : packingSlipsInput
      ? [packingSlipsInput]
      : [];

  const poRef =
    invoice.extraction.poReference?.trim() ||
    purchaseOrder?.extraction.documentNumber?.trim() ||
    'UNLINKED';
  const vendorName = invoice.extraction.vendorName?.trim() || 'Unknown Supplier';
  const invoiceNumber = invoice.extraction.documentNumber?.trim() || invoice.originalFilename;

  const exceptions: string[] = [];
  const structuredExceptions: GeneratedMatchException[] = [];

  const addException = (ex: Omit<GeneratedMatchException, 'documentNumber' | 'supplierName' | 'poReference'>) => {
    exceptions.push(ex.explanation);
    structuredExceptions.push({
      documentNumber: invoiceNumber,
      supplierName: vendorName,
      poReference: poRef,
      ...ex,
    });
  };

  const priceTol = parseDecimal(tolerances.unitPriceTolerance);
  const qtyTol = parseDecimal(tolerances.quantityTolerance);
  const taxTol = parseDecimal(tolerances.taxTolerance ?? '0.02');
  const freightTol = parseDecimal(tolerances.freightTolerance ?? '0.00');

  const invHeaderTotal = tryParseDecimal(invoice.extraction.totalAmount) ?? 0n;

  // 1. Duplicate Invoice Detection (highest priority financial control)
  const duplicateDoc = detectDuplicateInvoice(invoice, existingInvoices);
  const hasDuplicateIssue = invoice.extraction.issues.some((i) => i.code === 'DUPLICATE_DOCUMENT_HASH');
  if (duplicateDoc || hasDuplicateIssue) {
    const dupDesc = duplicateDoc
      ? `Duplicate invoice detected: matches existing invoice ${duplicateDoc.extraction.documentNumber ?? duplicateDoc.originalFilename} (Doc ID ${duplicateDoc.id}) from ${vendorName}.`
      : `Duplicate source file detected: identical SHA-256 hash (${invoice.sha256Hash.slice(0, 12)}) already exists in organization.`;

    addException({
      category: 'DUPLICATE_INVOICE',
      severity: 'critical',
      amountAffected: formatDecimal(invHeaderTotal, 2),
      expectedValue: 'Unique vendor invoice',
      actualValue: duplicateDoc
        ? `Duplicate of ${duplicateDoc.extraction.documentNumber ?? duplicateDoc.id}`
        : `Duplicate SHA-256 ${invoice.sha256Hash.slice(0, 12)}`,
      explanation: dupDesc,
      evidence: {
        duplicateDocumentId: duplicateDoc?.id ?? null,
        duplicateDocumentNumber: duplicateDoc?.extraction.documentNumber ?? null,
        sha256Hash: invoice.sha256Hash,
      },
    });
  }

  // 2. Insufficient evidence check (missing critical invoice fields or no line items)
  const missingCriticalInvoiceFields =
    !invoice.extraction.vendorName ||
    !invoice.extraction.documentNumber ||
    invoice.extraction.lineItems.length === 0;

  if (missingCriticalInvoiceFields) {
    addException({
      category: 'INSUFFICIENT_EVIDENCE',
      severity: 'critical',
      amountAffected: formatDecimal(invHeaderTotal, 2),
      expectedValue: 'Vendor name, invoice number, and line items',
      actualValue: `Vendor=${invoice.extraction.vendorName ?? 'MISSING'}, Doc#=${invoice.extraction.documentNumber ?? 'MISSING'}, Lines=${invoice.extraction.lineItems.length}`,
      explanation:
        'Invoice lacks required structured evidence (vendor name, invoice number, or line items) and cannot be deterministically matched.',
      evidence: {
        vendorName: invoice.extraction.vendorName,
        documentNumber: invoice.extraction.documentNumber,
        lineItemCount: invoice.extraction.lineItems.length,
      },
    });
  }

  // 3. Purchase Order Linkage Check
  if (!purchaseOrder) {
    addException({
      category: 'UNLINKED_PO',
      severity: 'critical',
      amountAffected: formatDecimal(invHeaderTotal, 2),
      expectedValue: invoice.extraction.poReference
        ? `Existing PO ${invoice.extraction.poReference}`
        : 'Valid Purchase Order reference',
      actualValue: invoice.extraction.poReference
        ? `PO ${invoice.extraction.poReference} not found`
        : 'No PO reference on invoice',
      explanation: invoice.extraction.poReference
        ? `No Purchase Order found in this organization matching PO reference "${invoice.extraction.poReference}".`
        : 'Supplier invoice does not reference a Purchase Order (unlinked PO).',
      evidence: { poReference: invoice.extraction.poReference },
    });
  }

  // 4. Vendor Identity Matching (Invoice vs PO)
  let hasVendorException = false;
  if (purchaseOrder) {
    const vCheck = vendorsMatch(invoice, purchaseOrder);
    if (!vCheck.matched) {
      hasVendorException = true;
      addException({
        category: 'VENDOR_EXCEPTION',
        severity: 'critical',
        amountAffected: formatDecimal(invHeaderTotal, 2),
        expectedValue: `${purchaseOrder.extraction.vendorName ?? 'Unknown'} (${purchaseOrder.extraction.vendorTaxId ?? 'No EIN'})`,
        actualValue: `${invoice.extraction.vendorName ?? 'Unknown'} (${invoice.extraction.vendorTaxId ?? 'No EIN'})`,
        explanation: vCheck.reason,
        evidence: {
          invoiceVendor: invoice.extraction.vendorName,
          invoiceTaxId: invoice.extraction.vendorTaxId,
          poVendor: purchaseOrder.extraction.vendorName,
          poTaxId: purchaseOrder.extraction.vendorTaxId,
        },
      });
    }
  }

  // 5. Goods Receipt Linkage Check
  if (purchaseOrder && receipts.length === 0) {
    addException({
      category: 'MISSING_GOODS_RECEIPT',
      severity: 'critical',
      amountAffected: formatDecimal(invHeaderTotal, 2),
      expectedValue: `Warehouse Goods Receipt / Packing Slip for ${poRef}`,
      actualValue: '0 Goods Receipts recorded',
      explanation: `Missing Warehouse Goods Receipt / Packing Slip for Purchase Order "${poRef}". Receiving confirmation is required prior to approval.`,
      evidence: { poReference: poRef, poDocId: purchaseOrder.id },
    });
  }

  // 6. Line-Item Three-Way Comparison (SKU normalization, Description candidate fallback, UOM conversion, Partial Receipts)
  const poLines = purchaseOrder?.extraction.lineItems ?? [];
  const aggregatedReceipts = aggregateReceiptLines(receipts, unitConversions);

  const poBySku = new Map<string, LineItemRecord>();
  for (const line of poLines) {
    const sku = normalizeSku(line.normalizedSku ?? line.vendorSku);
    if (sku) poBySku.set(sku, line);
  }

  const receiptBySku = new Map<string, AggregatedReceiptLine>();
  for (const rec of aggregatedReceipts) {
    if (rec.sku) receiptBySku.set(rec.sku, rec);
  }

  const lines: ThreeWayMatchLine[] = [];
  let totalInvoicedLines = 0n;
  let totalPoExpectedLines = 0n;

  let hasQtyException = false;
  let hasPriceException = false;
  let hasWithinTolerance = false;
  let hasManualReview = false;
  let hasInsufficientEvidenceLine = false;

  const countedPoKeys = new Set<string>();
  const skuOccurrenceCount = new Map<string, number>();
  for (const rawInvLine of invoice.extraction.lineItems) {
    const s = normalizeSku(rawInvLine.normalizedSku ?? rawInvLine.vendorSku);
    if (s) skuOccurrenceCount.set(s, (skuOccurrenceCount.get(s) ?? 0) + 1);
  }
  const aggregatedInvoicedByPoLine = new Map<
    string,
    {
      sku: string;
      lineCount: number;
      totalInvoicedQty: ExactDecimal;
      poQty: ExactDecimal | null;
      receivedQty: ExactDecimal | null;
      poUnitPrice: ExactDecimal;
      targetUom: string;
    }
  >();

  for (const invLine of invoice.extraction.lineItems) {
    const invSku = normalizeSku(invLine.normalizedSku ?? invLine.vendorSku);
    const invUom = normalizeUom(invLine.normalizedUom ?? invLine.rawUom).normalized;
    const invQty = tryParseDecimal(invLine.quantity) ?? 0n;
    const invUnitPrice = tryParseDecimal(invLine.unitPrice) ?? 0n;
    const invExtended = roundToCents(mulDecimal(invQty, invUnitPrice));
    totalInvoicedLines = addDecimal(totalInvoicedLines, invExtended);

    // Match against PO line: exact normalized SKU first, then description similarity candidate
    let poLine: LineItemRecord | null = invSku ? (poBySku.get(invSku) ?? null) : null;
    let matchMethod: ThreeWayMatchLine['matchMethod'] = poLine ? 'exact_sku' : 'unmatched';
    let descSimilarity: number | undefined;

    if (!poLine && poLines.length > 0) {
      let bestScore = 0;
      let bestCandidate: LineItemRecord | null = null;
      for (const candidate of poLines) {
        const score = computeDescriptionSimilarity(invLine.description, candidate.description);
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = candidate;
        }
      }
      if (bestCandidate && bestScore >= 0.45) {
        poLine = bestCandidate;
        matchMethod = 'description_candidate';
        descSimilarity = Math.round(bestScore * 100) / 100;
      }
    }

    const matchedPoSku = poLine ? normalizeSku(poLine.normalizedSku ?? poLine.vendorSku) : null;

    // Match against aggregated Goods Receipt lines (exact invoice SKU -> matched PO SKU -> description similarity)
    let recLine: AggregatedReceiptLine | null =
      (invSku ? receiptBySku.get(invSku) : null) ??
      (matchedPoSku ? receiptBySku.get(matchedPoSku) : null) ??
      null;

    if (!recLine && aggregatedReceipts.length > 0) {
      let bestScore = 0;
      let bestCandidate: AggregatedReceiptLine | null = null;
      for (const candidate of aggregatedReceipts) {
        const score = computeDescriptionSimilarity(invLine.description, candidate.description);
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = candidate;
        }
      }
      if (bestCandidate && bestScore >= 0.45) {
        recLine = bestCandidate;
      }
    }

    const poUom = poLine ? normalizeUom(poLine.normalizedUom ?? poLine.rawUom).normalized : null;
    const recUom = recLine ? recLine.uom : null;

    const poQtyRaw = poLine ? tryParseDecimal(poLine.quantity) ?? 0n : null;
    const poPriceRaw = poLine ? tryParseDecimal(poLine.unitPrice) ?? 0n : null;

    // Convert invoice qty/price into PO UOM if UOMs differ
    let invQtyInPoUom = invQty;
    let invPriceInPoUom = invUnitPrice;
    let uomConversionApplied: string | null = null;
    let uomError: string | null = null;

    if (poLine && poUom && invUom !== poUom) {
      const conv = convertUomAmount({
        quantity: invQty,
        unitPrice: invUnitPrice,
        fromUom: invUom,
        toUom: poUom,
        sku: matchedPoSku ?? invSku,
        rules: unitConversions,
      });
      if (conv.ok && conv.convertedQty !== null && conv.convertedUnitPrice !== null) {
        invQtyInPoUom = conv.convertedQty;
        invPriceInPoUom = conv.convertedUnitPrice;
        uomConversionApplied = conv.appliedRuleDescription;
      } else {
        uomError = conv.reason ?? `UOM mismatch (${invUom} vs PO ${poUom}) without conversion rule.`;
      }
    }

    // Convert received qty into PO UOM (or invoice UOM if no PO)
    const targetUom = poUom ?? invUom;
    let recQtyInTargetUom: ExactDecimal | null = recLine ? recLine.totalReceivedQty : null;
    if (recLine && recLine.uomConversionConflict) {
      uomError = recLine.uomConversionConflict;
    } else if (recLine && recUom && recUom !== targetUom) {
      const recConv = convertUomAmount({
        quantity: recLine.totalReceivedQty,
        fromUom: recUom,
        toUom: targetUom,
        sku: matchedPoSku ?? invSku,
        rules: unitConversions,
      });
      if (recConv.ok && recConv.convertedQty !== null) {
        recQtyInTargetUom = recConv.convertedQty;
        if (!uomConversionApplied && recConv.appliedRuleDescription) {
          uomConversionApplied = `Receipt: ${recConv.appliedRuleDescription}`;
        }
      } else {
        uomError =
          recConv.reason ?? `Receipt UOM (${recUom}) does not match PO UOM (${targetUom}).`;
      }
    }

    const baselineQty = recQtyInTargetUom ?? poQtyRaw ?? 0n;
    const baselinePrice = poPriceRaw ?? invPriceInPoUom;
    const expectedLineAmount = poLine ? roundToCents(mulDecimal(baselineQty, baselinePrice)) : 0n;
    const poAggregateKey = poLine ? poLine.id || matchedPoSku || `PO-LN-${poLine.lineNumber}` : null;
    if (poAggregateKey && !countedPoKeys.has(poAggregateKey)) {
      countedPoKeys.add(poAggregateKey);
      totalPoExpectedLines = addDecimal(totalPoExpectedLines, expectedLineAmount);
    }

    if (poAggregateKey && !uomError) {
      const existingAgg = aggregatedInvoicedByPoLine.get(poAggregateKey);
      if (!existingAgg) {
        aggregatedInvoicedByPoLine.set(poAggregateKey, {
          sku: matchedPoSku ?? invSku ?? invLine.vendorSku ?? `LINE-${invLine.lineNumber}`,
          lineCount: 1,
          totalInvoicedQty: invQtyInPoUom,
          poQty: poQtyRaw,
          receivedQty: recQtyInTargetUom,
          poUnitPrice: baselinePrice,
          targetUom,
        });
      } else {
        existingAgg.lineCount += 1;
        existingAgg.totalInvoicedQty = addDecimal(existingAgg.totalInvoicedQty, invQtyInPoUom);
      }
    }

    let status: ThreeWayLineStatus = 'matched';
    let qtyVariance = 0n;
    let priceVariance = 0n;
    const amountVariance = subDecimal(invExtended, expectedLineAmount);
    const backorderQty =
      poQtyRaw !== null && recQtyInTargetUom !== null && poQtyRaw > recQtyInTargetUom
        ? subDecimal(poQtyRaw, recQtyInTargetUom)
        : 0n;

    let lineExplanation = 'Exact three-way line match.';
    const displaySku = invSku ?? invLine.vendorSku ?? `LINE-${invLine.lineNumber}`;

    if (!poLine) {
      status = 'missing_po_line';
      if (purchaseOrder) {
        hasManualReview = true;
        lineExplanation = `Line SKU "${displaySku}" (${invLine.description}) is billed on the invoice but not present on Purchase Order ${poRef}.`;
        addException({
          category: 'MANUAL_REVIEW_REQUIRED',
          severity: 'critical',
          amountAffected: formatDecimal(invExtended, 2),
          expectedValue: 'Authorized PO line item',
          actualValue: `${displaySku} · ${formatQty(invQty)} ${invUom} @ $${formatDecimal(invUnitPrice, 2)}`,
          explanation: lineExplanation,
          evidence: { sku: displaySku, lineNumber: invLine.lineNumber, invoiceAmount: formatDecimal(invExtended, 2) },
        });
      } else {
        lineExplanation = 'Purchase Order not linked.';
      }
    } else if (uomError) {
      status = 'uom_mismatch';
      hasQtyException = true;
      lineExplanation = `SKU ${displaySku}: ${uomError}`;
      addException({
        category: 'QUANTITY_EXCEPTION',
        severity: 'critical',
        amountAffected: formatDecimal(absDecimal(amountVariance) > 0n ? absDecimal(amountVariance) : invExtended, 2),
        expectedValue: `${formatQty(poQtyRaw)} ${poUom}`,
        actualValue: `${formatQty(invQty)} ${invUom}`,
        explanation: lineExplanation,
        evidence: {
          sku: displaySku,
          invoiceUom: invUom,
          poUom,
          receiptUom: recUom,
          reason: uomError,
        },
      });
    } else if (!recLine) {
      status = 'missing_receipt_line';
      if (receipts.length > 0) {
        hasQtyException = true;
        qtyVariance = invQtyInPoUom;
        lineExplanation = `SKU ${displaySku}: Invoiced ${formatQty(invQtyInPoUom)} ${targetUom}, but item is absent from linked Goods Receipt(s).`;
        addException({
          category: 'QUANTITY_EXCEPTION',
          severity: 'critical',
          amountAffected: formatDecimal(invExtended, 2),
          expectedValue: `0 ${targetUom} received`,
          actualValue: `${formatQty(invQtyInPoUom)} ${targetUom} invoiced`,
          explanation: lineExplanation,
          evidence: { sku: displaySku, poQty: formatQty(poQtyRaw), receivedQty: '0', invoicedQty: formatQty(invQtyInPoUom) },
        });
      } else {
        lineExplanation = 'No Goods Receipt linked yet.';
      }
    } else {
      // Compare invoiced quantity against received quantity AND ordered quantity
      qtyVariance = subDecimal(invQtyInPoUom, recQtyInTargetUom!);
      priceVariance = subDecimal(invPriceInPoUom, poPriceRaw!);

      const overOrdered = poQtyRaw !== null && subDecimal(invQtyInPoUom, poQtyRaw) > qtyTol;
      const exceedsReceived = absDecimal(qtyVariance) > qtyTol;
      const qtyWithinTol = absDecimal(qtyVariance) > 0n && absDecimal(qtyVariance) <= qtyTol;
      const exceedsPrice = absDecimal(priceVariance) > priceTol;
      const priceWithinTol = absDecimal(priceVariance) > 0n && absDecimal(priceVariance) <= priceTol;

      if (matchMethod === 'description_candidate') {
        status = 'sku_candidate_review';
        hasManualReview = true;
        lineExplanation = `Vendor SKU "${displaySku}" differs from PO SKU "${matchedPoSku ?? 'NONE'}" (description similarity ${Math.round((descSimilarity ?? 0) * 100)}%). Human confirmation required.`;
        addException({
          category: 'MANUAL_REVIEW_REQUIRED',
          severity: 'warning',
          amountAffected: formatDecimal(invExtended, 2),
          expectedValue: `PO SKU ${matchedPoSku ?? 'N/A'} (${poLine.description})`,
          actualValue: `Invoice SKU ${displaySku} (${invLine.description})`,
          explanation: lineExplanation,
          evidence: {
            invoiceSku: displaySku,
            candidatePoSku: matchedPoSku,
            descriptionSimilarity: descSimilarity,
          },
        });
      }

      const isSplitInvoiceSku =
        (matchedPoSku ? (skuOccurrenceCount.get(matchedPoSku) ?? 0) > 1 : false) ||
        (invSku ? (skuOccurrenceCount.get(invSku) ?? 0) > 1 : false);

      if (exceedsPrice) {
        status = 'price_variance';
        hasPriceException = true;
        const priceImpact = roundToCents(mulDecimal(invQtyInPoUom, absDecimal(priceVariance)));
        lineExplanation = `SKU ${displaySku}: Invoiced unit price ($${formatDecimal(invPriceInPoUom, 2)}/${targetUom}) differs from PO unit price ($${formatDecimal(poPriceRaw!, 2)}/${targetUom}) by $${formatDecimal(priceVariance, 2)}.`;
        addException({
          category: 'PRICE_EXCEPTION',
          severity: 'critical',
          amountAffected: formatDecimal(priceImpact, 2),
          expectedValue: `$${formatDecimal(poPriceRaw!, 2)} / ${targetUom}`,
          actualValue: `$${formatDecimal(invPriceInPoUom, 2)} / ${targetUom}`,
          explanation: lineExplanation,
          evidence: {
            sku: displaySku,
            poUnitPrice: formatDecimal(poPriceRaw!, 2),
            invoicedUnitPrice: formatDecimal(invPriceInPoUom, 2),
            priceVariance: formatDecimal(priceVariance, 2),
            tolerance: formatDecimal(priceTol, 2),
            uomConversionApplied,
          },
        });
      } else if ((exceedsReceived || overOrdered) && !isSplitInvoiceSku) {
        status = 'qty_variance';
        hasQtyException = true;
        const varianceAmt = roundToCents(mulDecimal(absDecimal(qtyVariance), poPriceRaw!));
        lineExplanation = `SKU ${displaySku}: Invoiced qty (${formatQty(invQtyInPoUom)} ${targetUom}) differs from received qty (${formatQty(recQtyInTargetUom!)} ${targetUom}; PO ordered ${formatQty(poQtyRaw)} ${targetUom}) by ${formatQty(qtyVariance)}.`;
        addException({
          category: 'QUANTITY_EXCEPTION',
          severity: 'critical',
          amountAffected: formatDecimal(varianceAmt, 2),
          expectedValue: `${formatQty(recQtyInTargetUom!)} ${targetUom} received (PO: ${formatQty(poQtyRaw)})`,
          actualValue: `${formatQty(invQtyInPoUom)} ${targetUom} invoiced`,
          explanation: lineExplanation,
          evidence: {
            sku: displaySku,
            poQty: formatQty(poQtyRaw),
            receivedQty: formatQty(recQtyInTargetUom!),
            invoicedQty: formatQty(invQtyInPoUom),
            backorderQty: formatQty(backorderQty),
            uomConversionApplied,
          },
        });
      } else if (isSplitInvoiceSku) {
        lineExplanation = `Split invoice line for ${displaySku}; quantity reconciled against aggregated SKU total.`;
      } else if (qtyWithinTol || priceWithinTol) {
        if (status === 'matched') status = 'matched_with_tolerance';
        hasWithinTolerance = true;
        lineExplanation = `SKU ${displaySku}: Matched within configured tolerances (qty Δ ${formatQty(qtyVariance)}, price Δ $${formatDecimal(priceVariance, 2)}).`;
      } else if (backorderQty > 0n) {
        // Partial receipt accurately invoiced (invoiced == received < ordered)
        if (status === 'matched') status = 'partial_receipt';
        lineExplanation = `Partial receipt match: Invoiced ${formatQty(invQtyInPoUom)} ${targetUom} matches received quantity (${formatQty(backorderQty)} ${targetUom} remaining on backorder).`;
      } else if (uomConversionApplied) {
        lineExplanation = `Matched after UOM conversion (${uomConversionApplied}).`;
      }
    }

    lines.push({
      sku: displaySku,
      matchedPoSku,
      matchMethod,
      descriptionSimilarity: descSimilarity,
      description: invLine.description,
      uom: targetUom,
      poUom,
      receiptUom: recUom,
      uomConversionApplied,
      poQty: poQtyRaw !== null ? formatQty(poQtyRaw) : null,
      receivedQty: recQtyInTargetUom !== null ? formatQty(recQtyInTargetUom) : null,
      invoicedQty: formatQty(invQtyInPoUom),
      backorderQty: backorderQty > 0n ? formatQty(backorderQty) : null,
      poUnitPrice: poPriceRaw !== null ? formatDecimal(poPriceRaw, 2) : null,
      invoicedUnitPrice: formatDecimal(invPriceInPoUom, 2),
      qtyVariance: formatDecimal(qtyVariance, 2),
      priceVariance: formatDecimal(priceVariance, 2),
      amountVariance: formatDecimal(amountVariance, 2),
      status,
      explanation: lineExplanation,
    });
  }

  // 6b. Aggregate duplicate or split invoice lines pointing to the same PO line
  for (const agg of aggregatedInvoicedByPoLine.values()) {
    if (agg.lineCount <= 1) continue;
    const aggRecVariance =
      agg.receivedQty !== null ? subDecimal(agg.totalInvoicedQty, agg.receivedQty) : 0n;
    const aggOrdVariance = agg.poQty !== null ? subDecimal(agg.totalInvoicedQty, agg.poQty) : 0n;
    const exceedsRec = agg.receivedQty !== null && absDecimal(aggRecVariance) > qtyTol;
    const exceedsOrd = agg.poQty !== null && aggOrdVariance > qtyTol;
    if (exceedsRec || exceedsOrd) {
      hasQtyException = true;
      const diffQty = exceedsRec ? absDecimal(aggRecVariance) : aggOrdVariance;
      const varianceAmt = roundToCents(mulDecimal(diffQty, agg.poUnitPrice));
      addException({
        category: 'QUANTITY_EXCEPTION',
        severity: 'critical',
        amountAffected: formatDecimal(varianceAmt, 2),
        expectedValue: `${formatQty(agg.receivedQty ?? agg.poQty ?? 0n)} ${agg.targetUom} (PO: ${formatQty(agg.poQty ?? 0n)})`,
        actualValue: `${formatQty(agg.totalInvoicedQty)} ${agg.targetUom} across ${agg.lineCount} invoice lines`,
        explanation: `Duplicate or repeated SKU ${agg.sku} appears on ${agg.lineCount} invoice lines totaling ${formatQty(agg.totalInvoicedQty)} ${agg.targetUom}, exceeding received quantity (${formatQty(agg.receivedQty ?? 0n)} ${agg.targetUom}).`,
        evidence: {
          sku: agg.sku,
          duplicateLineCount: agg.lineCount,
          aggregatedInvoicedQty: formatQty(agg.totalInvoicedQty),
          receivedQty: agg.receivedQty !== null ? formatQty(agg.receivedQty) : null,
          poQty: agg.poQty !== null ? formatQty(agg.poQty) : null,
        },
      });
    }
  }

  // 7. Tax, Freight, and Discount Validation (Invoice vs PO, scaled cleanly when partial receipt is exact)
  let taxVariance = 0n;
  let freightVariance = 0n;
  let discountVariance = 0n;

  if (purchaseOrder) {
    const invTax = tryParseDecimal(invoice.extraction.taxAmount) ?? 0n;
    const poTax = tryParseDecimal(purchaseOrder.extraction.taxAmount) ?? 0n;
    const invFreight = tryParseDecimal(invoice.extraction.shippingAmount) ?? 0n;
    const poFreight = tryParseDecimal(purchaseOrder.extraction.shippingAmount) ?? 0n;
    const invDiscount = tryParseDecimal(invoice.extraction.discountAmount) ?? 0n;
    const poDiscount = tryParseDecimal(purchaseOrder.extraction.discountAmount) ?? 0n;

    // If partial shipment, pro-rate expected PO tax by expectedLineAmount / poSubtotal when possible
    const poSubtotal = tryParseDecimal(purchaseOrder.extraction.subtotal);
    let expectedTax = poTax;
    if (poSubtotal !== null && poSubtotal > 0n && totalPoExpectedLines > 0n && totalPoExpectedLines < poSubtotal) {
      // Exact ratio: poTax * totalPoExpectedLines / poSubtotal
      const ratioScaled = (poTax * totalPoExpectedLines) / poSubtotal;
      expectedTax = roundToCents(ratioScaled);
    }

    taxVariance = subDecimal(invTax, expectedTax);
    freightVariance = subDecimal(invFreight, poFreight);
    discountVariance = subDecimal(invDiscount, poDiscount);

    if (absDecimal(taxVariance) > taxTol) {
      hasPriceException = true;
      addException({
        category: 'PRICE_EXCEPTION',
        severity: 'warning',
        amountAffected: formatDecimal(absDecimal(taxVariance), 2),
        expectedValue: `$${formatDecimal(expectedTax, 2)} tax`,
        actualValue: `$${formatDecimal(invTax, 2)} tax`,
        explanation: `Tax discrepancy: Invoiced tax ($${formatDecimal(invTax, 2)}) differs from expected PO tax ($${formatDecimal(expectedTax, 2)}) by $${formatDecimal(taxVariance, 2)} (tolerance $${formatDecimal(taxTol, 2)}).`,
        evidence: {
          expectedTax: formatDecimal(expectedTax, 2),
          invoicedTax: formatDecimal(invTax, 2),
          taxVariance: formatDecimal(taxVariance, 2),
        },
      });
    } else if (absDecimal(taxVariance) > 0n) {
      hasWithinTolerance = true;
    }

    if (absDecimal(freightVariance) > freightTol) {
      hasPriceException = true;
      addException({
        category: 'PRICE_EXCEPTION',
        severity: 'warning',
        amountAffected: formatDecimal(absDecimal(freightVariance), 2),
        expectedValue: `$${formatDecimal(poFreight, 2)} freight`,
        actualValue: `$${formatDecimal(invFreight, 2)} freight`,
        explanation: `Freight discrepancy: Invoiced freight ($${formatDecimal(invFreight, 2)}) differs from PO authorized freight ($${formatDecimal(poFreight, 2)}) by $${formatDecimal(freightVariance, 2)}.`,
        evidence: {
          poFreight: formatDecimal(poFreight, 2),
          invoicedFreight: formatDecimal(invFreight, 2),
          freightVariance: formatDecimal(freightVariance, 2),
        },
      });
    } else if (absDecimal(freightVariance) > 0n) {
      hasWithinTolerance = true;
    }

    if (absDecimal(discountVariance) > 0n && invDiscount < poDiscount) {
      hasPriceException = true;
      addException({
        category: 'PRICE_EXCEPTION',
        severity: 'warning',
        amountAffected: formatDecimal(absDecimal(discountVariance), 2),
        expectedValue: `$${formatDecimal(poDiscount, 2)} discount`,
        actualValue: `$${formatDecimal(invDiscount, 2)} discount`,
        explanation: `Contract discount missing or reduced: PO specifies $${formatDecimal(poDiscount, 2)} discount, invoice applied $${formatDecimal(invDiscount, 2)}.`,
        evidence: {
          poDiscount: formatDecimal(poDiscount, 2),
          invoicedDiscount: formatDecimal(invDiscount, 2),
        },
      });
    }
  }

  // 7b. Currency consistency check (Invoice vs Purchase Order)
  const invCurrency = (invoice.extraction.currency || 'USD').trim().toUpperCase();
  const poCurrency = purchaseOrder
    ? (purchaseOrder.extraction.currency || 'USD').trim().toUpperCase()
    : null;
  if (purchaseOrder && poCurrency && invCurrency !== poCurrency) {
    hasManualReview = true;
    addException({
      category: 'MANUAL_REVIEW_REQUIRED',
      severity: 'critical',
      amountAffected: formatDecimal(invHeaderTotal, 2),
      expectedValue: `Currency ${poCurrency}`,
      actualValue: `Currency ${invCurrency}`,
      explanation: `Currency inconsistency detected: Invoice billed in ${invCurrency} while PO ${poRef} is denominated in ${poCurrency}. Manual FX conversion review required before approval.`,
      evidence: {
        invoiceCurrency: invCurrency,
        poCurrency,
      },
    });
  }

  // 8. Check internal invoice arithmetic errors (from extraction validator)
  if (!invoice.extraction.mathVerified) {
    hasManualReview = true;
    addException({
      category: 'MANUAL_REVIEW_REQUIRED',
      severity: 'critical',
      amountAffected: formatDecimal(invHeaderTotal, 2),
      expectedValue: 'Exact internal invoice arithmetic',
      actualValue: 'Internal subtotal/line math discrepancy',
      explanation:
        'Invoice has an internal arithmetic discrepancy detected by exact-decimal validation. Correct or obtain vendor credit memo prior to approval.',
      evidence: {
        mathIssues: invoice.extraction.issues.filter(
          (i) => i.code === 'LINE_MATH_DISCREPANCY' || i.code === 'MATH_DISCREPANCY',
        ),
      },
    });
  }

  // 9. Determine canonical MatchOutcome by deterministic priority
  const totalVariance = addDecimal(
    subDecimal(totalInvoicedLines, totalPoExpectedLines),
    subDecimal(addDecimal(taxVariance, freightVariance), discountVariance),
  );

  let outcome: MatchOutcome = 'MATCH';
  if (duplicateDoc || hasDuplicateIssue) {
    outcome = 'DUPLICATE_INVOICE';
  } else if (missingCriticalInvoiceFields || hasInsufficientEvidenceLine) {
    outcome = 'INSUFFICIENT_EVIDENCE';
  } else if (!purchaseOrder) {
    outcome = 'UNLINKED_PO';
  } else if (hasVendorException) {
    outcome = 'VENDOR_EXCEPTION';
  } else if (receipts.length === 0) {
    outcome = 'MISSING_GOODS_RECEIPT';
  } else if (hasQtyException) {
    outcome = 'QUANTITY_EXCEPTION';
  } else if (hasPriceException) {
    outcome = 'PRICE_EXCEPTION';
  } else if (hasManualReview) {
    outcome = 'MANUAL_REVIEW_REQUIRED';
  } else if (hasWithinTolerance) {
    outcome = 'MATCH_WITH_TOLERANCE';
  } else {
    outcome = 'MATCH';
  }

  const overallStatus: ThreeWayMatchResult['overallStatus'] =
    outcome === 'MATCH'
      ? 'matched'
      : outcome === 'MATCH_WITH_TOLERANCE'
        ? 'matched_with_tolerance'
        : outcome === 'UNLINKED_PO' || outcome === 'MISSING_GOODS_RECEIPT'
          ? 'missing_supporting_docs'
          : 'variance_exception';

  const explanation =
    structuredExceptions.length > 0
      ? structuredExceptions[0].explanation
      : outcome === 'MATCH_WITH_TOLERANCE'
        ? `Invoice ${invoiceNumber} matched PO ${poRef} and ${receipts.length} goods receipt(s) within configured exact-decimal tolerances.`
        : `Invoice ${invoiceNumber} achieved an exact three-way match against PO ${poRef} and ${receipts.length} goods receipt(s).`;

  return {
    poReference: poRef,
    vendorName,
    invoiceDocId: invoice.id,
    invoiceNumber,
    poDocId: purchaseOrder?.id ?? null,
    packingSlipDocId: receipts[0]?.id ?? null,
    packingSlipDocIds: receipts.map((r) => r.id),
    outcome,
    overallStatus,
    explanation,
    evidence: {
      poDocumentNumber: purchaseOrder?.extraction.documentNumber ?? null,
      receiptDocumentNumbers: receipts.map((r) => r.extraction.documentNumber ?? r.originalFilename),
      tolerances,
      lineCount: lines.length,
      exceptionCount: structuredExceptions.length,
    },
    totalInvoiced: formatDecimal(totalInvoicedLines, 2),
    totalPoExpected: formatDecimal(totalPoExpectedLines, 2),
    totalVariance: formatDecimal(totalVariance, 2),
    taxVariance: formatDecimal(taxVariance, 2),
    freightVariance: formatDecimal(freightVariance, 2),
    discountVariance: formatDecimal(discountVariance, 2),
    lines,
    exceptions,
    structuredExceptions,
  };
}

/**
 * Convenience helper to match all supplier invoices in an organization document set
 * against their corresponding POs and ALL matching Goods Receipts (supporting partial receipts).
 */
export function runOrganizationThreeWayMatches(
  documents: DocumentRecord[],
  context?: Omit<ThreeWayMatchContext, 'existingInvoices'>,
): ThreeWayMatchResult[] {
  const invoices = documents.filter((d) => d.documentType === 'invoice');
  const pos = documents.filter((d) => d.documentType === 'purchase_order');
  const slips = documents.filter((d) => d.documentType === 'packing_slip');

  return invoices.map((inv) => {
    const poRef = inv.extraction.poReference?.trim().toUpperCase();
    const matchedPo = poRef
      ? pos.find(
          (p) =>
            p.extraction.documentNumber?.trim().toUpperCase() === poRef ||
            p.extraction.poReference?.trim().toUpperCase() === poRef,
        ) ?? null
      : null;

    // Collect ALL packing slips referencing this PO to support partial receipts / split deliveries
    const matchedSlips = poRef
      ? slips.filter((s) => s.extraction.poReference?.trim().toUpperCase() === poRef)
      : [];

    return runThreeWayMatch(inv, matchedPo, matchedSlips, {
      ...context,
      existingInvoices: invoices,
    });
  });
}
