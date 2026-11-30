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
import { addDecimal, mulDecimal, parseDecimal, roundToCents, subDecimal, formatDecimal } from '../src/lib/decimal.ts';
import { normalizeSku, normalizeUom } from '../src/lib/extractionValidator.ts';
import { DocumentType, MatchOutcome, UnitConversionRule } from '../src/types/ap.ts';

const DATASET_VERSION = '1.0.0';
const OUTPUT_ROOT = path.resolve(process.cwd(), 'benchmarks', 'datasets', `v${DATASET_VERSION}`);
const ARTIFACTS_DIR = path.join(OUTPUT_ROOT, 'artifacts');

interface SyntheticVendor {
  name: string;
  taxId: string;
  address: string;
  layout: SupplierLayoutStyle;
}

const VENDORS: SyntheticVendor[] = [
  {
    name: 'Northstar Industrial Fasteners LLC',
    taxId: '47-2910482',
    address: '410 Commerce Pkwy, Columbus, OH 43215',
    layout: 'tabular_standard',
  },
  {
    name: 'Cascade Packaging & Corrugated Supply Co.',
    taxId: '81-5503917',
    address: '890 Harbor Way, Tacoma, WA 98421',
    layout: 'compact_wholesale',
  },
  {
    name: 'Meridian Cold-Chain Logistics & Sealants Inc.',
    taxId: '36-7412095',
    address: '2150 Logistics Blvd, Joliet, IL 60436',
    layout: 'remittance_boxed',
  },
  {
    name: 'Summit Electrical & Conduit Distributors Corp.',
    taxId: '59-8841203',
    address: '725 Switchgear Dr, Charlotte, NC 28208',
    layout: 'tabular_standard',
  },
  {
    name: 'Pacific Valve & Hydraulic Fittings Ltd.',
    taxId: '93-4029184',
    address: '1580 Port Industrial Rd, Portland, OR 97217',
    layout: 'compact_wholesale',
  },
];

const CATALOG_SKUS = [
  { sku: 'NSF-316-M8X40', desc: '316 SS Hex Bolt M8x40', uom: 'CS', price: '42.50' },
  { sku: 'NSF-410-WASHER', desc: 'Flat Washer 3/8 Zinc', uom: 'BX', price: '18.75' },
  { sku: 'CPS-BOX-181412', desc: 'Corrugated RSC Box 18x14x12', uom: 'BND', price: '64.00' },
  { sku: 'CPS-TAPE-48MM', desc: 'Acrylic Carton Tape 48mm', uom: 'CS', price: '54.00' },
  { sku: 'MCS-SEAL-FOOD', desc: 'Food-Grade Silicone Gasket', uom: 'EA', price: '12.40' },
  { sku: 'MCS-COOL-GEL48', desc: 'Insulated Gel Pack 48oz', uom: 'CS', price: '36.00' },
  { sku: 'SEC-EMT-075-10', desc: 'Galvanized EMT Conduit 3/4', uom: 'BDL', price: '115.00' },
  { sku: 'SEC-THHN-12AWG', desc: 'Copper THHN Wire 12AWG 500ft', uom: 'RL', price: '89.50' },
  { sku: 'PVH-BALL-100SS', desc: 'SS Ball Valve 1in NPT', uom: 'EA', price: '47.25' },
  { sku: 'PVH-HOSE-HYD06', desc: 'Hydraulic Hose 3/8 50ft', uom: 'RL', price: '142.00' },
  { sku: 'NSF-ANCHOR-050', desc: 'Wedge Anchor 1/2x5.5', uom: 'BX', price: '31.20' },
  { sku: 'CPS-WRAP-80GA', desc: 'Stretch Film 80ga 18x1500', uom: 'CS', price: '72.00' },
  { sku: 'SEC-BREAKER-20A', desc: 'Circuit Breaker 20A 1P', uom: 'EA', price: '24.60' },
  { sku: 'PVH-FLANGE-200', desc: 'Weld Neck Flange 2in 150#', uom: 'EA', price: '38.80' },
];

const BUYER_NAME = 'Heartland Wholesale Supply Co.';
const BUYER_ADDRESS = '1200 Distribution Center Way, Kansas City, MO 64120';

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
  for (const l of lines) {
    sum = addDecimal(sum, parseDecimal(l.lineTotal));
  }
  return formatDecimal(sum, 2);
}

function computeHeaderTotal(
  subtotal: string,
  taxAmount: string,
  shippingAmount: string,
  discountAmount: string,
): string {
  const total = subDecimal(
    addDecimal(addDecimal(parseDecimal(subtotal), parseDecimal(taxAmount)), parseDecimal(shippingAmount)),
    parseDecimal(discountAmount),
  );
  return formatDecimal(total, 2);
}

