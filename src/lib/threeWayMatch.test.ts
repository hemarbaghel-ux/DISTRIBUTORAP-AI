import test from 'node:test';
import assert from 'node:assert/strict';
import { runOrganizationThreeWayMatches, runThreeWayMatch } from './threeWayMatch';
import { DocumentRecord, UnitConversionRule } from '../types/ap';

interface MakeDocOverrides {
  id: string;
  documentType: DocumentRecord['documentType'];
  docNum: string | null;
  poRef: string | null;
  vendorName?: string;
  vendorTaxId?: string | null;
  sha256Hash?: string;
  qty?: string;
  unitPrice?: string;
  uom?: string;
  sku?: string;
  description?: string;
  taxAmount?: string;
  shippingAmount?: string;
  discountAmount?: string;
  subtotal?: string;
  totalAmount?: string;
}

function makeDoc(opts: MakeDocOverrides): DocumentRecord {
  const qty = opts.qty ?? '20';
  const unitPrice = opts.unitPrice ?? '40.00';
  const lineTotal = (Number(qty) * Number(unitPrice)).toFixed(2);
  const subtotal = opts.subtotal ?? lineTotal;
  const taxAmount = opts.taxAmount ?? '0.00';
  const shippingAmount = opts.shippingAmount ?? '0.00';
  const discountAmount = opts.discountAmount ?? '0.00';
  const totalAmount =
    opts.totalAmount ??
    (Number(subtotal) + Number(taxAmount) + Number(shippingAmount) - Number(discountAmount)).toFixed(2);

  return {
    id: opts.id,
    organizationId: 'org-1',
    documentType: opts.documentType,
    originalFilename: `${opts.docNum ?? opts.id}.pdf`,
    mimeType: 'application/pdf',
    fileSizeBytes: 102400,
    sha256Hash: opts.sha256Hash ?? `hash-${opts.id}`,
    status: 'needs_review',
    uploadedByEmail: 'ap@distributor.com',
    createdAt: '2026-11-20T10:00:00Z',
    updatedAt: '2026-11-20T10:00:00Z',
    extraction: {
      modelUsed: 'gemini-4-hydrogen',
      vendorName: opts.vendorName ?? 'Apex Fasteners & Hardware Corp.',
      vendorTaxId: opts.vendorTaxId !== undefined ? opts.vendorTaxId : '94-3829104',
      vendorAddress: null,
      documentNumber: opts.docNum,
      poReference: opts.poRef,
      documentDate: '2026-11-18',
      dueDate: '2026-12-18',
      currency: 'USD',
      subtotal,
      taxAmount,
      shippingAmount,
      discountAmount,
      totalAmount,
      fieldEvidence: {},
      issues: [],
      mathVerified: true,
      lineItems: [
        {
          id: `${opts.id}-li-1`,
          lineNumber: 1,
          vendorSku: opts.sku ?? 'APX-402-SS',
          normalizedSku: opts.sku ?? 'APX-402-SS',
          description: opts.description ?? '316 Stainless Hex Bolts M8 x 40mm',
          quantity: qty,
          rawUom: opts.uom ?? 'CS',
          normalizedUom: opts.uom ?? 'CS',
          unitPrice,
          lineTotal,
          evidence: { rawExcerpt: `${opts.sku ?? 'APX-402-SS'} line`, pageNumber: 1, confidence: 0.99 },
          mathStatus: 'exact',
          mathDelta: '0.00',
        },
      ],
    },
  };
}

// Scenario 1: Fully matching invoice, PO, and goods receipt
test('Scenario 1: exact three-way match returns MATCH with zero variance and zero exceptions', () => {
  const inv = makeDoc({ id: 'inv-1', documentType: 'invoice', docNum: 'INV-100', poRef: 'PO-4410' });
  const po = makeDoc({ id: 'po-1', documentType: 'purchase_order', docNum: 'PO-4410', poRef: 'PO-4410' });
  const gr = makeDoc({
    id: 'gr-1',
    documentType: 'packing_slip',
    docNum: 'PS-9912',
    poRef: 'PO-4410',
    unitPrice: '0.00',
  });

  const res = runThreeWayMatch(inv, po, [gr]);
  assert.equal(res.outcome, 'MATCH');
  assert.equal(res.overallStatus, 'matched');
  assert.equal(res.totalVariance, '0.00');
  assert.equal(res.structuredExceptions.length, 0);
  assert.equal(res.lines[0].status, 'matched');
});

