import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSku, normalizeUom, validateAndReconcileExtraction } from './extractionValidator';
import { ExtractionRecord } from '../types/ap';

function makeValidExtraction(): ExtractionRecord {
  return {
    modelUsed: 'gemini-4-hydrogen',
    vendorName: 'Apex Fasteners & Hardware Corp.',
    vendorTaxId: '94-3829104',
    vendorAddress: '1420 Harbor Way, Tacoma, WA 98421',
    documentNumber: 'INV-2026-8841',
    poReference: 'PO-2026-4410',
    documentDate: '2026-11-18',
    dueDate: '2026-12-18',
    currency: 'USD',
    subtotal: '1250.00',
    taxAmount: '100.00',
    shippingAmount: '45.00',
    discountAmount: '0.00',
    totalAmount: '1395.00',
    fieldEvidence: {
      vendorName: { rawExcerpt: 'APEX FASTENERS & HARDWARE CORP.', pageNumber: 1, confidence: 0.99 },
      documentNumber: { rawExcerpt: 'Invoice # INV-2026-8841', pageNumber: 1, confidence: 0.99 },
      totalAmount: { rawExcerpt: 'TOTAL DUE: $1,395.00', pageNumber: 1, confidence: 0.98 },
    },
    issues: [],
    mathVerified: false,
    lineItems: [
      {
        id: 'li-1',
        lineNumber: 1,
        vendorSku: 'apx 402-ss',
        normalizedSku: null,
        description: '316 Stainless Hex Bolts 1/2" x 2"',
        quantity: '20',
        rawUom: 'Cases',
        normalizedUom: 'EA',
        unitPrice: '40.00',
        lineTotal: '800.00',
        evidence: { rawExcerpt: 'APX 402-SS | 20 Cases @ $40.00 = $800.00', pageNumber: 1, confidence: 0.97 },
        mathStatus: 'exact',
        mathDelta: '0.00',
      },
      {
        id: 'li-2',
        lineNumber: 2,
        vendorSku: 'apx-910',
        normalizedSku: null,
        description: 'Heavy Duty Lock Washers',
        quantity: '24',
        rawUom: 'Boxes',
        normalizedUom: 'EA',
        unitPrice: '18.75',
        lineTotal: '450.00',
        evidence: { rawExcerpt: 'APX-910 | 24 Boxes @ $18.75 = $450.00', pageNumber: 1, confidence: 0.96 },
        mathStatus: 'exact',
        mathDelta: '0.00',
      },
    ],
  };
}

test('normalizes vendor SKUs and wholesale UOMs deterministically', () => {
  assert.equal(normalizeSku('  apx 402-ss  '), 'APX-402-SS');
  assert.deepEqual(normalizeUom('Cartons'), { normalized: 'CS', recognized: true });
  assert.deepEqual(normalizeUom('Skid'), { normalized: 'PLT', recognized: true });
  assert.deepEqual(normalizeUom('Bundles'), { normalized: 'BDL', recognized: true });
  assert.deepEqual(normalizeUom('WidgetBundle'), { normalized: 'WIDGET', recognized: false });
});

test('valid extraction never auto-approves and enters needs_review', () => {
  const result = validateAndReconcileExtraction('invoice', makeValidExtraction());
  assert.equal(result.mathVerified, true);
  assert.equal(result.canApproveWithoutOverride, true);
  assert.equal(result.recommendedStatus, 'needs_review');
  assert.equal(result.extraction.lineItems[0].normalizedUom, 'CS');
  assert.equal(result.extraction.lineItems[0].normalizedSku, 'APX-402-SS');
  assert.equal(result.extraction.lineItems[1].normalizedUom, 'BX');
});

test('flags exact-decimal line math discrepancy and blocks clean approval', () => {
  const bad = makeValidExtraction();
  bad.lineItems[1].lineTotal = '462.00'; // 24 * 18.75 = 450.00 (+12.00 overbill)
  const result = validateAndReconcileExtraction('invoice', bad);

  assert.equal(result.mathVerified, false);
  assert.equal(result.canApproveWithoutOverride, false);
  assert.equal(result.recommendedStatus, 'exception');
  assert.equal(result.extraction.lineItems[1].mathStatus, 'mismatch');
  assert.equal(result.extraction.lineItems[1].mathDelta, '12.00');
  assert.ok(result.extraction.issues.some((i) => i.code === 'LINE_MATH_DISCREPANCY'));
});

test('missing required fields produce explicit review states instead of silent defaults', () => {
  const incomplete = makeValidExtraction();
  incomplete.vendorName = null;
  incomplete.poReference = null;
  const result = validateAndReconcileExtraction('invoice', incomplete);

  assert.equal(result.recommendedStatus, 'exception');
  assert.ok(result.extraction.issues.some((i) => i.code === 'MISSING_REQUIRED_FIELD' && i.field === 'vendorName'));
  assert.ok(result.extraction.issues.some((i) => i.code === 'MISSING_PO_REFERENCE'));
});
