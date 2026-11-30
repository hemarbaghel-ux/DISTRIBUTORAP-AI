import {
  DocumentStatus,
  DocumentType,
  ExtractionRecord,
  LineItemRecord,
  ReviewIssue,
} from '../types/ap.ts';
import {
  absDecimal,
  addDecimal,
  formatDecimal,
  mulDecimal,
  roundToCents,
  subDecimal,
  sumDecimals,
  tryParseDecimal,
} from './decimal.ts';

const UOM_MAP: Record<string, string> = {
  EA: 'EA',
  EACH: 'EA',
  PC: 'EA',
  PCS: 'EA',
  PIECE: 'EA',
  PIECES: 'EA',
  UNIT: 'EA',
  UNITS: 'EA',
  CS: 'CS',
  CASE: 'CS',
  CASES: 'CS',
  CTN: 'CS',
  CARTON: 'CS',
  CARTONS: 'CS',
  BX: 'BX',
  BOX: 'BX',
  BOXES: 'BX',
  PK: 'PK',
  PKG: 'PK',
  PACK: 'PK',
  PACKS: 'PK',
  PLT: 'PLT',
  PALLET: 'PLT',
  PALLETS: 'PLT',
  SKID: 'PLT',
  LB: 'LB',
  LBS: 'LB',
  POUND: 'LB',
  POUNDS: 'LB',
  KG: 'KG',
  KGS: 'KG',
  FT: 'FT',
  FEET: 'FT',
  FOOT: 'FT',
  GAL: 'GAL',
  GALLON: 'GAL',
  GALLONS: 'GAL',
  RL: 'RL',
  ROLL: 'RL',
  ROLLS: 'RL',
  BG: 'BG',
  BAG: 'BG',
  BAGS: 'BG',
  BDL: 'BDL',
  BUNDLE: 'BDL',
  BUNDLES: 'BDL',
  DRUM: 'DR',
  DR: 'DR',
};

export function normalizeUom(rawUom: string | null | undefined): {
  normalized: string;
  recognized: boolean;
} {
  if (!rawUom || !rawUom.trim()) {
    return { normalized: 'EA', recognized: false };
  }
  const key = rawUom.trim().toUpperCase().replace(/[^A-Z]/g, '');
  const mapped = UOM_MAP[key];
  if (mapped) {
    return { normalized: mapped, recognized: true };
  }
  return { normalized: key.slice(0, 6) || 'EA', recognized: false };
}

export function normalizeSku(vendorSku: string | null | undefined): string | null {
  if (!vendorSku || !vendorSku.trim()) return null;
  return vendorSku
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-')
    .replace(/[^A-Z0-9\-_.]/g, '');
}

export interface ValidationOutcome {
  extraction: ExtractionRecord;
  recommendedStatus: DocumentStatus;
  mathVerified: boolean;
  canApproveWithoutOverride: boolean;
}

const CONFIDENCE_REVIEW_THRESHOLD = 0.85;
// Exact $0.00 tolerance for arithmetic verification (0n at scale 4)
const ZERO_TOLERANCE = 0n;

/**
 * Deterministically validates extracted invoice/PO/packing-slip fields,
 * normalizes SKUs and UOMs, reconciles exact-decimal arithmetic, and produces
 * explicit review states for any missing or inconsistent data.
 *
 * Non-negotiable rule: An extraction NEVER auto-approves to 'verified'.
 */