// Scenario 2: Invoice price mismatch (+ within-tolerance verification)
test('Scenario 2: detects invoice price mismatch (PRICE_EXCEPTION) and respects tolerance (MATCH_WITH_TOLERANCE)', () => {
  const po = makeDoc({ id: 'po-2', documentType: 'purchase_order', docNum: 'PO-4411', poRef: 'PO-4411', unitPrice: '40.00' });
  const gr = makeDoc({ id: 'gr-2', documentType: 'packing_slip', docNum: 'PS-9913', poRef: 'PO-4411', unitPrice: '0.00' });

  // $2.50 over PO unit price -> PRICE_EXCEPTION
  const invOver = makeDoc({ id: 'inv-2a', documentType: 'invoice', docNum: 'INV-101', poRef: 'PO-4411', unitPrice: '42.50' });
  const resOver = runThreeWayMatch(invOver, po, [gr]);
  assert.equal(resOver.outcome, 'PRICE_EXCEPTION');
  assert.equal(resOver.overallStatus, 'variance_exception');
  assert.equal(resOver.lines[0].status, 'price_variance');
  assert.equal(resOver.lines[0].priceVariance, '2.50');
  assert.equal(resOver.totalVariance, '50.00');
  assert.ok(resOver.structuredExceptions.some((ex) => ex.category === 'PRICE_EXCEPTION'));

  // $0.05 over PO unit price with $0.10 tolerance -> MATCH_WITH_TOLERANCE
  const invMinor = makeDoc({ id: 'inv-2b', documentType: 'invoice', docNum: 'INV-102', poRef: 'PO-4411', unitPrice: '40.05' });
  const resTol = runThreeWayMatch(invMinor, po, [gr], {
    unitPriceTolerance: '0.10',
    quantityTolerance: '0',
    taxTolerance: '0.05',
    freightTolerance: '0.00',
  });
  assert.equal(resTol.outcome, 'MATCH_WITH_TOLERANCE');
  assert.equal(resTol.overallStatus, 'matched_with_tolerance');
  assert.equal(resTol.structuredExceptions.length, 0);
});

// Scenario 3: Invoice quantity mismatch
test('Scenario 3: detects quantity over-billing against received goods (QUANTITY_EXCEPTION)', () => {
  const inv = makeDoc({ id: 'inv-3', documentType: 'invoice', docNum: 'INV-103', poRef: 'PO-4412', qty: '20', unitPrice: '40.00' });
  const po = makeDoc({ id: 'po-3', documentType: 'purchase_order', docNum: 'PO-4412', poRef: 'PO-4412', qty: '20', unitPrice: '40.00' });
  const gr = makeDoc({ id: 'gr-3', documentType: 'packing_slip', docNum: 'PS-9914', poRef: 'PO-4412', qty: '18', unitPrice: '0.00' });

  const res = runThreeWayMatch(inv, po, [gr]);
  assert.equal(res.outcome, 'QUANTITY_EXCEPTION');
  assert.equal(res.lines[0].status, 'qty_variance');
  assert.equal(res.lines[0].qtyVariance, '2.00');
  assert.equal(res.totalInvoiced, '800.00');
  assert.equal(res.totalPoExpected, '720.00');
  assert.equal(res.totalVariance, '80.00');
  assert.ok(res.structuredExceptions.some((ex) => ex.category === 'QUANTITY_EXCEPTION'));
});

// Scenario 4: Partial goods receipt & multi-receipt aggregation
test('Scenario 4: supports partial goods receipt backorder tracking and multi-receipt aggregation', () => {
  const po = makeDoc({ id: 'po-4', documentType: 'purchase_order', docNum: 'PO-4413', poRef: 'PO-4413', qty: '20', unitPrice: '40.00' });
  const grPart1 = makeDoc({ id: 'gr-4a', documentType: 'packing_slip', docNum: 'PS-9915A', poRef: 'PO-4413', qty: '12', unitPrice: '0.00' });
  const grPart2 = makeDoc({ id: 'gr-4b', documentType: 'packing_slip', docNum: 'PS-9915B', poRef: 'PO-4413', qty: '8', unitPrice: '0.00' });

  // Partial invoice matching 12 received units while 8 remain on backorder
  const invPartial = makeDoc({ id: 'inv-4a', documentType: 'invoice', docNum: 'INV-104A', poRef: 'PO-4413', qty: '12', unitPrice: '40.00' });
  const resPartial = runThreeWayMatch(invPartial, po, [grPart1]);
  assert.equal(resPartial.outcome, 'MATCH');
  assert.equal(resPartial.lines[0].receivedQty, '12');
  assert.equal(resPartial.lines[0].backorderQty, '8');

  // Full invoice matching aggregated 12 + 8 = 20 received across two packing slips
  const invFull = makeDoc({ id: 'inv-4b', documentType: 'invoice', docNum: 'INV-104B', poRef: 'PO-4413', qty: '20', unitPrice: '40.00' });
  const resAgg = runThreeWayMatch(invFull, po, [grPart1, grPart2]);
  assert.equal(resAgg.outcome, 'MATCH');
  assert.equal(resAgg.packingSlipDocIds.length, 2);
  assert.equal(resAgg.lines[0].receivedQty, '20');
  assert.equal(resAgg.lines[0].backorderQty, null);
});

