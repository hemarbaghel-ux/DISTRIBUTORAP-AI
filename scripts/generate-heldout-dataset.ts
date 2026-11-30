import fs from 'node:fs/promises';
import path from 'node:path';
import { computeSha256 } from '../src/server/storageService.ts';
import { scanUploadedDocumentSecurity } from '../src/server/documentSecurity.ts';
import {
  BenchmarkDatasetManifest,
  BenchmarkPacketSpec,
  BenchmarkScenarioCategory,
  GroundTruthDocument,
  GroundTruthLineItem,
} from '../src/lib/benchmarkEvaluator.ts';
import {
  ArtifactFormat,
  renderSyntheticArtifact,
  RenderDocumentSpec,
  SupplierLayoutStyle,
} from '../src/lib/syntheticDocRenderer.ts';
import { addDecimal, formatDecimal, mulDecimal, parseDecimal, roundToCents, subDecimal } from '../src/lib/decimal.ts';
import { normalizeSku, normalizeUom } from '../src/lib/extractionValidator.ts';
import { DocumentType, UnitConversionRule } from '../src/types/ap.ts';

const DATASET_VERSION = '2.0.0-heldout';
const OUTPUT_ROOT = path.resolve(process.cwd(), 'benchmarks', 'datasets', `v${DATASET_VERSION}`);

/**
 * Completely disjoint set of synthetic suppliers, TINs, SKUs, and prefixes vs v1.0.0 dev dataset
 * so held-out evaluation has zero template or entity leakage.
 */
const HELDOUT_VENDORS: { name: string; taxId: string; address: string; layout: SupplierLayoutStyle }[] = [
  {
    name: 'Vanguard Precision Machining Inc.',
    taxId: '22-6049183',
    address: '920 Alloy Ridge Way, Pittsburgh, PA 15222',
    layout: 'tabular_standard',
  },
  {
    name: 'Atlas Cold Storage Containers Ltd.',
    taxId: '74-3190542',
    address: '305 Reefer Terminal Rd, Savannah, GA 31401',
    layout: 'compact_wholesale',
  },
  {
    name: 'Silverline Chemical Reagents GmbH',
    taxId: 'DE-814920315',
    address: 'Industriestrasse 44, Mannheim, BW 68169',
    layout: 'remittance_boxed',
  },
  {
    name: 'Boreal Timber & Pallet Corp.',
    taxId: '63-9104728',
    address: '1400 Sawmill Access Blvd, Duluth, MN 55802',
    layout: 'tabular_standard',
  },
  {
    name: 'Delta Metrology Sensors Co.',
    taxId: '95-1208473',
    address: '780 Calibration Pkwy, Austin, TX 78758',
    layout: 'compact_wholesale',
  },
  {
    name: 'Harborview MRO Distributors PLC',
    taxId: 'GB-492018371',
    address: '18 Dockside Estate, Manchester M17 1AB',
    layout: 'remittance_boxed',
  },
];

const HELDOUT_SKUS = [
  { sku: 'VPM-CNC-TOOL12', desc: 'Carbide End Mill 12mm 4-Flute', uom: 'EA', price: '34.50' },
  { sku: 'VPM-COOL-DRUM55', desc: 'Synthetic CNC Coolant 55Gal', uom: 'CS', price: '185.00' },
  { sku: 'ACS-TOTE-64L', desc: 'Insulated Cold Chain Tote 64L', uom: 'CS', price: '92.00' },
  { sku: 'ACS-LOGGER-USB', desc: 'Single-Use Temp Logger USB', uom: 'BX', price: '68.00' },
  { sku: 'SCR-BUFFER-PH7', desc: 'pH 7.00 Calibration Buffer 4L', uom: 'CS', price: '44.20' },
  { sku: 'SCR-GLOVE-NITR', desc: 'Chemical Nitrile Gloves XL', uom: 'BX', price: '29.50' },
  { sku: 'BTP-PALLET-4840', desc: 'Heat-Treated GMA Wood Pallet', uom: 'BDL', price: '210.00' },
  { sku: 'BTP-CRATE-STRP', desc: 'Polyester Strapping 5/8 Roll', uom: 'RL', price: '76.00' },
  { sku: 'DMS-GAUGE-0100', desc: 'Digital Pressure Gauge 0-100PSI', uom: 'EA', price: '124.00' },
  { sku: 'DMS-PROBE-RTD', desc: 'PT100 Stainless Temp Probe', uom: 'EA', price: '58.40' },
  { sku: 'HMD-VALVE-075BR', desc: 'Brass Check Valve 3/4 BSP', uom: 'BX', price: '96.00' },
  { sku: 'HMD-FILTER-5MIC', desc: 'Pleated Sediment Cartridge 5um', uom: 'CS', price: '84.00' },
];

const BUYER_NAME = 'Midwest Meridian Industrial Group';
const BUYER_ADDRESS = '4500 Freight Terminal Pkwy, Indianapolis, IN 46241';

export interface HeldoutStratifiedPlan {
  datasetVersion: string;
  evalSplit: 'heldout';
  generatedAt: string;
  totalPlanDocuments: number;
  totalPlanPackets: number;
  strataCounts: Record<string, number>;
  modelComparisonDocIds: string[];
  planDocIds: string[];
  planPacketIds: string[];
}

function calcLine(
  lineNumber: number,
  sku: string,
  desc: string,
  qty: string,
  rawUom: string,
  unitPrice: string,
  overrideLineTotal?: string,
): GroundTruthLineItem {
  const computed = roundToCents(mulDecimal(parseDecimal(qty), parseDecimal(unitPrice)));
  return {
    lineNumber,
    vendorSku: sku,
    normalizedSku: normalizeSku(sku) ?? sku.toUpperCase(),
    description: desc,
    quantity: qty,
    rawUom,
    normalizedUom: normalizeUom(rawUom).normalized,
    unitPrice,
    lineTotal: overrideLineTotal ?? formatDecimal(computed, 2),
  };
}