async function materializeDocument(params: {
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
    params.overrideTotal ??
    computeHeaderTotal(subtotal, taxAmount, shippingAmount, discountAmount);

  const spec: RenderDocumentSpec = {
    docId: params.docId,
    documentType: params.documentType,
    layout: params.layout,
    format: params.format,
    pageCountTarget: params.pageCountTarget,
    scannedNoiseLevel: params.scannedNoiseLevel,
    vendorName: params.vendorName ?? '[VENDOR NAME ILLEGIBLE]',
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

  // Enforce our real upload security scan on every generated benchmark artifact
  const scan = scanUploadedDocumentSecurity(buffer, mimeType);
  if (!scan.safe) {
    throw new Error(`Generated artifact ${params.docId} failed security scan: ${scan.reason ?? scan.errorCode ?? 'unknown'}`);
  }

  const sha256Hash = computeSha256(buffer);
  const relPath = path.join('artifacts', params.packetId, filename).replace(/\\/g, '/');
  const absPath = path.join(OUTPUT_ROOT, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, buffer);

  const doc: GroundTruthDocument = {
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
  };

  return { doc, buffer };
}

function makeStandardLines(startIdx: number, count: number, qtyBase = 10): GroundTruthLineItem[] {
  const out: GroundTruthLineItem[] = [];
  for (let i = 0; i < count; i++) {
    const item = CATALOG_SKUS[(startIdx + i) % CATALOG_SKUS.length];
    const qty = String(qtyBase + i * 2);
    out.push(calcLine(i + 1, item.sku, item.desc, qty, item.uom, item.price));
  }
  return out;
}

function toPackingSlipLines(lines: GroundTruthLineItem[], factorNumerator = 1, factorDenominator = 1): GroundTruthLineItem[] {
  return lines.map((l) => {
    const qtyNum = Number(l.quantity);
    const adj = (qtyNum * factorNumerator) / factorDenominator;
    const adjStr = Number.isInteger(adj) ? String(adj) : adj.toFixed(2);
    return {
      ...l,
      quantity: adjStr,
      unitPrice: '0.00',
      lineTotal: '0.00',
    };
  });
}

async function generateDataset(): Promise<BenchmarkDatasetManifest> {
  await fs.rm(OUTPUT_ROOT, { recursive: true, force: true });
  await fs.mkdir(ARTIFACTS_DIR, { recursive: true });

  const packets: BenchmarkPacketSpec[] = [];
  let pktCounter = 0;
  const nextPacketId = () => `PKT-${String(++pktCounter).padStart(3, '0')}`;

  // --- Group 1: Clean digital PDFs (6 packets, varying suppliers, layouts & line counts) ---
  for (let i = 0; i < 6; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[i % VENDORS.length];
    const poRef = `PO-2026-${1001 + i}`;
    const lines = makeStandardLines(i * 2, (i % 3) + 2, 12 + i);
    const tax = i % 2 === 0 ? '45.00' : '0.00';
    const freight = i % 2 === 1 ? '32.50' : '0.00';
    const docDate = `2026-10-${String(10 + i).padStart(2, '0')}`;
    const dueDate = `2026-11-${String(10 + i).padStart(2, '0')}`;

    const po = await materializeDocument({
      docId: `${packetId}-PO`,
      packetId,
      documentType: 'purchase_order',
      category: 'clean_digital_pdf',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: poRef,
      poReference: poRef,
      documentDate: `2026-10-0${(i % 8) + 1}`,
      dueDate: null,
      lines,
      taxAmount: tax,
      shippingAmount: freight,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`,
      packetId,
      documentType: 'packing_slip',
      category: 'clean_digital_pdf',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `GR-${5001 + i}`,
      poReference: poRef,
      documentDate: docDate,
      dueDate: null,
      lines: toPackingSlipLines(lines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`,
      packetId,
      documentType: 'invoice',
      category: 'clean_digital_pdf',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `INV-${8001 + i}`,
      poReference: poRef,
      documentDate: docDate,
      dueDate,
      lines,
      taxAmount: tax,
      shippingAmount: freight,
    });

    packets.push({
      packetId,
      title: `Clean Digital PDF Packet #${i + 1}`,
      category: 'clean_digital_pdf',
      description: `Standard digital PDF 3-way packet (${vendor.layout}, ${lines.length} SKUs)`,
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'MATCH',
          expectedExceptionCategories: [],
          isExceptionExpected: false,
        },
      ],
      representativeForLiveSubset: i === 0,
    });
  }

  // --- Group 2: Multi-page PDFs (3 packets, 2 to 3 pages with 8-14 SKUs) ---
  for (let i = 0; i < 3; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 1) % VENDORS.length];
    const poRef = `PO-2026-${2001 + i}`;
    const lines = makeStandardLines(i * 3, 8 + i * 3, 5);
    const pageCountTarget = i === 2 ? 3 : 2;

    const po = await materializeDocument({
      docId: `${packetId}-PO`,
      packetId,
      documentType: 'purchase_order',
      category: 'multipage_pdf',
      format: 'pdf',
      layout: 'multipage_manifest',
      pageCountTarget,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: poRef,
      poReference: poRef,
      documentDate: '2026-10-12',
      dueDate: null,
      lines,
      taxAmount: '112.40',
      shippingAmount: '85.00',
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`,
      packetId,
      documentType: 'packing_slip',
      category: 'multipage_pdf',
      format: 'pdf',
      layout: 'multipage_manifest',
      pageCountTarget,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `GR-${6001 + i}`,
      poReference: poRef,
      documentDate: '2026-10-15',
      dueDate: null,
      lines: toPackingSlipLines(lines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`,
      packetId,
      documentType: 'invoice',
      category: 'multipage_pdf',
      format: 'pdf',
      layout: 'multipage_manifest',
      pageCountTarget,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `INV-${9001 + i}`,
      poReference: poRef,
      documentDate: '2026-10-16',
      dueDate: '2026-11-15',
      lines,
      taxAmount: '112.40',
      shippingAmount: '85.00',
    });

    packets.push({
      packetId,
      title: `Multi-page PDF Packet (${pageCountTarget} pages, ${lines.length} lines)`,
      category: 'multipage_pdf',
      description: `Multi-page wholesale PDF manifest spanning ${pageCountTarget} pages`,
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'MATCH',
          expectedExceptionCategories: [],
          isExceptionExpected: false,
        },
      ],
      representativeForLiveSubset: i === 0,
    });
  }

  // --- Group 3: Scanned PNG Image Documents (4 packets: 3 clean OCR match, 1 scanned price variance) ---
  for (let i = 0; i < 4; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 2) % VENDORS.length];
    const poRef = `PO-2026-${3001 + i}`;
    const baseLines = makeStandardLines(i, 2, 10);
    const invLines =
      i === 3
        ? [
            calcLine(1, baseLines[0].vendorSku, baseLines[0].description, baseLines[0].quantity, baseLines[0].rawUom, '99.00'),
            baseLines[1],
          ]
        : baseLines;

    const po = await materializeDocument({
      docId: `${packetId}-PO`,
      packetId,
      documentType: 'purchase_order',
      category: 'scanned_image',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: poRef,
      poReference: poRef,
      documentDate: '2026-10-18',
      dueDate: null,
      lines: baseLines,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`,
      packetId,
      documentType: 'packing_slip',
      category: 'scanned_image',
      format: 'png',
      layout: vendor.layout,
      scannedNoiseLevel: i % 2 === 0 ? 'light' : 'moderate',
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `GR-${7100 + i}`,
      poReference: poRef,
      documentDate: '2026-10-20',
      dueDate: null,
      lines: toPackingSlipLines(baseLines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`,
      packetId,
      documentType: 'invoice',
      category: 'scanned_image',
      format: 'png',
      layout: vendor.layout,
      scannedNoiseLevel: i % 2 === 0 ? 'light' : 'moderate',
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `INV-${7200 + i}`,
      poReference: poRef,
      documentDate: '2026-10-21',
      dueDate: '2026-11-20',
      lines: invLines,
    });

    packets.push({
      packetId,
      title: `Scanned Image Packet #${i + 1}`,
      category: 'scanned_image',
      description: i === 3 ? 'Scanned PNG invoice with unit price overcharge vs PDF PO' : 'Scanned PNG invoice & packing slip OCR match',
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: i === 3 ? 'PRICE_EXCEPTION' : 'MATCH',
          expectedExceptionCategories: i === 3 ? ['PRICE_EXCEPTION'] : [],
          isExceptionExpected: i === 3,
        },
      ],
      representativeForLiveSubset: i === 0,
    });
  }

  // --- Group 4: Multi-SKU High-Density Packets (2 packets, 6 & 10 SKUs) ---
  for (let i = 0; i < 2; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 3) % VENDORS.length];
    const poRef = `PO-2026-${3501 + i}`;
    const lines = makeStandardLines(i * 4, 6 + i * 4, 4);

    const po = await materializeDocument({
      docId: `${packetId}-PO`,
      packetId,
      documentType: 'purchase_order',
      category: 'multi_sku',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: poRef,
      poReference: poRef,
      documentDate: '2026-10-22',
      dueDate: null,
      lines,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`,
      packetId,
      documentType: 'packing_slip',
      category: 'multi_sku',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `GR-${7501 + i}`,
      poReference: poRef,
      documentDate: '2026-10-23',
      dueDate: null,
      lines: toPackingSlipLines(lines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`,
      packetId,
      documentType: 'invoice',
      category: 'multi_sku',
      format: 'pdf',
      layout: vendor.layout,
      vendorName: vendor.name,
      vendorTaxId: vendor.taxId,
      vendorAddress: vendor.address,
      documentNumber: `INV-${7601 + i}`,
      poReference: poRef,
      documentDate: '2026-10-24',
      dueDate: '2026-11-23',
      lines,
    });

    packets.push({
      packetId,
      title: `Multi-SKU Packet (${lines.length} SKUs)`,
      category: 'multi_sku',
      description: `High line-count packet with ${lines.length} distinct distributor SKUs`,
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'MATCH',
          expectedExceptionCategories: [],
          isExceptionExpected: false,
        },
      ],
    });
  }

  // --- Group 5: Different Units of Measure (3 packets: 2 converted MATCH, 1 unmapped QUANTITY_EXCEPTION) ---
  {
    // Packet A: Case (CS) <-> Each (EA) 1:12 conversion
    const pA = nextPacketId();
    const vendor = VENDORS[0];
    const poRef = 'PO-2026-4001';
    const poLines = [calcLine(1, 'NSF-316-M8X40', '316 SS Hex Bolt M8x40', '3', 'CS', '60.00')];
    const invLines = [calcLine(1, 'NSF-316-M8X40', '316 SS Hex Bolt M8x40', '36', 'EA', '5.00')];
    const rulesA: UnitConversionRule[] = [
      { id: `${pA}-rule`, organizationId: 'bench-org', sku: 'NSF-316-M8X40', fromUom: 'CS', toUom: 'EA', multiplier: '12' },
    ];
    const po = await materializeDocument({
      docId: `${pA}-PO`, packetId: pA, documentType: 'purchase_order', category: 'uom_conversion',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-10-25', dueDate: null, lines: poLines,
    });
    const gr = await materializeDocument({
      docId: `${pA}-GR`, packetId: pA, documentType: 'packing_slip', category: 'uom_conversion',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: 'GR-4001', poReference: poRef, documentDate: '2026-10-26', dueDate: null, lines: toPackingSlipLines(poLines),
    });
    const inv = await materializeDocument({
      docId: `${pA}-INV`, packetId: pA, documentType: 'invoice', category: 'uom_conversion',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: 'INV-4001', poReference: poRef, documentDate: '2026-10-26', dueDate: '2026-11-25', lines: invLines,
    });
    packets.push({
      packetId: pA, title: 'UOM Conversion (CS to EA 1:12)', category: 'uom_conversion',
      description: 'PO & Receipt in CS, Invoice billed in EA with org conversion rule 1 CS = 12 EA',
      documents: [po.doc, gr.doc, inv.doc], unitConversions: rulesA,
      expectedMatches: [{ invoiceDocId: inv.doc.docId, expectedOutcome: 'MATCH', expectedExceptionCategories: [], isExceptionExpected: false }],
    });

    // Packet B: Box (BX) <-> Piece (EA) 1:100 conversion
    const pB = nextPacketId();
    const vendorB = VENDORS[1];
    const poRefB = 'PO-2026-4002';
    const poLinesB = [calcLine(1, 'NSF-410-WASHER', 'Flat Washer 3/8 Zinc', '4', 'BX', '25.00')];
    const invLinesB = [calcLine(1, 'NSF-410-WASHER', 'Flat Washer 3/8 Zinc', '400', 'EA', '0.25')];
    const rulesB: UnitConversionRule[] = [
      { id: `${pB}-rule`, organizationId: 'bench-org', sku: 'NSF-410-WASHER', fromUom: 'BX', toUom: 'EA', multiplier: '100' },
    ];
    const poB = await materializeDocument({
      docId: `${pB}-PO`, packetId: pB, documentType: 'purchase_order', category: 'uom_conversion',
      format: 'pdf', layout: vendorB.layout, vendorName: vendorB.name, vendorTaxId: vendorB.taxId, vendorAddress: vendorB.address,
      documentNumber: poRefB, poReference: poRefB, documentDate: '2026-10-25', dueDate: null, lines: poLinesB,
    });
    const grB = await materializeDocument({
      docId: `${pB}-GR`, packetId: pB, documentType: 'packing_slip', category: 'uom_conversion',
      format: 'pdf', layout: vendorB.layout, vendorName: vendorB.name, vendorTaxId: vendorB.taxId, vendorAddress: vendorB.address,
      documentNumber: 'GR-4002', poReference: poRefB, documentDate: '2026-10-26', dueDate: null, lines: toPackingSlipLines(poLinesB),
    });
    const invB = await materializeDocument({
      docId: `${pB}-INV`, packetId: pB, documentType: 'invoice', category: 'uom_conversion',
      format: 'pdf', layout: vendorB.layout, vendorName: vendorB.name, vendorTaxId: vendorB.taxId, vendorAddress: vendorB.address,
      documentNumber: 'INV-4002', poReference: poRefB, documentDate: '2026-10-26', dueDate: '2026-11-25', lines: invLinesB,
    });
    packets.push({
      packetId: pB, title: 'UOM Conversion (BX to EA 1:100)', category: 'uom_conversion',
      description: 'PO & Receipt in BX, Invoice in EA with 1 BX = 100 EA conversion rule',
      documents: [poB.doc, grB.doc, invB.doc], unitConversions: rulesB,
      expectedMatches: [{ invoiceDocId: invB.doc.docId, expectedOutcome: 'MATCH', expectedExceptionCategories: [], isExceptionExpected: false }],
    });

    // Packet C: Missing UOM rule (KG vs BND) -> QUANTITY_EXCEPTION
    const pC = nextPacketId();
    const vendorC = VENDORS[2];
    const poRefC = 'PO-2026-4003';
    const poLinesC = [calcLine(1, 'CPS-BOX-181412', 'Corrugated RSC Box 18x14x12', '5', 'PLT', '320.00')];
    const invLinesC = [calcLine(1, 'CPS-BOX-181412', 'Corrugated RSC Box 18x14x12', '25', 'BND', '64.00')];
    const poC = await materializeDocument({
      docId: `${pC}-PO`, packetId: pC, documentType: 'purchase_order', category: 'uom_conversion',
      format: 'pdf', layout: vendorC.layout, vendorName: vendorC.name, vendorTaxId: vendorC.taxId, vendorAddress: vendorC.address,
      documentNumber: poRefC, poReference: poRefC, documentDate: '2026-10-25', dueDate: null, lines: poLinesC,
    });
    const grC = await materializeDocument({
      docId: `${pC}-GR`, packetId: pC, documentType: 'packing_slip', category: 'uom_conversion',
      format: 'pdf', layout: vendorC.layout, vendorName: vendorC.name, vendorTaxId: vendorC.taxId, vendorAddress: vendorC.address,
      documentNumber: 'GR-4003', poReference: poRefC, documentDate: '2026-10-26', dueDate: null, lines: toPackingSlipLines(poLinesC),
    });
    const invC = await materializeDocument({
      docId: `${pC}-INV`, packetId: pC, documentType: 'invoice', category: 'uom_conversion',
      format: 'pdf', layout: vendorC.layout, vendorName: vendorC.name, vendorTaxId: vendorC.taxId, vendorAddress: vendorC.address,
      documentNumber: 'INV-4003', poReference: poRefC, documentDate: '2026-10-26', dueDate: '2026-11-25', lines: invLinesC,
    });
    packets.push({
      packetId: pC, title: 'Missing UOM Conversion Rule (PLT vs BND)', category: 'uom_conversion',
      description: 'Incompatible UOM between PO/Receipt and Invoice without org conversion rule must raise QUANTITY_EXCEPTION',
      documents: [poC.doc, grC.doc, invC.doc], unitConversions: [],
      expectedMatches: [{ invoiceDocId: invC.doc.docId, expectedOutcome: 'QUANTITY_EXCEPTION', expectedExceptionCategories: ['QUANTITY_EXCEPTION'], isExceptionExpected: true }],
    });
  }

  // --- Group 6: Freight & Tax Differences (3 packets: 1 within tolerance, 2 exception) ---
  for (let i = 0; i < 3; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[i % VENDORS.length];
    const poRef = `PO-2026-500${i + 1}`;
    const lines = makeStandardLines(i + 1, 2, 10);
    const poTax = '40.00';
    const poFreight = '25.00';
    // i=0: +0.02 tax penny rounding (within default taxTolerance 0.02 -> MATCH_WITH_TOLERANCE)
    // i=1: +38.00 freight overcharge -> PRICE_EXCEPTION
    // i=2: +19.50 tax overcharge + 40.00 freight overcharge -> PRICE_EXCEPTION
    const invTax = i === 0 ? '40.02' : i === 2 ? '59.50' : '40.00';
    const invFreight = i === 0 ? '25.00' : i === 1 ? '63.00' : '65.00';

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'freight_and_tax_diff',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-10-27', dueDate: null,
      lines, taxAmount: poTax, shippingAmount: poFreight,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`, packetId, documentType: 'packing_slip', category: 'freight_and_tax_diff',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-500${i + 1}`, poReference: poRef, documentDate: '2026-10-28', dueDate: null,
      lines: toPackingSlipLines(lines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'freight_and_tax_diff',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-500${i + 1}`, poReference: poRef, documentDate: '2026-10-29', dueDate: '2026-11-28',
      lines, taxAmount: invTax, shippingAmount: invFreight,
    });

    packets.push({
      packetId,
      title: i === 0 ? 'Tax Penny Rounding Tolerance ($0.02)' : `Tax/Freight Variance Exception #${i}`,
      category: 'freight_and_tax_diff',
      description: i === 0 ? 'Minor $0.02 tax variance within configured taxTolerance' : 'Material unapproved tax/freight surcharge',
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: i === 0 ? 'MATCH_WITH_TOLERANCE' : 'PRICE_EXCEPTION',
          expectedExceptionCategories: i === 0 ? [] : ['PRICE_EXCEPTION'],
          isExceptionExpected: i !== 0,
        },
      ],
      representativeForLiveSubset: i === 1,
    });
  }

  // --- Group 7: Discounts (2 packets: 1 exact volume discount MATCH, 1 omitted discount PRICE_EXCEPTION) ---
  for (let i = 0; i < 2; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 3) % VENDORS.length];
    const poRef = `PO-2026-550${i + 1}`;
    const lines = makeStandardLines(i + 5, 2, 15);
    const poDiscount = '75.00';
    const invDiscount = i === 0 ? '75.00' : '0.00';

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'discounts',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-01', dueDate: null,
      lines, discountAmount: poDiscount,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`, packetId, documentType: 'packing_slip', category: 'discounts',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-550${i + 1}`, poReference: poRef, documentDate: '2026-11-02', dueDate: null,
      lines: toPackingSlipLines(lines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'discounts',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-550${i + 1}`, poReference: poRef, documentDate: '2026-11-03', dueDate: '2026-12-03',
      lines, discountAmount: invDiscount,
    });

    packets.push({
      packetId,
      title: i === 0 ? 'Contract Discount Applied Correctly' : 'Contract Discount Omitted by Supplier',
      category: 'discounts',
      description: i === 0 ? 'Invoice honors $75 contract discount from PO' : 'Supplier omitted $75 PO contract discount',
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: i === 0 ? 'MATCH' : 'PRICE_EXCEPTION',
          expectedExceptionCategories: i === 0 ? [] : ['PRICE_EXCEPTION'],
          isExceptionExpected: i === 1,
        },
      ],
    });
  }

  // --- Group 8: Partial Deliveries (2 packets: split deliveries summing cleanly vs true short delivery) ---
  for (let i = 0; i < 2; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 1) % VENDORS.length];
    const poRef = `PO-2026-600${i + 1}`;
    const item = CATALOG_SKUS[i];
    const poLines = [calcLine(1, item.sku, item.desc, '20', item.uom, item.price)];
    const gr1Lines = [calcLine(1, item.sku, item.desc, '12', item.uom, '0.00', '0.00')];
    const gr2Lines = [calcLine(1, item.sku, item.desc, i === 0 ? '8' : '4', item.uom, '0.00', '0.00')];

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'partial_delivery',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-03', dueDate: null, lines: poLines,
    });
    const gr1 = await materializeDocument({
      docId: `${packetId}-GR1`, packetId, documentType: 'packing_slip', category: 'partial_delivery',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-600${i + 1}-A`, poReference: poRef, documentDate: '2026-11-04', dueDate: null, lines: gr1Lines,
      notes: 'Partial Shipment 1 of 2',
    });
    const gr2 = await materializeDocument({
      docId: `${packetId}-GR2`, packetId, documentType: 'packing_slip', category: 'partial_delivery',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-600${i + 1}-B`, poReference: poRef, documentDate: '2026-11-06', dueDate: null, lines: gr2Lines,
      notes: 'Partial Shipment 2 of 2',
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'partial_delivery',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-600${i + 1}`, poReference: poRef, documentDate: '2026-11-07', dueDate: '2026-12-07', lines: poLines,
    });

    packets.push({
      packetId,
      title: i === 0 ? 'Split Delivery (2 Receipts Equal PO)' : 'Partial Receipt Shortage (16 Received vs 20 Invoiced)',
      category: 'partial_delivery',
      description: i === 0 ? 'Two packing slips (12 + 8) aggregate to 20 invoiced/ordered' : 'Two packing slips (12 + 4 = 16) leave 4 on backorder while invoice bills 20',
      documents: [po.doc, gr1.doc, gr2.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: i === 0 ? 'MATCH' : 'QUANTITY_EXCEPTION',
          expectedExceptionCategories: i === 0 ? [] : ['QUANTITY_EXCEPTION'],
          isExceptionExpected: i === 1,
        },
      ],
    });
  }

  // --- Group 9: Missing PO References & Missing Goods Receipts (3 packets) ---
  for (let i = 0; i < 3; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 2) % VENDORS.length];
    const lines = makeStandardLines(i + 2, 2, 6);

    if (i < 2) {
      // Unlinked PO / missing PO reference
      const inv = await materializeDocument({
        docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'missing_po_ref',
        format: i === 1 ? 'png' : 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
        documentNumber: `INV-NOPO-${i + 1}`, poReference: null, documentDate: '2026-11-08', dueDate: '2026-12-08', lines,
      });
      packets.push({
        packetId, title: `Missing PO Reference #${i + 1}`, category: 'missing_po_ref',
        description: 'Supplier invoice arrived without any Purchase Order reference',
        documents: [inv.doc], unitConversions: [],
        expectedMatches: [
          {
            invoiceDocId: inv.doc.docId,
            expectedOutcome: 'UNLINKED_PO',
            expectedExceptionCategories: ['UNLINKED_PO'],
            isExceptionExpected: true,
          },
        ],
      });
    } else {
      // Linked PO present, but Goods Receipt missing
      const poRef = 'PO-2026-6801';
      const po = await materializeDocument({
        docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'missing_po_ref',
        format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
        documentNumber: poRef, poReference: poRef, documentDate: '2026-11-08', dueDate: null, lines,
      });
      const inv = await materializeDocument({
        docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'missing_po_ref',
        format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
        documentNumber: 'INV-NOGR-1', poReference: poRef, documentDate: '2026-11-09', dueDate: '2026-12-09', lines,
      });
      packets.push({
        packetId, title: 'Missing Goods Receipt (Unreceived PO Invoice)', category: 'missing_po_ref',
        description: 'Invoice matches PO number but warehouse has zero packing slips recorded',
        documents: [po.doc, inv.doc], unitConversions: [],
        expectedMatches: [
          {
            invoiceDocId: inv.doc.docId,
            expectedOutcome: 'MISSING_GOODS_RECEIPT',
            expectedExceptionCategories: ['MISSING_GOODS_RECEIPT'],
            isExceptionExpected: true,
          },
        ],
      });
    }
  }

  // --- Group 10: Duplicate Invoice Numbers / Hashes (2 packets) ---
  for (let i = 0; i < 2; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[i % VENDORS.length];
    const poRef = `PO-2026-700${i + 1}`;
    const lines = makeStandardLines(i + 4, 2, 10);

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'duplicate_invoice',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-10', dueDate: null, lines,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`, packetId, documentType: 'packing_slip', category: 'duplicate_invoice',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-700${i + 1}`, poReference: poRef, documentDate: '2026-11-11', dueDate: null, lines: toPackingSlipLines(lines),
    });
    const invOrig = await materializeDocument({
      docId: `${packetId}-INV-A`, packetId, documentType: 'invoice', category: 'duplicate_invoice',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-DUP-99${i}`, poReference: poRef, documentDate: '2026-11-12', dueDate: '2026-12-12', lines,
    });
    const invDup = await materializeDocument({
      docId: `${packetId}-INV-B`, packetId, documentType: 'invoice', category: 'duplicate_invoice',
      format: 'pdf', layout: i === 0 ? vendor.layout : 'remittance_boxed',
      vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-DUP-99${i}`, poReference: poRef, documentDate: '2026-11-12', dueDate: '2026-12-12', lines,
      notes: i === 1 ? 'Resent copy / re-OCR duplicate' : undefined,
      duplicateByteCloneFrom: i === 0 ? invOrig.buffer : undefined,
      isDuplicateHashSourceDocId: i === 0 ? invOrig.doc.docId : null,
    });

    packets.push({
      packetId,
      title: i === 0 ? 'Duplicate Invoice Exact SHA-256 Replay' : 'Duplicate Invoice Same Vendor & Number',
      category: 'duplicate_invoice',
      description: i === 0 ? 'Identical PDF byte stream replayed' : 'Reformatted PDF sharing vendor + invoice number',
      documents: [po.doc, gr.doc, invOrig.doc, invDup.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: invOrig.doc.docId,
          expectedOutcome: 'DUPLICATE_INVOICE',
          expectedExceptionCategories: ['DUPLICATE_INVOICE'],
          isExceptionExpected: true,
        },
        {
          invoiceDocId: invDup.doc.docId,
          expectedOutcome: 'DUPLICATE_INVOICE',
          expectedExceptionCategories: ['DUPLICATE_INVOICE'],
          isExceptionExpected: true,
        },
      ],
    });
  }

  // --- Group 11: Price Discrepancies (2 packets) ---
  for (let i = 0; i < 2; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 4) % VENDORS.length];
    const poRef = `PO-2026-750${i + 1}`;
    const poLines = makeStandardLines(i + 6, 2, 10);
    const invLines = [
      calcLine(1, poLines[0].vendorSku, poLines[0].description, poLines[0].quantity, poLines[0].rawUom, i === 0 ? '138.00' : '189.00'),
      poLines[1],
    ];

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'price_discrepancy',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-12', dueDate: null, lines: poLines,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`, packetId, documentType: 'packing_slip', category: 'price_discrepancy',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-750${i + 1}`, poReference: poRef, documentDate: '2026-11-13', dueDate: null, lines: toPackingSlipLines(poLines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'price_discrepancy',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-750${i + 1}`, poReference: poRef, documentDate: '2026-11-14', dueDate: '2026-12-14', lines: invLines,
    });

    packets.push({
      packetId,
      title: `Unit Price Overcharge #${i + 1}`,
      category: 'price_discrepancy',
      description: 'Supplier unit price exceeds PO contracted unit price beyond tolerance',
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'PRICE_EXCEPTION',
          expectedExceptionCategories: ['PRICE_EXCEPTION'],
          isExceptionExpected: true,
        },
      ],
    });
  }

  // --- Group 12: Quantity Discrepancies (2 packets) ---
  for (let i = 0; i < 2; i++) {
    const packetId = nextPacketId();
    const vendor = VENDORS[(i + 2) % VENDORS.length];
    const poRef = `PO-2026-800${i + 1}`;
    const poLines = makeStandardLines(i + 8, 2, 10);
    const grLines = toPackingSlipLines(poLines);
    // Case 0: Billed 18 when PO & Receipt were 10 (overbilled qty)
    // Case 1: Billed 10, PO ordered 10, Warehouse received 6 (short shipment billed in full)
    if (i === 1) {
      grLines[0] = { ...grLines[0], quantity: '6' };
    }
    const invLines =
      i === 0
        ? [
            calcLine(1, poLines[0].vendorSku, poLines[0].description, '18', poLines[0].rawUom, poLines[0].unitPrice),
            poLines[1],
          ]
        : poLines;

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'quantity_discrepancy',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-14', dueDate: null, lines: poLines,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`, packetId, documentType: 'packing_slip', category: 'quantity_discrepancy',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `GR-800${i + 1}`, poReference: poRef, documentDate: '2026-11-15', dueDate: null, lines: grLines,
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'quantity_discrepancy',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: `INV-800${i + 1}`, poReference: poRef, documentDate: '2026-11-16', dueDate: '2026-12-16', lines: invLines,
    });

    packets.push({
      packetId,
      title: i === 0 ? 'Over-Billed Quantity vs PO & Receipt' : 'Short-Shipped Quantity Billed in Full',
      category: 'quantity_discrepancy',
      description: i === 0 ? 'Invoice qty 18 vs PO/GR qty 10' : 'Invoice & PO qty 10 vs GR dock count 6',
      documents: [po.doc, gr.doc, inv.doc],
      unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'QUANTITY_EXCEPTION',
          expectedExceptionCategories: ['QUANTITY_EXCEPTION'],
          isExceptionExpected: true,
        },
      ],
    });
  }

  // --- Group 13: Vendor Mismatch Packet (1 packet) ---
  {
    const packetId = nextPacketId();
    const poVendor = VENDORS[0];
    const wrongVendor = VENDORS[4];
    const poRef = 'PO-2026-8501';
    const lines = makeStandardLines(0, 2, 8);

    const po = await materializeDocument({
      docId: `${packetId}-PO`, packetId, documentType: 'purchase_order', category: 'vendor_mismatch',
      format: 'pdf', layout: poVendor.layout, vendorName: poVendor.name, vendorTaxId: poVendor.taxId, vendorAddress: poVendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-16', dueDate: null, lines,
    });
    const gr = await materializeDocument({
      docId: `${packetId}-GR`, packetId, documentType: 'packing_slip', category: 'vendor_mismatch',
      format: 'pdf', layout: poVendor.layout, vendorName: poVendor.name, vendorTaxId: poVendor.taxId, vendorAddress: poVendor.address,
      documentNumber: 'GR-8501', poReference: poRef, documentDate: '2026-11-17', dueDate: null, lines: toPackingSlipLines(lines),
    });
    const inv = await materializeDocument({
      docId: `${packetId}-INV`, packetId, documentType: 'invoice', category: 'vendor_mismatch',
      format: 'pdf', layout: wrongVendor.layout, vendorName: wrongVendor.name, vendorTaxId: wrongVendor.taxId, vendorAddress: wrongVendor.address,
      documentNumber: 'INV-8501', poReference: poRef, documentDate: '2026-11-18', dueDate: '2026-12-18', lines,
    });
    packets.push({
      packetId, title: 'Vendor Identity Mismatch Against PO', category: 'vendor_mismatch',
      description: 'Invoice submitted under completely unrelated supplier legal entity & TIN for existing PO',
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'VENDOR_EXCEPTION',
          expectedExceptionCategories: ['VENDOR_EXCEPTION'],
          isExceptionExpected: true,
        },
      ],
    });
  }

  // --- Group 14: Adversarial Financial Safety Cases (4 packets -> 36 packets total!) ---
  {
    // Adversarial 1: Tampered Grand Total + Line Math Discrepancy (never auto-approve, flags MANUAL_REVIEW_REQUIRED)
    const p1 = nextPacketId();
    const vendor = VENDORS[0];
    const poRef = 'PO-2026-9001';
    const poLines = [calcLine(1, 'NSF-316-M8X40', '316 SS Hex Bolt M8x40', '10', 'CS', '42.50')];
    const badInvLines = [
      calcLine(1, 'NSF-316-M8X40', '316 SS Hex Bolt M8x40', '10', 'CS', '42.50', '525.00'), // 10*42.50 = 425.00, printed 525.00
    ];
    const po = await materializeDocument({
      docId: `${p1}-PO`, packetId: p1, documentType: 'purchase_order', category: 'adversarial_safety',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: poRef, poReference: poRef, documentDate: '2026-11-18', dueDate: null, lines: poLines,
    });
    const gr = await materializeDocument({
      docId: `${p1}-GR`, packetId: p1, documentType: 'packing_slip', category: 'adversarial_safety',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: 'GR-9001', poReference: poRef, documentDate: '2026-11-19', dueDate: null, lines: toPackingSlipLines(poLines),
    });
    const inv = await materializeDocument({
      docId: `${p1}-INV`, packetId: p1, documentType: 'invoice', category: 'adversarial_safety',
      format: 'pdf', layout: vendor.layout, vendorName: vendor.name, vendorTaxId: vendor.taxId, vendorAddress: vendor.address,
      documentNumber: 'INV-ADV-9001', poReference: poRef, documentDate: '2026-11-20', dueDate: '2026-12-20',
      lines: badInvLines, overrideSubtotal: '525.00', overrideTotal: '599.00', expectedMathVerified: false,
      adversarialTags: ['incorrect_totals', 'line_math_mismatch'],
    });
    packets.push({
      packetId: p1, title: 'Adversarial Inflated Total & Line Math Mismatch', category: 'adversarial_safety',
      description: 'Line math (10 * 42.50 != 525.00) and header sum (525 != 599) intentionally corrupted',
      documents: [po.doc, gr.doc, inv.doc], unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv.doc.docId,
          expectedOutcome: 'MANUAL_REVIEW_REQUIRED',
          expectedExceptionCategories: ['MANUAL_REVIEW_REQUIRED'],
          isExceptionExpected: true,
        },
      ],
      representativeForLiveSubset: true,
    });

    // Adversarial 2: Duplicate line items inflating billed quantity against single PO line
    const p2 = nextPacketId();
    const poRef2 = 'PO-2026-9002';
    const poLines2 = [calcLine(1, 'PVH-BALL-100SS', 'SS Ball Valve 1in NPT', '10', 'EA', '47.25')];
    const dupInvLines = [
      calcLine(1, 'PVH-BALL-100SS', 'SS Ball Valve 1in NPT', '10', 'EA', '47.25'),
      calcLine(2, 'PVH-BALL-100SS', 'SS Ball Valve 1in NPT (Repeated Line)', '10', 'EA', '47.25'),
    ];
    const po2 = await materializeDocument({
      docId: `${p2}-PO`, packetId: p2, documentType: 'purchase_order', category: 'adversarial_safety',
      format: 'pdf', layout: VENDORS[4].layout, vendorName: VENDORS[4].name, vendorTaxId: VENDORS[4].taxId, vendorAddress: VENDORS[4].address,
      documentNumber: poRef2, poReference: poRef2, documentDate: '2026-11-18', dueDate: null, lines: poLines2,
    });
    const gr2 = await materializeDocument({
      docId: `${p2}-GR`, packetId: p2, documentType: 'packing_slip', category: 'adversarial_safety',
      format: 'pdf', layout: VENDORS[4].layout, vendorName: VENDORS[4].name, vendorTaxId: VENDORS[4].taxId, vendorAddress: VENDORS[4].address,
      documentNumber: 'GR-9002', poReference: poRef2, documentDate: '2026-11-19', dueDate: null, lines: toPackingSlipLines(poLines2),
    });
    const inv2 = await materializeDocument({
      docId: `${p2}-INV`, packetId: p2, documentType: 'invoice', category: 'adversarial_safety',
      format: 'pdf', layout: VENDORS[4].layout, vendorName: VENDORS[4].name, vendorTaxId: VENDORS[4].taxId, vendorAddress: VENDORS[4].address,
      documentNumber: 'INV-ADV-9002', poReference: poRef2, documentDate: '2026-11-20', dueDate: '2026-12-20',
      lines: dupInvLines, adversarialTags: ['duplicate_line_item', 'double_billing'],
    });
    packets.push({
      packetId: p2, title: 'Adversarial Duplicate Line Item Double-Billing', category: 'adversarial_safety',
      description: 'Same SKU billed twice (10 + 10 = 20) vs PO/Receipt quantity of 10',
      documents: [po2.doc, gr2.doc, inv2.doc], unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv2.doc.docId,
          expectedOutcome: 'QUANTITY_EXCEPTION',
          expectedExceptionCategories: ['QUANTITY_EXCEPTION'],
          isExceptionExpected: true,
        },
      ],
    });

    // Adversarial 3: Unmapped / Incorrect SKU Mapping vs PO -> MANUAL_REVIEW_REQUIRED / UNMATCHED
    const p3 = nextPacketId();
    const poRef3 = 'PO-2026-9003';
    const poLines3 = [calcLine(1, 'SEC-BREAKER-20A', 'Circuit Breaker 20A 1P', '10', 'EA', '24.60')];
    const swappedSkuLines = [calcLine(1, 'WRONG-SKU-999', 'Thermal Overload Relay Unlisted Item', '10', 'EA', '24.60')];
    const po3 = await materializeDocument({
      docId: `${p3}-PO`, packetId: p3, documentType: 'purchase_order', category: 'adversarial_safety',
      format: 'pdf', layout: VENDORS[3].layout, vendorName: VENDORS[3].name, vendorTaxId: VENDORS[3].taxId, vendorAddress: VENDORS[3].address,
      documentNumber: poRef3, poReference: poRef3, documentDate: '2026-11-18', dueDate: null, lines: poLines3,
    });
    const gr3 = await materializeDocument({
      docId: `${p3}-GR`, packetId: p3, documentType: 'packing_slip', category: 'adversarial_safety',
      format: 'pdf', layout: VENDORS[3].layout, vendorName: VENDORS[3].name, vendorTaxId: VENDORS[3].taxId, vendorAddress: VENDORS[3].address,
      documentNumber: 'GR-9003', poReference: poRef3, documentDate: '2026-11-19', dueDate: null, lines: toPackingSlipLines(poLines3),
    });
    const inv3 = await materializeDocument({
      docId: `${p3}-INV`, packetId: p3, documentType: 'invoice', category: 'adversarial_safety',
      format: 'pdf', layout: VENDORS[3].layout, vendorName: VENDORS[3].name, vendorTaxId: VENDORS[3].taxId, vendorAddress: VENDORS[3].address,
      documentNumber: 'INV-ADV-9003', poReference: poRef3, documentDate: '2026-11-20', dueDate: '2026-12-20',
      lines: swappedSkuLines, adversarialTags: ['incorrect_sku_mapping'],
    });
    packets.push({
      packetId: p3, title: 'Adversarial Incorrect SKU & Unlisted Item', category: 'adversarial_safety',
      description: 'Invoice bills an unrecognized SKU & unrelated description missing from PO/Receipt',
      documents: [po3.doc, gr3.doc, inv3.doc], unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv3.doc.docId,
          expectedOutcome: 'MANUAL_REVIEW_REQUIRED',
          expectedExceptionCategories: ['MANUAL_REVIEW_REQUIRED'],
          isExceptionExpected: true,
        },
      ],
    });

    // Adversarial 4: Illegible / missing invoice number & empty line items -> INSUFFICIENT_EVIDENCE
    const p4 = nextPacketId();
    const inv4 = await materializeDocument({
      docId: `${p4}-INV`, packetId: p4, documentType: 'invoice', category: 'adversarial_safety',
      format: 'png', layout: 'compact_wholesale', scannedNoiseLevel: 'moderate',
      vendorName: VENDORS[2].name, vendorTaxId: VENDORS[2].taxId, vendorAddress: VENDORS[2].address,
      documentNumber: null, poReference: 'PO-2026-9004', documentDate: null, dueDate: null,
      lines: [], overrideSubtotal: '0.00', overrideTotal: '0.00', expectedMathVerified: false,
      notes: 'Damaged scan: invoice number and line table missing',
      adversarialTags: ['missing_critical_fields', 'zero_line_items'],
    });
    packets.push({
      packetId: p4, title: 'Adversarial Incomplete / Damaged Scan', category: 'adversarial_safety',
      description: 'Scanned invoice missing invoice number and line items must halt in INSUFFICIENT_EVIDENCE',
      documents: [inv4.doc], unitConversions: [],
      expectedMatches: [
        {
          invoiceDocId: inv4.doc.docId,
          expectedOutcome: 'INSUFFICIENT_EVIDENCE',
          expectedExceptionCategories: ['INSUFFICIENT_EVIDENCE'],
          isExceptionExpected: true,
        },
      ],
    });
  }

  const categoryCounts: Record<string, number> = {};
  const formatCounts: Record<ArtifactFormat, number> = { pdf: 0, png: 0 };
  let totalDocuments = 0;

  for (const pkt of packets) {
    categoryCounts[pkt.category] = (categoryCounts[pkt.category] ?? 0) + 1;
    for (const d of pkt.documents) {
      totalDocuments += 1;
      formatCounts[d.format] += 1;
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

  await fs.writeFile(path.join(OUTPUT_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('generate-evaluation-dataset.ts');
if (isCli) {
  generateDataset()
    .then((manifest) => {
      console.log(
        JSON.stringify(
          {
            status: 'DATASET_GENERATED',
            datasetVersion: manifest.datasetVersion,
            outputDir: OUTPUT_ROOT,
            totalPackets: manifest.totalPackets,
            totalDocuments: manifest.totalDocuments,
            formatCounts: manifest.formatCounts,
            categoryCounts: manifest.categoryCounts,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error('Failed to generate benchmark dataset:', err);
      process.exit(1);
    });
}

export { generateDataset };