// Scenario 5: Unlinked PO
test('Scenario 5: invoice without matching Purchase Order produces UNLINKED_PO exception', () => {
  const inv = makeDoc({ id: 'inv-5', documentType: 'invoice', docNum: 'INV-105', poRef: null });
  const res = runThreeWayMatch(inv, null, []);
  assert.equal(res.outcome, 'UNLINKED_PO');
  assert.equal(res.overallStatus, 'missing_supporting_docs');
  assert.ok(res.structuredExceptions.some((ex) => ex.category === 'UNLINKED_PO'));
});

// Scenario 6: Duplicate invoice (by vendor+docNumber AND by SHA-256 hash)
test('Scenario 6: detects duplicate invoice by vendor+number and by identical file hash (DUPLICATE_INVOICE)', () => {
  const po = makeDoc({ id: 'po-6', documentType: 'purchase_order', docNum: 'PO-4415', poRef: 'PO-4415' });
  const gr = makeDoc({ id: 'gr-6', documentType: 'packing_slip', docNum: 'PS-9917', poRef: 'PO-4415', unitPrice: '0.00' });
  const invOrig = makeDoc({ id: 'inv-6a', documentType: 'invoice', docNum: 'INV-DUP-1', poRef: 'PO-4415', sha256Hash: 'same-sha' });
  const invDupNum = makeDoc({ id: 'inv-6b', documentType: 'invoice', docNum: 'INV-DUP-1', poRef: 'PO-4415', sha256Hash: 'diff-sha' });
  const invDupHash = makeDoc({ id: 'inv-6c', documentType: 'invoice', docNum: 'INV-DUP-2', poRef: 'PO-4415', sha256Hash: 'same-sha' });

  const results = runOrganizationThreeWayMatches([po, gr, invOrig, invDupNum, invDupHash]);
  const resDupNum = results.find((r) => r.invoiceDocId === 'inv-6b');
  const resDupHash = results.find((r) => r.invoiceDocId === 'inv-6c');

  assert.equal(resDupNum?.outcome, 'DUPLICATE_INVOICE');
  assert.ok(resDupNum?.structuredExceptions.some((ex) => ex.category === 'DUPLICATE_INVOICE'));
  assert.equal(resDupHash?.outcome, 'DUPLICATE_INVOICE');
});

// Scenario 7: Inconsistent vendor SKU -> description similarity candidate requires manual review
test('Scenario 7: inconsistent vendor SKU identifies PO candidate via description similarity and flags MANUAL_REVIEW_REQUIRED', () => {
  const inv = makeDoc({
    id: 'inv-7',
    documentType: 'invoice',
    docNum: 'INV-107',
    poRef: 'PO-4416',
    sku: 'VND-HEX-840',
    description: '316 Stainless Hex Bolts M8 x 40mm Box',
  });
  const po = makeDoc({
    id: 'po-7',
    documentType: 'purchase_order',
    docNum: 'PO-4416',
    poRef: 'PO-4416',
    sku: 'APX-402-SS',
    description: '316 Stainless Hex Bolts M8 x 40mm',
  });
  const gr = makeDoc({
    id: 'gr-7',
    documentType: 'packing_slip',
    docNum: 'PS-9918',
    poRef: 'PO-4416',
    sku: 'APX-402-SS',
    description: '316 Stainless Hex Bolts M8 x 40mm',
    unitPrice: '0.00',
  });

  const res = runThreeWayMatch(inv, po, [gr]);
  assert.equal(res.outcome, 'MANUAL_REVIEW_REQUIRED');
  assert.equal(res.lines[0].matchMethod, 'description_candidate');
  assert.equal(res.lines[0].matchedPoSku, 'APX-402-SS');
  assert.ok((res.lines[0].descriptionSimilarity ?? 0) >= 0.45);
  assert.ok(res.structuredExceptions.some((ex) => ex.category === 'MANUAL_REVIEW_REQUIRED'));
});