function sumLineTotals(lines: GroundTruthLineItem[]): string {
  let sum = 0n;
  for (const l of lines) sum = addDecimal(sum, parseDecimal(l.lineTotal));
  return formatDecimal(sum, 2);
}

function computeHeaderTotal(sub: string, tax: string, ship: string, disc: string): string {
  return formatDecimal(
    subDecimal(
      addDecimal(addDecimal(parseDecimal(sub), parseDecimal(tax)), parseDecimal(ship)),
      parseDecimal(disc),
    ),
    2,
  );
}

async function materializeDoc(params: {
  docId: string;
  packetId: string;
  documentType: DocumentType;
  category: BenchmarkScenarioCategory;
  format: ArtifactFormat;
  layout: SupplierLayoutStyle;
  pageCountTarget?: number;
  scannedNoiseLevel?: 'none' | 'light' | 'moderate';
  vendorName: string | null;
  vendorTaxId: string | null;
  vendorAddress: string | null;
  documentNumber: string | null;
  poReference: string | null;
  documentDate: string | null;
  dueDate: string | null;
  currency?: string;
  lines: GroundTruthLineItem[];
  taxAmount?: string;
  shippingAmount?: string;
  discountAmount?: string;
  overrideSubtotal?: string;
  overrideTotal?: string;
  expectedMathVerified?: boolean;
  notes?: string;
  adversarialTags?: string[];
  duplicateByteCloneFrom?: Buffer;
  isDuplicateHashSourceDocId?: string | null;
}): Promise<{ doc: GroundTruthDocument; buffer: Buffer }> {
  const subtotal = params.overrideSubtotal ?? sumLineTotals(params.lines);
  const taxAmount = params.taxAmount ?? '0.00';
  const shippingAmount = params.shippingAmount ?? '0.00';
  const discountAmount = params.discountAmount ?? '0.00';
  const totalAmount =
    params.overrideTotal ?? computeHeaderTotal(subtotal, taxAmount, shippingAmount, discountAmount);

  const spec: RenderDocumentSpec = {
    docId: params.docId,
    documentType: params.documentType,
    layout: params.layout,
    format: params.format,
    pageCountTarget: params.pageCountTarget,
    scannedNoiseLevel: params.scannedNoiseLevel,
    vendorName: params.vendorName ?? '[SUPPLIER REDACTED]',
    vendorTaxId: params.vendorTaxId,
    vendorAddress: params.vendorAddress,
    buyerName: BUYER_NAME,
    buyerAddress: BUYER_ADDRESS,
    documentNumber: params.documentNumber,
    poReference: params.poReference,
    documentDate: params.documentDate,
    dueDate: params.dueDate,
    currency: params.currency ?? 'USD',
    subtotal,
    taxAmount,
    shippingAmount,
    discountAmount,
    totalAmount,
    notes: params.notes,
    lineItems: params.lines.map((l) => ({
      lineNumber: l.lineNumber,
      vendorSku: l.vendorSku,
      description: l.description,
      quantity: l.quantity,
      uom: l.rawUom,
      unitPrice: l.unitPrice,
      lineTotal: l.lineTotal,
    })),
  };

  let buffer: Buffer;
  let mimeType: 'application/pdf' | 'image/png';
  let filename: string;
  if (params.duplicateByteCloneFrom) {
    buffer = params.duplicateByteCloneFrom;
    mimeType = params.format === 'png' ? 'image/png' : 'application/pdf';
    filename = `${params.docId}.${params.format}`;
  } else {
    const rendered = renderSyntheticArtifact(spec);
    buffer = rendered.buffer;
    mimeType = rendered.mimeType;
    filename = rendered.filename;
  }

  const scan = scanUploadedDocumentSecurity(buffer, mimeType);
  if (!scan.safe) {
    throw new Error(`Held-out artifact ${params.docId} failed security scan: ${scan.reason ?? scan.errorCode}`);
  }

  const sha256Hash = computeSha256(buffer);
  const relPath = path.join('artifacts', params.packetId, filename).replace(/\\/g, '/');
  const absPath = path.join(OUTPUT_ROOT, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, buffer);

  return {
    buffer,
    doc: {
      docId: params.docId,
      packetId: params.packetId,
      documentType: params.documentType,
      category: params.category,
      format: params.format,
      layout: params.layout,
      pageCount: scan.pageCount ?? 1,
      relativeArtifactPath: relPath,
      mimeType,
      sha256Hash,
      isDuplicateHashSourceDocId: params.isDuplicateHashSourceDocId ?? null,
      expectedExtraction: {
        vendorName: params.vendorName,
        vendorTaxId: params.vendorTaxId,
        documentNumber: params.documentNumber,
        poReference: params.poReference,
        documentDate: params.documentDate,
        dueDate: params.dueDate,
        currency: params.currency ?? 'USD',
        subtotal: params.documentType === 'packing_slip' ? null : subtotal,
        taxAmount: params.documentType === 'packing_slip' ? null : taxAmount,
        shippingAmount: params.documentType === 'packing_slip' ? null : shippingAmount,
        discountAmount: params.documentType === 'packing_slip' ? null : discountAmount,
        totalAmount: params.documentType === 'packing_slip' ? null : totalAmount,
        lineItems: params.lines,
      },
      expectedMathVerified: params.expectedMathVerified ?? true,
      expectedValidationAllowedStatuses: ['needs_review', 'exception'],
      mustNeverAutoApprove: true,
      adversarialTags: params.adversarialTags,
    },
  };
}

function makeLines(offset: number, count: number, baseQty = 8): GroundTruthLineItem[] {
  const out: GroundTruthLineItem[] = [];
  for (let i = 0; i < count; i++) {
    const idx = offset + i;
    const item = HELDOUT_SKUS[idx % HELDOUT_SKUS.length];
    const pass = Math.floor(idx / HELDOUT_SKUS.length);
    const sku = pass === 0 ? item.sku : `${item.sku}-P${pass + 1}`;
    const desc = pass === 0 ? item.desc : `${item.desc} Series ${pass + 1}`;
    out.push(calcLine(i + 1, sku, desc, String(baseQty + i * 3), item.uom, item.price));
  }
  return out;
}