export function validateAndReconcileExtraction(
  documentType: DocumentType,
  input: ExtractionRecord,
  options?: { isDuplicateHash?: boolean },
): ValidationOutcome {
  const issues: ReviewIssue[] = [];
  let issueIdx = 1;
  const pushIssue = (issue: Omit<ReviewIssue, 'id'>) => {
    issues.push({ id: `iss-${issueIdx++}`, ...issue });
  };

  if (options?.isDuplicateHash) {
    pushIssue({
      code: 'DUPLICATE_DOCUMENT_HASH',
      severity: 'critical',
      message: 'An identical source document (matching SHA-256 hash) already exists in this organization.',
    });
  }

  // 1. Required header fields check
  if (!input.vendorName || !input.vendorName.trim()) {
    pushIssue({
      code: 'MISSING_REQUIRED_FIELD',
      severity: 'critical',
      field: 'vendorName',
      message: 'Supplier / vendor name is missing and must be entered by an AP reviewer.',
    });
  }
  if (!input.documentNumber || !input.documentNumber.trim()) {
    pushIssue({
      code: 'MISSING_REQUIRED_FIELD',
      severity: 'critical',
      field: 'documentNumber',
      message: 'Document number is missing and must be verified against the source scan.',
    });
  }
  if (!input.documentDate || !input.documentDate.trim()) {
    pushIssue({
      code: 'MISSING_REQUIRED_FIELD',
      severity: 'warning',
      field: 'documentDate',
      message: 'Document date could not be reliably extracted.',
    });
  }
  if (documentType === 'invoice' && (!input.poReference || !input.poReference.trim())) {
    pushIssue({
      code: 'MISSING_PO_REFERENCE',
      severity: 'warning',
      field: 'poReference',
      message: 'Invoice is missing a Purchase Order (PO) reference required for three-way matching.',
    });
  }

  // 2. Confidence checks across header evidence
  const headerFieldLabels: Record<string, string> = {
    vendorName: 'Vendor Name',
    documentNumber: 'Document Number',
    poReference: 'PO Reference',
    documentDate: 'Document Date',
    dueDate: 'Due Date',
    subtotal: 'Subtotal',
    taxAmount: 'Tax Amount',
    totalAmount: 'Grand Total',
  };

  for (const [key, label] of Object.entries(headerFieldLabels)) {
    const ev = (input.fieldEvidence as Record<string, { confidence?: number } | undefined>)[key];
    if (ev && typeof ev.confidence === 'number' && ev.confidence < CONFIDENCE_REVIEW_THRESHOLD) {
      pushIssue({
        code: 'LOW_CONFIDENCE_FIELD',
        severity: 'warning',
        field: key,
        message: `${label} extracted with low confidence (${Math.round(ev.confidence * 100)}%). Verify against source document.`,
      });
    }
  }

  // 3. Normalize & reconcile line items in exact decimal arithmetic
  let allLinesMathExact = true;
  const lineTotals: bigint[] = [];

  const normalizedLines: LineItemRecord[] = (input.lineItems ?? []).map((line, index) => {
    const lineNum = line.lineNumber || index + 1;
    const { normalized: normUom, recognized } = normalizeUom(line.rawUom ?? line.normalizedUom);
    const normSku = normalizeSku(line.vendorSku ?? line.normalizedSku);

    if (!recognized && line.rawUom) {
      pushIssue({
        code: 'UNNORMALIZED_UOM',
        severity: 'warning',
        lineNumber: lineNum,
        message: `Line ${lineNum}: Unit of measure "${line.rawUom}" is non-standard; mapped to "${normUom}".`,
      });
    }

    const qtyDec = tryParseDecimal(line.quantity);
    const unitDec = tryParseDecimal(line.unitPrice);
    const totalDec = tryParseDecimal(line.lineTotal);

    let mathStatus: 'exact' | 'mismatch' = 'exact';
    let mathDelta = 0n;

    if (qtyDec === null || qtyDec <= ZERO_TOLERANCE) {
      allLinesMathExact = false;
      mathStatus = 'mismatch';
      pushIssue({
        code: 'LINE_MATH_DISCREPANCY',
        severity: 'critical',
        lineNumber: lineNum,
        expectedValue: '> 0',
        extractedValue: line.quantity,
        message: `Line ${lineNum}: Quantity must be a positive numeric value (found "${line.quantity}").`,
      });
    } else if (documentType !== 'packing_slip') {
      if (unitDec === null || totalDec === null || unitDec < ZERO_TOLERANCE || totalDec < ZERO_TOLERANCE) {
        allLinesMathExact = false;
        mathStatus = 'mismatch';
        pushIssue({
          code: 'MISSING_REQUIRED_FIELD',
          severity: 'critical',
          lineNumber: lineNum,
          message: `Line ${lineNum}: Missing or invalid non-negative numeric unit price or extended total.`,
        });
      } else {
        const expectedTotal = roundToCents(mulDecimal(qtyDec, unitDec));
        const actualRounded = roundToCents(totalDec);
        mathDelta = subDecimal(actualRounded, expectedTotal);
        lineTotals.push(actualRounded);

        if (absDecimal(mathDelta) > ZERO_TOLERANCE) {
          allLinesMathExact = false;
          mathStatus = 'mismatch';
          pushIssue({
            code: 'LINE_MATH_DISCREPANCY',
            severity: 'critical',
            lineNumber: lineNum,
            expectedValue: formatDecimal(expectedTotal, 2),
            extractedValue: formatDecimal(actualRounded, 2),
            message: `Line ${lineNum} math discrepancy: ${line.quantity} × ${formatDecimal(unitDec, 2)} = ${formatDecimal(expectedTotal, 2)}, but extracted total is ${formatDecimal(actualRounded, 2)} (delta ${formatDecimal(mathDelta, 2)}).`,
          });
        }
      }
    }

    if (line.evidence && line.evidence.confidence < CONFIDENCE_REVIEW_THRESHOLD) {
      pushIssue({
        code: 'LOW_CONFIDENCE_FIELD',
        severity: 'warning',
        lineNumber: lineNum,
        message: `Line ${lineNum} extracted with low confidence (${Math.round(line.evidence.confidence * 100)}%).`,
      });
    }

    return {
      ...line,
      lineNumber: lineNum,
      normalizedSku: normSku,
      normalizedUom: normUom,
      mathStatus,
      mathDelta: formatDecimal(mathDelta, 2),
    };
  });

  if (normalizedLines.length === 0) {
    allLinesMathExact = false;
    pushIssue({
      code: 'NO_LINE_ITEMS',
      severity: 'critical',
      message: 'No line items were extracted from this document.',
    });
  }

  // 4. Reconcile document-level financial totals in exact decimal arithmetic
  let headerMathExact = true;
  if (documentType !== 'packing_slip') {
    const subtotalDec = tryParseDecimal(input.subtotal);
    const taxDec = tryParseDecimal(input.taxAmount) ?? 0n;
    const shipDec = tryParseDecimal(input.shippingAmount) ?? 0n;
    const discDec = tryParseDecimal(input.discountAmount) ?? 0n;
    const totalDec = tryParseDecimal(input.totalAmount);

    if (totalDec === null) {
      headerMathExact = false;
      pushIssue({
        code: 'MISSING_REQUIRED_FIELD',
        severity: 'critical',
        field: 'totalAmount',
        message: 'Document grand total is missing.',
      });
    }

    if (subtotalDec === null) {
      headerMathExact = false;
      pushIssue({
        code: 'MISSING_REQUIRED_FIELD',
        severity: 'warning',
        field: 'subtotal',
        message: 'Document subtotal is missing.',
      });
    }

    if (lineTotals.length > 0 && subtotalDec !== null) {
      const sumOfLines = roundToCents(sumDecimals(lineTotals));
      const subtotalRounded = roundToCents(subtotalDec);
      const subDelta = subDecimal(subtotalRounded, sumOfLines);
      if (absDecimal(subDelta) > ZERO_TOLERANCE) {
        headerMathExact = false;
        pushIssue({
          code: 'MATH_DISCREPANCY',
          severity: 'critical',
          field: 'subtotal',
          expectedValue: formatDecimal(sumOfLines, 2),
          extractedValue: formatDecimal(subtotalRounded, 2),
          message: `Subtotal mismatch: sum of line items is ${formatDecimal(sumOfLines, 2)}, but header subtotal is ${formatDecimal(subtotalRounded, 2)} (delta ${formatDecimal(subDelta, 2)}).`,
        });
      }
    }

    if (subtotalDec !== null && totalDec !== null) {
      const computedTotal = roundToCents(
        subDecimal(
          addDecimal(addDecimal(roundToCents(subtotalDec), roundToCents(taxDec)), roundToCents(shipDec)),
          roundToCents(discDec),
        ),
      );
      const totalRounded = roundToCents(totalDec);
      const totalDelta = subDecimal(totalRounded, computedTotal);

      if (absDecimal(totalDelta) > ZERO_TOLERANCE) {
        headerMathExact = false;
        pushIssue({
          code: 'MATH_DISCREPANCY',
          severity: 'critical',
          field: 'totalAmount',
          expectedValue: formatDecimal(computedTotal, 2),
          extractedValue: formatDecimal(totalRounded, 2),
          message: `Grand total mismatch: subtotal + tax + shipping - discount = ${formatDecimal(computedTotal, 2)}, but extracted total is ${formatDecimal(totalRounded, 2)} (delta ${formatDecimal(totalDelta, 2)}).`,
        });
      }
    }
  }

  const mathVerified = allLinesMathExact && headerMathExact;
  const hasCritical = issues.some((i) => i.severity === 'critical');

  // Compute average confidence across all header & line item evidence records
  const confidenceSamples: number[] = [];
  for (const ev of Object.values(input.fieldEvidence ?? {})) {
    if (ev && typeof ev.confidence === 'number') {
      confidenceSamples.push(ev.confidence);
    }
  }
  for (const line of normalizedLines) {
    if (line.evidence && typeof line.evidence.confidence === 'number') {
      confidenceSamples.push(line.evidence.confidence);
    }
  }
  const averageConfidence =
    confidenceSamples.length > 0
      ? Math.round((confidenceSamples.reduce((a, b) => a + b, 0) / confidenceSamples.length) * 1000) /
        1000
      : null;

  const validationStatus: ExtractionRecord['validationStatus'] = hasCritical
    ? 'invalid'
    : issues.length > 0
      ? 'needs_review'
      : 'valid';

  // Non-negotiable: LLM extraction NEVER auto-approves. Always 'exception' or 'needs_review'.
  const recommendedStatus: DocumentStatus = hasCritical ? 'exception' : 'needs_review';

  return {
    extraction: {
      ...input,
      lineItems: normalizedLines,
      issues,
      mathVerified,
      validationStatus,
      averageConfidence,
    },
    recommendedStatus,
    mathVerified,
    canApproveWithoutOverride: !hasCritical && mathVerified,
  };
}