// Scenario 8: Unit-of-measure conversion (valid conversion AND missing conversion)
test('Scenario 8: converts CS <-> EA using org unit_conversions rules, and flags missing UOM rules', () => {
  // PO & Receipt in CS (2 CS @ $60.00/CS = $120.00). Invoice billed in EA (24 EA @ $5.00/EA = $120.00).
  const po = makeDoc({ id: 'po-8', documentType: 'purchase_order', docNum: 'PO-4417', poRef: 'PO-4417', qty: '2', uom: 'CS', unitPrice: '60.00' });
  const gr = makeDoc({ id: 'gr-8', documentType: 'packing_slip', docNum: 'PS-9919', poRef: 'PO-4417', qty: '2', uom: 'CS', unitPrice: '0.00' });
  const inv = makeDoc({ id: 'inv-8', documentType: 'invoice', docNum: 'INV-108', poRef: 'PO-4417', qty: '24', uom: 'EA', unitPrice: '5.00' });

  const rules: UnitConversionRule[] = [
    {
      id: 'rule-1',
      organizationId: 'org-1',
      sku: 'APX-402-SS',
      fromUom: 'CS',
      toUom: 'EA',
      multiplier: '12',
    },
  ];

  // With valid conversion rule -> exact MATCH
  const resConverted = runThreeWayMatch(inv, po, [gr], { unitConversions: rules });
  assert.equal(resConverted.outcome, 'MATCH');
  assert.equal(resConverted.totalVariance, '0.00');
  assert.ok(resConverted.lines[0].uomConversionApplied?.includes('CS'));

  // Without conversion rule -> QUANTITY_EXCEPTION (uom_mismatch)
  const resNoRule = runThreeWayMatch(inv, po, [gr], { unitConversions: [] });
  assert.equal(resNoRule.outcome, 'QUANTITY_EXCEPTION');
  assert.equal(resNoRule.lines[0].status, 'uom_mismatch');
  assert.ok(resNoRule.structuredExceptions.some((ex) => ex.category === 'QUANTITY_EXCEPTION'));
});

// Scenario 9: Missing goods receipt
test('Scenario 9: invoice linked to PO without any Goods Receipt returns MISSING_GOODS_RECEIPT', () => {
  const inv = makeDoc({ id: 'inv-9', documentType: 'invoice', docNum: 'INV-109', poRef: 'PO-4418' });
  const po = makeDoc({ id: 'po-9', documentType: 'purchase_order', docNum: 'PO-4418', poRef: 'PO-4418' });

  const res = runThreeWayMatch(inv, po, []);
  assert.equal(res.outcome, 'MISSING_GOODS_RECEIPT');
  assert.equal(res.overallStatus, 'missing_supporting_docs');
  assert.ok(res.structuredExceptions.some((ex) => ex.category === 'MISSING_GOODS_RECEIPT'));
});

// Scenario 10: Tax, freight & discount differences + Vendor mismatch
test('Scenario 10: reconciles tax/freight/discount differences and detects vendor mismatches (VENDOR_EXCEPTION)', () => {
  const po = makeDoc({
    id: 'po-10',
    documentType: 'purchase_order',
    docNum: 'PO-4419',
    poRef: 'PO-4419',
    taxAmount: '64.00',
    shippingAmount: '25.00',
    discountAmount: '20.00',
  });
  const gr = makeDoc({ id: 'gr-10', documentType: 'packing_slip', docNum: 'PS-9920', poRef: 'PO-4419', unitPrice: '0.00' });

  // Tax overbilled by $12.00, freight overbilled by $45.00, discount omitted (-$20.00 variance vs PO)
  const invCharges = makeDoc({
    id: 'inv-10a',
    documentType: 'invoice',
    docNum: 'INV-110A',
    poRef: 'PO-4419',
    taxAmount: '76.00',
    shippingAmount: '70.00',
    discountAmount: '0.00',
  });
  const resCharges = runThreeWayMatch(invCharges, po, [gr]);
  assert.equal(resCharges.outcome, 'PRICE_EXCEPTION');
  assert.equal(resCharges.taxVariance, '12.00');
  assert.equal(resCharges.freightVariance, '45.00');
  assert.equal(resCharges.discountVariance, '-20.00');
  assert.equal(resCharges.structuredExceptions.length, 3);

  // Different vendor entity on invoice vs PO -> VENDOR_EXCEPTION
  const invWrongVendor = makeDoc({
    id: 'inv-10b',
    documentType: 'invoice',
    docNum: 'INV-110B',
    poRef: 'PO-4419',
    vendorName: 'Completely Different Supply LLC',
    vendorTaxId: '11-9999999',
    taxAmount: '64.00',
    shippingAmount: '25.00',
    discountAmount: '20.00',
  });
  const resVendor = runThreeWayMatch(invWrongVendor, po, [gr]);
  assert.equal(resVendor.outcome, 'VENDOR_EXCEPTION');
  assert.ok(resVendor.structuredExceptions.some((ex) => ex.category === 'VENDOR_EXCEPTION'));
});

test('INSUFFICIENT_EVIDENCE triggers when invoice has no vendor, no document number, or no line items', () => {
  const invEmpty = makeDoc({ id: 'inv-11', documentType: 'invoice', docNum: null, poRef: 'PO-4420' });
  invEmpty.extraction.lineItems = [];
  const res = runThreeWayMatch(invEmpty, null, []);
  assert.equal(res.outcome, 'INSUFFICIENT_EVIDENCE');
  assert.ok(res.structuredExceptions.some((ex) => ex.category === 'INSUFFICIENT_EVIDENCE'));
});