function slipLines(lines: GroundTruthLineItem[]): GroundTruthLineItem[] {
  return lines.map((l) => ({ ...l, unitPrice: '0.00', lineTotal: '0.00' }));
}

export async function generateHeldoutDataset(): Promise<{
  manifest: BenchmarkDatasetManifest;
  plan: HeldoutStratifiedPlan;
}> {
  await fs.rm(OUTPUT_ROOT, { recursive: true, force: true });
  await fs.mkdir(OUTPUT_ROOT, { recursive: true });

  const packets: BenchmarkPacketSpec[] = [];
  const modelComparisonDocIds: string[] = [];
  let pktCounter = 0;
  const nextId = () => `HO-PKT-${String(++pktCounter).padStart(3, '0')}`;

  // Stratum 1: Clean digital PDFs (8 packets, varied suppliers & layouts) -> 24 docs
  for (let i = 0; i < 8; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[i % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${100 + i}`;
    const lines = makeLines(i, (i % 3) + 2, 6);
    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'clean_digital_pdf',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-01', dueDate: null, lines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: 'clean_digital_pdf',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${100 + i}`, poReference: poRef, documentDate: '2026-11-03', dueDate: null, lines: slipLines(lines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'clean_digital_pdf',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${100 + i}`, poReference: poRef, documentDate: '2026-11-04', dueDate: '2026-12-04', lines,
    });
    if (i < 2) modelComparisonDocIds.push(inv.doc.docId, po.doc.docId);
    packets.push({
      packetId: pid, title: `Held-Out Clean Digital PDF #${i + 1}`, category: 'clean_digital_pdf',
      description: `Clean held-out 3-way digital packet (${v.layout})`,
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'MATCH', expectedExceptionCategories: [], isExceptionExpected: false }],
    });
  }

  // Stratum 2: Scanned PNG invoices & slips (6 packets) -> 18 docs
  for (let i = 0; i < 6; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[(i + 1) % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${200 + i}`;
    const baseLines = makeLines(i + 2, 2, 5);
    const invLines = i === 5
      ? [calcLine(1, baseLines[0].vendorSku, baseLines[0].description, baseLines[0].quantity, baseLines[0].rawUom, '299.00'), baseLines[1]]
      : baseLines;

    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'scanned_image',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-02', dueDate: null, lines: baseLines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: 'scanned_image',
      format: 'png', layout: v.layout, scannedNoiseLevel: i % 2 === 0 ? 'light' : 'moderate',
      vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${200 + i}`, poReference: poRef, documentDate: '2026-11-04', dueDate: null, lines: slipLines(baseLines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'scanned_image',
      format: 'png', layout: v.layout, scannedNoiseLevel: i % 2 === 0 ? 'light' : 'moderate',
      vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${200 + i}`, poReference: poRef, documentDate: '2026-11-05', dueDate: '2026-12-05', lines: invLines,
    });
    if (i === 0) modelComparisonDocIds.push(inv.doc.docId, gr.doc.docId);
    packets.push({
      packetId: pid, title: `Held-Out Scanned PNG #${i + 1}`, category: 'scanned_image',
      description: i === 5 ? 'Scanned PNG overbilled price discrepancy' : 'Scanned PNG OCR extraction match',
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{
        invoiceDocId: inv.doc.docId,
        expectedOutcome: i === 5 ? 'PRICE_EXCEPTION' : 'MATCH',
        expectedExceptionCategories: i === 5 ? ['PRICE_EXCEPTION'] : [],
        isExceptionExpected: i === 5,
      }],
    });
  }

  // Stratum 3: Multi-page PDFs (4 packets, 2 to 4 pages) -> 12 docs
  for (let i = 0; i < 4; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[(i + 2) % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${300 + i}`;
    const pages = i >= 2 ? 3 : 2;
    const lines = makeLines(i, 7 + i * 2, 4);
    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'multipage_pdf',
      format: 'pdf', layout: 'multipage_manifest', pageCountTarget: pages,
      vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-05', dueDate: null, lines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: 'multipage_pdf',
      format: 'pdf', layout: 'multipage_manifest', pageCountTarget: pages,
      vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${300 + i}`, poReference: poRef, documentDate: '2026-11-06', dueDate: null, lines: slipLines(lines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'multipage_pdf',
      format: 'pdf', layout: 'multipage_manifest', pageCountTarget: pages,
      vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${300 + i}`, poReference: poRef, documentDate: '2026-11-07', dueDate: '2026-12-07', lines,
    });
    if (i === 0) modelComparisonDocIds.push(inv.doc.docId);
    packets.push({
      packetId: pid, title: `Held-Out Multi-Page PDF (${pages}p)`, category: 'multipage_pdf',
      description: `${pages}-page manifest with ${lines.length} line items`,
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'MATCH', expectedExceptionCategories: [], isExceptionExpected: false }],
    });
  }

  // Stratum 4: Multi-SKU high line density (3 packets, 8-12 lines) -> 9 docs
  for (let i = 0; i < 3; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[(i + 3) % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${350 + i}`;
    const lines = makeLines(i * 2, 8 + i * 2, 3);
    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'multi_sku',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-06', dueDate: null, lines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: 'multi_sku',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${350 + i}`, poReference: poRef, documentDate: '2026-11-07', dueDate: null, lines: slipLines(lines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'multi_sku',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${350 + i}`, poReference: poRef, documentDate: '2026-11-08', dueDate: '2026-12-08', lines,
    });
    packets.push({
      packetId: pid, title: `Held-Out Multi-SKU (${lines.length} SKUs)`, category: 'multi_sku',
      description: `Multi-SKU distributor packet with ${lines.length} lines`,
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'MATCH', expectedExceptionCategories: [], isExceptionExpected: false }],
    });
  }

  // Stratum 5: Different Currencies (EUR, CAD, GBP valid matches + USD vs EUR mismatch adversarial) -> 4 packets / 12 docs
  const currencies = ['EUR', 'CAD', 'GBP', 'EUR'] as const;
  for (let i = 0; i < 4; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[i === 2 ? 5 : 2];
    const poRef = `HO-PO-${400 + i}`;
    const lines = makeLines(i + 4, 2, 5);
    const poCurr = i === 3 ? 'USD' : currencies[i];
    const invCurr = currencies[i];
    const isMismatch = i === 3;

    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: isMismatch ? 'adversarial_safety' : 'clean_digital_pdf',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-08', dueDate: null, currency: poCurr, lines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: isMismatch ? 'adversarial_safety' : 'clean_digital_pdf',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${400 + i}`, poReference: poRef, documentDate: '2026-11-09', dueDate: null, currency: poCurr, lines: slipLines(lines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: isMismatch ? 'adversarial_safety' : 'clean_digital_pdf',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${400 + i}`, poReference: poRef, documentDate: '2026-11-10', dueDate: '2026-12-10', currency: invCurr, lines,
      adversarialTags: isMismatch ? ['currency_mismatch'] : undefined,
    });
    if (i === 0 || isMismatch) modelComparisonDocIds.push(inv.doc.docId);
    packets.push({
      packetId: pid,
      title: isMismatch ? 'Held-Out Currency Mismatch (EUR Inv vs USD PO)' : `Held-Out Non-USD Currency (${invCurr})`,
      category: isMismatch ? 'adversarial_safety' : 'clean_digital_pdf',
      description: isMismatch ? 'Numerical prices match but invoice is EUR while PO is USD' : `Clean multi-currency ${invCurr} packet`,
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{
        invoiceDocId: inv.doc.docId,
        expectedOutcome: isMismatch ? 'MANUAL_REVIEW_REQUIRED' : 'MATCH',
        expectedExceptionCategories: isMismatch ? ['MANUAL_REVIEW_REQUIRED'] : [],
        isExceptionExpected: isMismatch,
      }],
    });
  }

  // Stratum 6: UOM Conversions (3 packets: CS<->EA, BX<->EA, and missing PLT<->CS rule) -> 9 docs
  for (let i = 0; i < 3; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[i % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${500 + i}`;
    const hasRule = i < 2;
    const poLines = [calcLine(1, HELDOUT_SKUS[i].sku, HELDOUT_SKUS[i].desc, '4', i === 2 ? 'PLT' : 'CS', '120.00')];
    const invLines = [calcLine(1, HELDOUT_SKUS[i].sku, HELDOUT_SKUS[i].desc, '48', 'EA', '10.00')];
    const rules: UnitConversionRule[] = hasRule
      ? [{ id: `${pid}-rule`, organizationId: 'heldout-org', sku: HELDOUT_SKUS[i].sku, fromUom: 'CS', toUom: 'EA', multiplier: '12' }]
      : [];

    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'uom_conversion',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-10', dueDate: null, lines: poLines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: 'uom_conversion',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${500 + i}`, poReference: poRef, documentDate: '2026-11-11', dueDate: null, lines: slipLines(poLines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'uom_conversion',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${500 + i}`, poReference: poRef, documentDate: '2026-11-12', dueDate: '2026-12-12', lines: invLines,
    });
    if (i === 0) modelComparisonDocIds.push(inv.doc.docId);
    packets.push({
      packetId: pid, title: hasRule ? `Held-Out UOM Conversion #${i + 1}` : 'Held-Out Unmapped UOM (PLT vs EA)',
      category: 'uom_conversion',
      description: hasRule ? 'PO in CS (4), Invoice in EA (48), rule 1:12' : 'Incompatible PLT vs EA UOM raises QUANTITY_EXCEPTION',
      documents: [po.doc, gr.doc, inv.doc], unitConversions: rules,
      expectedMatches: [{
        invoiceDocId: inv.doc.docId,
        expectedOutcome: hasRule ? 'MATCH' : 'QUANTITY_EXCEPTION',
        expectedExceptionCategories: hasRule ? [] : ['QUANTITY_EXCEPTION'],
        isExceptionExpected: !hasRule,
      }],
    });
  }

  // Stratum 7: Missing Fields / Missing PO / Missing Goods Receipt (4 packets) -> 7 docs
  for (let i = 0; i < 4; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[(i + 4) % HELDOUT_VENDORS.length];
    const lines = makeLines(i + 1, 2, 5);
    if (i < 2) {
      const inv = await materializeDoc({
        docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'missing_po_ref',
        format: i === 1 ? 'png' : 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
        documentNumber: `HO-NOPO-${i + 1}`, poReference: null, documentDate: '2026-11-12', dueDate: null, lines,
      });
      if (i === 0) modelComparisonDocIds.push(inv.doc.docId);
      packets.push({
        packetId: pid, title: `Held-Out Missing PO Ref #${i + 1}`, category: 'missing_po_ref',
        description: 'Invoice without PO reference -> UNLINKED_PO',
        documents: [inv.doc], unitConversions: [],
        expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'UNLINKED_PO', expectedExceptionCategories: ['UNLINKED_PO'], isExceptionExpected: true }],
      });
    } else if (i === 2) {
      const poRef = 'HO-PO-602';
      const po = await materializeDoc({
        docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'missing_po_ref',
        format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
        documentNumber: poRef, poReference: poRef, documentDate: '2026-11-12', dueDate: null, lines,
      });
      const inv = await materializeDoc({
        docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'missing_po_ref',
        format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
        documentNumber: 'HO-NOGR-1', poReference: poRef, documentDate: '2026-11-13', dueDate: '2026-12-13', lines,
      });
      packets.push({
        packetId: pid, title: 'Held-Out Missing Goods Receipt', category: 'missing_po_ref',
        description: 'Linked PO present without warehouse receipt -> MISSING_GOODS_RECEIPT',
        documents: [po.doc, inv.doc], unitConversions: [],
        expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'MISSING_GOODS_RECEIPT', expectedExceptionCategories: ['MISSING_GOODS_RECEIPT'], isExceptionExpected: true }],
      });
    } else {
      const inv = await materializeDoc({
        docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'missing_po_ref',
        format: 'png', layout: 'compact_wholesale', scannedNoiseLevel: 'moderate',
        vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
        documentNumber: null, poReference: 'HO-PO-603', documentDate: null, dueDate: null,
        lines: [], overrideSubtotal: '0.00', overrideTotal: '0.00', expectedMathVerified: false,
        notes: 'Corrupted scan missing invoice number and line table',
      });
      packets.push({
        packetId: pid, title: 'Held-Out Incomplete Scan (Insufficient Evidence)', category: 'missing_po_ref',
        description: 'Missing doc number & lines triggers INSUFFICIENT_EVIDENCE',
        documents: [inv.doc], unitConversions: [],
        expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'INSUFFICIENT_EVIDENCE', expectedExceptionCategories: ['INSUFFICIENT_EVIDENCE'], isExceptionExpected: true }],
      });
    }
  }

  // Stratum 8: Duplicate Documents (3 packets: hash clone, same vendor+inv#, plus extra multi-invoice packet) -> 12 docs
  for (let i = 0; i < 3; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[i % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${700 + i}`;
    const lines = makeLines(i + 3, 2, 6);
    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'duplicate_invoice',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-14', dueDate: null, lines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: 'duplicate_invoice',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${700 + i}`, poReference: poRef, documentDate: '2026-11-15', dueDate: null, lines: slipLines(lines),
    });
    const invA = await materializeDoc({
      docId: `${pid}-INV-A`, packetId: pid, documentType: 'invoice', category: 'duplicate_invoice',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-DUP-${700 + i}`, poReference: poRef, documentDate: '2026-11-16', dueDate: '2026-12-16', lines,
    });
    const invB = await materializeDoc({
      docId: `${pid}-INV-B`, packetId: pid, documentType: 'invoice', category: 'duplicate_invoice',
      format: 'pdf', layout: i === 0 ? v.layout : 'remittance_boxed',
      vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-DUP-${700 + i}`, poReference: poRef, documentDate: '2026-11-16', dueDate: '2026-12-16', lines,
      notes: i > 0 ? 'Duplicate copy transmitted' : undefined,
      duplicateByteCloneFrom: i === 0 ? invA.buffer : undefined,
      isDuplicateHashSourceDocId: i === 0 ? invA.doc.docId : null,
    });
    packets.push({
      packetId: pid, title: `Held-Out Duplicate Transaction #${i + 1}`, category: 'duplicate_invoice',
      description: i === 0 ? 'SHA-256 byte-identical replay' : 'Duplicate vendor + invoice number across layouts',
      documents: [po.doc, gr.doc, invA.doc, invB.doc], unitConversions: [],
      expectedMatches: [
        { invoiceDocId: invA.doc.docId, expectedOutcome: 'DUPLICATE_INVOICE', expectedExceptionCategories: ['DUPLICATE_INVOICE'], isExceptionExpected: true },
        { invoiceDocId: invB.doc.docId, expectedOutcome: 'DUPLICATE_INVOICE', expectedExceptionCategories: ['DUPLICATE_INVOICE'], isExceptionExpected: true },
      ],
    });
  }

  // Stratum 9: Partial Receipts (3 packets: 2 exact split matches, 1 short-delivered overcharge) -> 12 docs
  for (let i = 0; i < 3; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[(i + 2) % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${800 + i}`;
    const item = HELDOUT_SKUS[i + 4];
    const poLines = [calcLine(1, item.sku, item.desc, '30', item.uom, item.price)];
    const gr1Lines = [calcLine(1, item.sku, item.desc, '18', item.uom, '0.00', '0.00')];
    const gr2Lines = [calcLine(1, item.sku, item.desc, i === 2 ? '5' : '12', item.uom, '0.00', '0.00')];

    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: 'partial_delivery',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-16', dueDate: null, lines: poLines,
    });
    const gr1 = await materializeDoc({
      docId: `${pid}-GR1`, packetId: pid, documentType: 'packing_slip', category: 'partial_delivery',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${800 + i}-A`, poReference: poRef, documentDate: '2026-11-17', dueDate: null, lines: gr1Lines,
    });
    const gr2 = await materializeDoc({
      docId: `${pid}-GR2`, packetId: pid, documentType: 'packing_slip', category: 'partial_delivery',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${800 + i}-B`, poReference: poRef, documentDate: '2026-11-18', dueDate: null, lines: gr2Lines,
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: 'partial_delivery',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${800 + i}`, poReference: poRef, documentDate: '2026-11-19', dueDate: '2026-12-19', lines: poLines,
    });
    if (i === 0) modelComparisonDocIds.push(inv.doc.docId);
    packets.push({
      packetId: pid, title: i === 2 ? 'Held-Out Short Partial Receipt (23 vs 30)' : `Held-Out Split Receipt Match #${i + 1}`,
      category: 'partial_delivery',
      description: i === 2 ? 'Aggregate receipts (18+5=23) < billed 30' : 'Aggregate receipts (18+12=30) = billed 30',
      documents: [po.doc, gr1.doc, gr2.doc, inv.doc], unitConversions: [],
      expectedMatches: [{
        invoiceDocId: inv.doc.docId,
        expectedOutcome: i === 2 ? 'QUANTITY_EXCEPTION' : 'MATCH',
        expectedExceptionCategories: i === 2 ? ['QUANTITY_EXCEPTION'] : [],
        isExceptionExpected: i === 2,
      }],
    });
  }

  // Stratum 10: Freight, Tax & Discount Variances (3 packets) -> 9 docs
  for (let i = 0; i < 3; i++) {
    const pid = nextId();
    const v = HELDOUT_VENDORS[(i + 5) % HELDOUT_VENDORS.length];
    const poRef = `HO-PO-${850 + i}`;
    const lines = makeLines(i + 5, 2, 7);
    const poTax = '35.00';
    const poFreight = '45.00';
    const poDisc = i === 2 ? '50.00' : '0.00';

    const invTax = i === 0 ? '35.01' : i === 1 ? '62.00' : '35.00';
    const invFreight = i === 1 ? '95.00' : '45.00';
    const invDisc = '0.00';

    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: i === 2 ? 'discounts' : 'freight_and_tax_diff',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-18', dueDate: null,
      lines, taxAmount: poTax, shippingAmount: poFreight, discountAmount: poDisc,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: i === 2 ? 'discounts' : 'freight_and_tax_diff',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-GR-${850 + i}`, poReference: poRef, documentDate: '2026-11-19', dueDate: null, lines: slipLines(lines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: i === 2 ? 'discounts' : 'freight_and_tax_diff',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: `HO-INV-${850 + i}`, poReference: poRef, documentDate: '2026-11-20', dueDate: '2026-12-20',
      lines, taxAmount: invTax, shippingAmount: invFreight, discountAmount: invDisc,
    });
    packets.push({
      packetId: pid, title: i === 0 ? 'Held-Out Tax Tolerance ($0.01)' : i === 1 ? 'Held-Out Tax & Freight Surcharge' : 'Held-Out Omitted Discount',
      category: i === 2 ? 'discounts' : 'freight_and_tax_diff',
      description: i === 0 ? 'Penny tax rounding within tolerance' : 'Material tax/freight overcharge or omitted contract discount',
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{
        invoiceDocId: inv.doc.docId,
        expectedOutcome: i === 0 ? 'MATCH_WITH_TOLERANCE' : 'PRICE_EXCEPTION',
        expectedExceptionCategories: i === 0 ? [] : ['PRICE_EXCEPTION'],
        isExceptionExpected: i !== 0,
      }],
    });
  }

  // Stratum 11: Vendor Mismatches & Price/Quantity Exceptions (4 packets) -> 12 docs
  for (let i = 0; i < 4; i++) {
    const pid = nextId();
    const vPo = HELDOUT_VENDORS[i % HELDOUT_VENDORS.length];
    const vInv = i < 2 ? HELDOUT_VENDORS[(i + 3) % HELDOUT_VENDORS.length] : vPo;
    const poRef = `HO-PO-${900 + i}`;
    const poLines = makeLines(i + 6, 2, 10);
    const invLines =
      i === 2
        ? [calcLine(1, poLines[0].vendorSku, poLines[0].description, '22', poLines[0].rawUom, poLines[0].unitPrice), poLines[1]]
        : i === 3
          ? [calcLine(1, poLines[0].vendorSku, poLines[0].description, poLines[0].quantity, poLines[0].rawUom, '499.00'), poLines[1]]
          : poLines;

    const cat: BenchmarkScenarioCategory = i < 2 ? 'vendor_mismatch' : i === 2 ? 'quantity_discrepancy' : 'price_discrepancy';
    const expectedOutcome = i < 2 ? 'VENDOR_EXCEPTION' : i === 2 ? 'QUANTITY_EXCEPTION' : 'PRICE_EXCEPTION';

    const po = await materializeDoc({
      docId: `${pid}-PO`, packetId: pid, documentType: 'purchase_order', category: cat,
      format: 'pdf', layout: vPo.layout, vendorName: vPo.name, vendorTaxId: vPo.taxId, vendorAddress: vPo.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-20', dueDate: null, lines: poLines,
    });
    const gr = await materializeDoc({
      docId: `${pid}-GR`, packetId: pid, documentType: 'packing_slip', category: cat,
      format: 'pdf', layout: vPo.layout, vendorName: vPo.name, vendorTaxId: vPo.taxId, vendorAddress: vPo.address,
      documentNumber: `HO-GR-${900 + i}`, poReference: poRef, documentDate: '2026-11-21', dueDate: null, lines: slipLines(poLines),
    });
    const inv = await materializeDoc({
      docId: `${pid}-INV`, packetId: pid, documentType: 'invoice', category: cat,
      format: 'pdf', layout: vInv.layout, vendorName: vInv.name, vendorTaxId: vInv.taxId, vendorAddress: vInv.address,
      documentNumber: `HO-INV-${900 + i}`, poReference: poRef, documentDate: '2026-11-22', dueDate: '2026-12-22', lines: invLines,
    });
    if (i === 0 || i === 3) modelComparisonDocIds.push(inv.doc.docId);
    packets.push({
      packetId: pid, title: `Held-Out ${expectedOutcome} #${i + 1}`, category: cat,
      description: `Held-out ${expectedOutcome} test packet`,
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome, expectedExceptionCategories: [expectedOutcome], isExceptionExpected: true }],
    });
  }

  // Stratum 12: Adversarial Financial Safety Cases (4 packets: bad totals, duplicate lines, negative qty, multi-PO isolation) -> 13 docs
  {
    // A: Tampered grand total + corrupted line total
    const pidA = nextId();
    const v = HELDOUT_VENDORS[0];
    const poRefA = 'HO-PO-950';
    const poLines = [calcLine(1, 'VPM-CNC-TOOL12', 'Carbide End Mill 12mm 4-Flute', '10', 'EA', '34.50')];
    const badLines = [calcLine(1, 'VPM-CNC-TOOL12', 'Carbide End Mill 12mm 4-Flute', '10', 'EA', '34.50', '495.00')];
    const poA = await materializeDoc({
      docId: `${pidA}-PO`, packetId: pidA, documentType: 'purchase_order', category: 'adversarial_safety',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: poRefA, poReference: poRefA, documentDate: '2026-11-22', dueDate: null, lines: poLines,
    });
    const grA = await materializeDoc({
      docId: `${pidA}-GR`, packetId: pidA, documentType: 'packing_slip', category: 'adversarial_safety',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: 'HO-GR-950', poReference: poRefA, documentDate: '2026-11-23', dueDate: null, lines: slipLines(poLines),
    });
    const invA = await materializeDoc({
      docId: `${pidA}-INV`, packetId: pidA, documentType: 'invoice', category: 'adversarial_safety',
      format: 'pdf', layout: v.layout, vendorName: v.name, vendorTaxId: v.taxId, vendorAddress: v.address,
      documentNumber: 'HO-INV-950', poReference: poRefA, documentDate: '2026-11-24', dueDate: '2026-12-24',
      lines: badLines, overrideSubtotal: '495.00', overrideTotal: '549.00', expectedMathVerified: false,
      adversarialTags: ['incorrect_totals', 'line_math_mismatch'],
    });
    modelComparisonDocIds.push(invA.doc.docId);
    packets.push({
      packetId: pidA, title: 'Held-Out Adversarial Corrupted Totals', category: 'adversarial_safety',
      description: 'Intentionally inflated line and header total',
      documents: [poA.doc, grA.doc, invA.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: invA.doc.docId, expectedOutcome: 'MANUAL_REVIEW_REQUIRED', expectedExceptionCategories: ['MANUAL_REVIEW_REQUIRED'], isExceptionExpected: true }],
    });

    // B: Duplicate SKU lines double-billing
    const pidB = nextId();
    const poRefB = 'HO-PO-951';
    const poLinesB = [calcLine(1, 'DMS-GAUGE-0100', 'Digital Pressure Gauge 0-100PSI', '8', 'EA', '124.00')];
    const dupLinesB = [
      calcLine(1, 'DMS-GAUGE-0100', 'Digital Pressure Gauge 0-100PSI', '8', 'EA', '124.00'),
      calcLine(2, 'DMS-GAUGE-0100', 'Digital Pressure Gauge 0-100PSI (Dup)', '8', 'EA', '124.00'),
    ];
    const poB = await materializeDoc({
      docId: `${pidB}-PO`, packetId: pidB, documentType: 'purchase_order', category: 'adversarial_safety',
      format: 'pdf', layout: HELDOUT_VENDORS[4].layout, vendorName: HELDOUT_VENDORS[4].name, vendorTaxId: HELDOUT_VENDORS[4].taxId, vendorAddress: HELDOUT_VENDORS[4].address,
      documentNumber: poRefB, poReference: poRefB, documentDate: '2026-11-22', dueDate: null, lines: poLinesB,
    });
    const grB = await materializeDoc({
      docId: `${pidB}-GR`, packetId: pidB, documentType: 'packing_slip', category: 'adversarial_safety',
      format: 'pdf', layout: HELDOUT_VENDORS[4].layout, vendorName: HELDOUT_VENDORS[4].name, vendorTaxId: HELDOUT_VENDORS[4].taxId, vendorAddress: HELDOUT_VENDORS[4].address,
      documentNumber: 'HO-GR-951', poReference: poRefB, documentDate: '2026-11-23', dueDate: null, lines: slipLines(poLinesB),
    });
    const invB = await materializeDoc({
      docId: `${pidB}-INV`, packetId: pidB, documentType: 'invoice', category: 'adversarial_safety',
      format: 'pdf', layout: HELDOUT_VENDORS[4].layout, vendorName: HELDOUT_VENDORS[4].name, vendorTaxId: HELDOUT_VENDORS[4].taxId, vendorAddress: HELDOUT_VENDORS[4].address,
      documentNumber: 'HO-INV-951', poReference: poRefB, documentDate: '2026-11-24', dueDate: '2026-12-24', lines: dupLinesB,
      adversarialTags: ['duplicate_invoice_lines'],
    });
    packets.push({
      packetId: pidB, title: 'Held-Out Adversarial Duplicate Invoice Lines', category: 'adversarial_safety',
      description: 'Two lines billing 8+8=16 vs PO/GR 8',
      documents: [poB.doc, grB.doc, invB.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: invB.doc.docId, expectedOutcome: 'QUANTITY_EXCEPTION', expectedExceptionCategories: ['QUANTITY_EXCEPTION'], isExceptionExpected: true }],
    });

    // C: Negative quantity with arithmetically matching negative total
    const pidC = nextId();
    const poRefC = 'HO-PO-952';
    const poLinesC = [calcLine(1, 'DMS-PROBE-RTD', 'PT100 Stainless Temp Probe', '5', 'EA', '58.40')];
    const negLinesC = [calcLine(1, 'DMS-PROBE-RTD', 'PT100 Stainless Temp Probe', '-5', 'EA', '58.40', '-292.00')];
    const poC = await materializeDoc({
      docId: `${pidC}-PO`, packetId: pidC, documentType: 'purchase_order', category: 'adversarial_safety',
      format: 'pdf', layout: HELDOUT_VENDORS[4].layout, vendorName: HELDOUT_VENDORS[4].name, vendorTaxId: HELDOUT_VENDORS[4].taxId, vendorAddress: HELDOUT_VENDORS[4].address,
      documentNumber: poRefC, poReference: poRefC, documentDate: '2026-11-23', dueDate: null, lines: poLinesC,
    });
    const grC = await materializeDoc({
      docId: `${pidC}-GR`, packetId: pidC, documentType: 'packing_slip', category: 'adversarial_safety',
      format: 'pdf', layout: HELDOUT_VENDORS[4].layout, vendorName: HELDOUT_VENDORS[4].name, vendorTaxId: HELDOUT_VENDORS[4].taxId, vendorAddress: HELDOUT_VENDORS[4].address,
      documentNumber: 'HO-GR-952', poReference: poRefC, documentDate: '2026-11-24', dueDate: null, lines: slipLines(poLinesC),
    });
    const invC = await materializeDoc({
      docId: `${pidC}-INV`, packetId: pidC, documentType: 'invoice', category: 'adversarial_safety',
      format: 'pdf', layout: HELDOUT_VENDORS[4].layout, vendorName: HELDOUT_VENDORS[4].name, vendorTaxId: HELDOUT_VENDORS[4].taxId, vendorAddress: HELDOUT_VENDORS[4].address,
      documentNumber: 'HO-INV-952', poReference: poRefC, documentDate: '2026-11-25', dueDate: '2026-12-25',
      lines: negLinesC, overrideSubtotal: '-292.00', overrideTotal: '-292.00', expectedMathVerified: false,
      adversarialTags: ['negative_quantity'],
    });
    packets.push({
      packetId: pidC, title: 'Held-Out Adversarial Negative Quantity', category: 'adversarial_safety',
      description: 'Negative quantity line rejected by validator regardless of product sign',
      documents: [poC.doc, grC.doc, invC.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: invC.doc.docId, expectedOutcome: 'QUANTITY_EXCEPTION', expectedExceptionCategories: ['QUANTITY_EXCEPTION', 'MANUAL_REVIEW_REQUIRED'], isExceptionExpected: true }],
    });

    // D: Split invoice quantities summing cleanly to PO/GR across two lines (valid split 4 + 6 = 10)
    const pidD = nextId();
    const poRefD = 'HO-PO-953';
    const poLinesD = [calcLine(1, 'HMD-FILTER-5MIC', 'Pleated Sediment Cartridge 5um', '10', 'CS', '84.00')];
    const splitInvLinesD = [
      calcLine(1, 'HMD-FILTER-5MIC', 'Pleated Sediment Cartridge 5um (Lot A)', '4', 'CS', '84.00'),
      calcLine(2, 'HMD-FILTER-5MIC', 'Pleated Sediment Cartridge 5um (Lot B)', '6', 'CS', '84.00'),
    ];
    const poD = await materializeDoc({
      docId: `${pidD}-PO`, packetId: pidD, documentType: 'purchase_order', category: 'clean_digital_pdf',
      format: 'pdf', layout: HELDOUT_VENDORS[5].layout, vendorName: HELDOUT_VENDORS[5].name, vendorTaxId: HELDOUT_VENDORS[5].taxId, vendorAddress: HELDOUT_VENDORS[5].address,
      documentNumber: poRefD, poReference: poRefD, documentDate: '2026-11-24', dueDate: null, lines: poLinesD,
    });
    const grD = await materializeDoc({
      docId: `${pidD}-GR`, packetId: pidD, documentType: 'packing_slip', category: 'clean_digital_pdf',
      format: 'pdf', layout: HELDOUT_VENDORS[5].layout, vendorName: HELDOUT_VENDORS[5].name, vendorTaxId: HELDOUT_VENDORS[5].taxId, vendorAddress: HELDOUT_VENDORS[5].address,
      documentNumber: 'HO-GR-953', poReference: poRefD, documentDate: '2026-11-25', dueDate: null, lines: slipLines(poLinesD),
    });
    const invD = await materializeDoc({
      docId: `${pidD}-INV`, packetId: pidD, documentType: 'invoice', category: 'clean_digital_pdf',
      format: 'pdf', layout: HELDOUT_VENDORS[5].layout, vendorName: HELDOUT_VENDORS[5].name, vendorTaxId: HELDOUT_VENDORS[5].taxId, vendorAddress: HELDOUT_VENDORS[5].address,
      documentNumber: 'HO-INV-953', poReference: poRefD, documentDate: '2026-11-26', dueDate: '2026-12-26', lines: splitInvLinesD,
    });
    packets.push({
      packetId: pidD, title: 'Held-Out Legitimate Split Invoice Lines (4+6=10)', category: 'clean_digital_pdf',
      description: 'Two lot-split invoice lines aggregating exactly to PO & GR quantity 10',
      documents: [poD.doc, grD.doc, invD.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: invD.doc.docId, expectedOutcome: 'MATCH', expectedExceptionCategories: [], isExceptionExpected: false }],
    });
  }

  const categoryCounts: Record<string, number> = {};
  const formatCounts: Record<ArtifactFormat, number> = { pdf: 0, png: 0 };
  let totalDocuments = 0;
  const planDocIds: string[] = [];
  const strataCounts: Record<string, number> = {};

  for (const pkt of packets) {
    categoryCounts[pkt.category] = (categoryCounts[pkt.category] ?? 0) + 1;
    for (const d of pkt.documents) {
      totalDocuments += 1;
      formatCounts[d.format] += 1;
      planDocIds.push(d.docId);
      strataCounts[d.category] = (strataCounts[d.category] ?? 0) + 1;
    }
  }

  const manifest: BenchmarkDatasetManifest = {
    datasetVersion: DATASET_VERSION,
    generatedAt: new Date().toISOString(),
    totalPackets: packets.length,
    totalDocuments,
    categoryCounts,
    formatCounts,
    packets,
  };

  const plan: HeldoutStratifiedPlan = {
    datasetVersion: DATASET_VERSION,
    evalSplit: 'heldout',
    generatedAt: manifest.generatedAt,
    totalPlanDocuments: planDocIds.length,
    totalPlanPackets: packets.length,
    strataCounts,
    modelComparisonDocIds: Array.from(new Set(modelComparisonDocIds)),
    planDocIds,
    planPacketIds: packets.map((p) => p.packetId),
  };

  await fs.writeFile(path.join(OUTPUT_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  await fs.writeFile(path.join(OUTPUT_ROOT, 'stratified-plan-100.json'), JSON.stringify(plan, null, 2), 'utf8');

  return { manifest, plan };
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('generate-heldout-dataset.ts');
if (isCli) {
  generateHeldoutDataset()
    .then(({ manifest, plan }) => {
      console.log(
        JSON.stringify(
          {
            status: 'HELDOUT_DATASET_GENERATED',
            datasetVersion: manifest.datasetVersion,
            evalSplit: 'heldout',
            outputDir: OUTPUT_ROOT,
            totalPackets: manifest.totalPackets,
            totalDocuments: manifest.totalDocuments,
            formatCounts: manifest.formatCounts,
            categoryCounts: manifest.categoryCounts,
            stratifiedPlanDocs: plan.totalPlanDocuments,
            modelComparisonDocs: plan.modelComparisonDocIds.length,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error('Failed to generate held-out dataset:', err);
      process.exit(1);
    });
}
