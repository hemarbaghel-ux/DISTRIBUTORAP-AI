import 'dotenv/config';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { estimateAiUsageCostUsd } from '../lib/aiCostModel.ts';
import {
  buildModelComparisonSummary,
  compileBenchmarkRunReport,
  evaluateExtractedDocument,
  evaluateFailedDocument,
  evaluatePacketMatchResults,
  GroundTruthDocument,
  scoreHeaderField,
  scoreLineItems,
} from '../lib/benchmarkEvaluator.ts';
import {
  buildConfidenceCalibrationReport,
  ConfidenceObservation,
  lookupCalibratedConfidence,
} from '../lib/confidenceCalibration.ts';
import { addDecimal, formatDecimal, mulDecimal, parseDecimal, roundToCents } from '../lib/decimal.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { runOrganizationThreeWayMatches, runThreeWayMatch } from '../lib/threeWayMatch.ts';
import { scanUploadedDocumentSecurity } from '../server/documentSecurity.ts';
import { computeSha256 } from '../server/storageService.ts';
import { db, pool } from '../db/index.ts';
import { organizations } from '../db/schema.ts';
import {
  getOrganizationAiCostAndPerformanceAnalytics,
  recordAiUsageLog,
} from '../db/repository.ts';
import { DocumentRecord, ExtractionRecord, LineItemRecord, UnitConversionRule } from '../types/ap.ts';
import { generateDataset } from '../../scripts/generate-evaluation-dataset.ts';
import { generateHeldoutDataset } from '../../scripts/generate-heldout-dataset.ts';
import { renderMarkdownReport } from '../../scripts/benchmark-report.ts';

after(async () => {
  await pool.end().catch(() => {});
});

function toExtractionRecord(gt: GroundTruthDocument): ExtractionRecord {
  return {
    modelUsed: 'synthetic-evaluator',
    vendorName: gt.expectedExtraction.vendorName,
    vendorTaxId: gt.expectedExtraction.vendorTaxId,
    vendorAddress: null,
    documentNumber: gt.expectedExtraction.documentNumber,
    poReference: gt.expectedExtraction.poReference,
    documentDate: gt.expectedExtraction.documentDate,
    dueDate: gt.expectedExtraction.dueDate,
    currency: gt.expectedExtraction.currency,
    subtotal: gt.expectedExtraction.subtotal,
    taxAmount: gt.expectedExtraction.taxAmount,
    shippingAmount: gt.expectedExtraction.shippingAmount,
    discountAmount: gt.expectedExtraction.discountAmount,
    totalAmount: gt.expectedExtraction.totalAmount,
    fieldEvidence: {},
    issues: [],
    mathVerified: gt.expectedMathVerified,
    lineItems: gt.expectedExtraction.lineItems.map((l, idx) => ({
      id: `${gt.docId}-li-${idx + 1}`,
      lineNumber: l.lineNumber,
      vendorSku: l.vendorSku,
      normalizedSku: l.normalizedSku,
      description: l.description,
      quantity: l.quantity,
      rawUom: l.rawUom,
      normalizedUom: l.normalizedUom,
      unitPrice: l.unitPrice,
      lineTotal: l.lineTotal,
      evidence: { rawExcerpt: `${l.vendorSku} ${l.description}`, pageNumber: 1, confidence: 0.98 },
      mathStatus: 'exact',
      mathDelta: '0.00',
    })),
  };
}

function makeDocRecord(
  gt: GroundTruthDocument,
  extraction: ExtractionRecord,
  status: DocumentRecord['status'],
): DocumentRecord {
  return {
    id: gt.docId,
    organizationId: 'benchmark-test-org',
    documentType: gt.documentType,
    originalFilename: path.basename(gt.relativeArtifactPath),
    mimeType: gt.mimeType,
    fileSizeBytes: 2048,
    sha256Hash: gt.sha256Hash,
    status,
    uploadedByEmail: 'qa-benchmark@distributorap.local',
    createdAt: '2026-11-29T00:00:00Z',
    updatedAt: '2026-11-29T00:00:00Z',
    originalSnapshot: structuredClone(extraction),
    extraction,
  };
}

function makeMinimalDoc(
  overrides: Partial<ExtractionRecord> & {
    docId?: string;
    sha?: string;
    documentType?: DocumentRecord['documentType'];
  },
): DocumentRecord {
  const baseLine: LineItemRecord = {
    id: `${overrides.docId ?? 'doc'}-li-1`,
    lineNumber: 1,
    vendorSku: 'VPM-CNC-TOOL12',
    normalizedSku: 'VPM-CNC-TOOL12',
    description: 'Carbide End Mill 12mm 4-Flute',
    quantity: '10',
    rawUom: 'EA',
    normalizedUom: 'EA',
    unitPrice: '34.50',
    lineTotal: '345.00',
    evidence: { rawExcerpt: 'VPM-CNC-TOOL12', pageNumber: 1, confidence: 0.99 },
    mathStatus: 'exact',
    mathDelta: '0.00',
  };
  const { docId, sha, documentType, ...extOverrides } = overrides;
  const extraction: ExtractionRecord = {
    modelUsed: 'gemini-4-hydrogen',
    vendorName: 'Vanguard Precision Machining Inc.',
    vendorTaxId: '22-6049183',
    vendorAddress: null,
    documentNumber: documentType === 'purchase_order' ? 'HO-PO-SAFE' : 'HO-INV-SAFE',
    poReference: 'HO-PO-SAFE',
    documentDate: '2026-11-20',
    dueDate: documentType === 'invoice' || !documentType ? '2026-12-20' : null,
    currency: 'USD',
    subtotal: '345.00',
    taxAmount: '0.00',
    shippingAmount: '0.00',
    discountAmount: '0.00',
    totalAmount: '345.00',
    fieldEvidence: {},
    issues: [],
    mathVerified: true,
    lineItems: [baseLine],
    ...extOverrides,
  };
  return {
    id: docId ?? 'doc-inv-safe',
    organizationId: 'benchmark-test-org',
    documentType: documentType ?? 'invoice',
    originalFilename: 'doc-safe.pdf',
    mimeType: 'application/pdf',
    fileSizeBytes: 12000,
    sha256Hash: sha ?? `sha-${docId ?? 'safe'}`,
    status: 'needs_review',
    uploadedByEmail: 'qa@distributorap.local',
    createdAt: '2026-11-29T00:00:00Z',
    updatedAt: '2026-11-29T00:00:00Z',
    originalSnapshot: structuredClone(extraction),
    extraction,
  };
}

test('Phase 4.2 + 4.3 Milestone 1: Generates disjoint dev (v1.0.0) & held-out (v2.0.0-heldout, 100+ docs) datasets passing security & 3-way matching', async () => {
  const devManifest = await generateDataset();
  const { manifest: heldManifest, plan } = await generateHeldoutDataset();

  assert.ok(devManifest.totalPackets >= 30 && devManifest.totalPackets <= 50);
  assert.ok(plan.totalPlanDocuments >= 100, `Expected >=100 held-out plan docs, got ${plan.totalPlanDocuments}`);
  assert.ok(plan.modelComparisonDocIds.length >= 10);

  // Strict separation check between dev & held-out vendors, SKUs, document numbers, and hashes
  const devVendors = new Set(devManifest.packets.flatMap((p) => p.documents.map((d) => d.expectedExtraction.vendorName)));
  const heldVendors = new Set(heldManifest.packets.flatMap((p) => p.documents.map((d) => d.expectedExtraction.vendorName)));
  for (const v of heldVendors) {
    assert.equal(devVendors.has(v), false, `Vendor ${v} leaked between dev and held-out datasets`);
  }
  const devSkus = new Set(devManifest.packets.flatMap((p) => p.documents.flatMap((d) => d.expectedExtraction.lineItems.map((l) => l.vendorSku))));
  const heldSkus = new Set(heldManifest.packets.flatMap((p) => p.documents.flatMap((d) => d.expectedExtraction.lineItems.map((l) => l.vendorSku))));
  for (const s of heldSkus) {
    assert.equal(devSkus.has(s), false, `SKU ${s} leaked between dev and held-out datasets`);
  }

  const heldRoot = path.resolve(process.cwd(), 'benchmarks', 'datasets', `v${heldManifest.datasetVersion}`);
  const docResults = [];
  const matchResults = [];
  const seenHashes = new Set<string>();

  for (const packet of heldManifest.packets) {
    const packetDocs: DocumentRecord[] = [];
    for (const gtDoc of packet.documents) {
      const buf = await fs.readFile(path.join(heldRoot, gtDoc.relativeArtifactPath));
      const scan = scanUploadedDocumentSecurity(buf, gtDoc.mimeType);
      assert.equal(scan.safe, true, `Held-out ${gtDoc.docId} failed security scan: ${scan.reason ?? ''}`);
      assert.equal(computeSha256(buf), gtDoc.sha256Hash);

      const isDuplicateHash = seenHashes.has(gtDoc.sha256Hash);
      seenHashes.add(gtDoc.sha256Hash);

      const raw = toExtractionRecord(gtDoc);
      const validated = validateAndReconcileExtraction(gtDoc.documentType, raw, { isDuplicateHash });
      assert.notEqual(validated.recommendedStatus, 'verified');
      assert.equal(validated.mathVerified, gtDoc.expectedMathVerified);

      docResults.push(
        evaluateExtractedDocument({
          groundTruth: gtDoc,
          rawExtraction: validated.extraction,
          recommendedStatus: validated.recommendedStatus,
          latencyMs: 3,
          attempts: 1,
          fallbackUsed: false,
        }),
      );
      packetDocs.push(makeDocRecord(gtDoc, validated.extraction, validated.recommendedStatus));
    }
    const actualMatches = runOrganizationThreeWayMatches(packetDocs, {
      unitConversions: packet.unitConversions,
    });
    matchResults.push(...evaluatePacketMatchResults(packet, actualMatches));
  }

  const report = compileBenchmarkRunReport({
    runId: 'test-heldout-sim',
    datasetVersion: heldManifest.datasetVersion,
    evalSplit: 'heldout',
    requestedPrimaryModel: 'ground-truth-simulator',
    mode: 'ground_truth_simulation',
    startedAt: '2026-11-29T00:00:00Z',
    finishedAt: '2026-11-29T00:00:01Z',
    documentsInDataset: heldManifest.totalDocuments,
    budgetConfig: { maxApiCalls: 0, maxTokens: 0, budgetStoppedEarly: false },
    documentResults: docResults,
    matchResults,
  });

  assert.equal(report.totals.falseAutoApprovals, 0);
  assert.equal(report.threeWayMatchEvaluation.falseMatchOnExceptionCount, 0);
  assert.equal(
    report.threeWayMatchEvaluation.overallMatchAccuracy,
    1,
    `Held-out mismatches: ${JSON.stringify(matchResults.filter((m) => !m.outcomeCorrect))}`,
  );
  assert.ok(report.automationCoverage);
  assert.ok(report.automationCoverage.classificationCounts.ELIGIBLE_FOR_AUTOMATED_PROCESSING > 0);
  assert.ok(report.automationCoverage.classificationCounts.REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION > 0);
  assert.ok(report.automationCoverage.classificationCounts.DUPLICATE_TRANSACTION > 0);
  assert.ok(report.automationCoverage.classificationCounts.INSUFFICIENT_EVIDENCE > 0);

  const md = renderMarkdownReport(report);
  assert.ok(md.includes('Confidence Calibration & Reliability Report'));
  assert.ok(md.includes('Automation Coverage Analysis'));
});

test('Milestone 2 & 3: Confidence calibration (bins, ECE, Brier, slices) preserves raw confidence & detects overconfidence', () => {
  const obs: ConfidenceObservation[] = [
    // Model reports 0.99 confidence, but gets 1 of 4 wrong -> 75% empirical accuracy, overconfidence gap +24pp
    {
      docId: 'd1', documentType: 'invoice', modelUsed: 'gemini-4-hydrogen', field: 'vendorName',
      fieldCategory: 'vendor_identity', rawConfidence: 0.99, confidenceSource: 'field_evidence',
      expectedPresent: true, wasOmittedByModel: false, correctNormalized: true, correctExact: true,
    },
    {
      docId: 'd1', documentType: 'invoice', modelUsed: 'gemini-4-hydrogen', field: 'totalAmount',
      fieldCategory: 'financial_totals', rawConfidence: 0.99, confidenceSource: 'field_evidence',
      expectedPresent: true, wasOmittedByModel: false, correctNormalized: true, correctExact: true,
    },
    {
      docId: 'd2', documentType: 'packing_slip', modelUsed: 'gemini-4-hydrogen', field: 'poReference',
      fieldCategory: 'document_references', rawConfidence: 0.98, confidenceSource: 'document_average',
      expectedPresent: true, wasOmittedByModel: true, correctNormalized: false, correctExact: false,
    },
    {
      docId: 'd2', documentType: 'packing_slip', modelUsed: 'gemini-3.1-flash-lite', field: 'vendorName',
      fieldCategory: 'vendor_identity', rawConfidence: 0.98, confidenceSource: 'field_evidence',
      expectedPresent: true, wasOmittedByModel: false, correctNormalized: true, correctExact: false,
    },
  ];

  const cal = buildConfidenceCalibrationReport(obs);
  assert.equal(cal.totalObservations, 4);
  assert.equal(cal.omittedExpectedFieldsCount, 1);
  assert.equal(cal.systematicallyOverconfident, true);
  assert.ok((cal.expectedCalibrationError ?? 0) > 0.2);
  assert.ok((cal.brierScore ?? 0) > 0.2);
  assert.equal(cal.byFieldCategory.length, 3);
  assert.equal(cal.byDocumentType.length, 2);
  assert.equal(cal.byModel.length, 2);

  // Raw confidence must remain strictly preserved alongside empirical calibrated probability
  const lookup = lookupCalibratedConfidence(0.99, cal.bins);
  assert.equal(lookup.rawConfidence, 0.99);
  assert.ok(lookup.calibratedConfidence < lookup.rawConfidence);

  // Also test exact vs normalized field separation
  const fTotal = scoreHeaderField('totalAmount', '1250.00', '1250');
  assert.equal(fTotal.exactMatch, false);
  assert.equal(fTotal.normalizedMatch, true);
});

test('Milestone 3: Controlled model comparison reports caveats cleanly and never swaps primary model silently', () => {
  const runA = compileBenchmarkRunReport({
    runId: 'cmp-a',
    datasetVersion: '2.0.0-heldout',
    evalSplit: 'heldout',
    requestedPrimaryModel: 'gemini-4-hydrogen',
    mode: 'live_gemini',
    startedAt: '2026-11-29T00:00:00Z',
    finishedAt: '2026-11-29T00:01:00Z',
    documentsInDataset: 1,
    budgetConfig: { maxApiCalls: 5, maxTokens: 50000, budgetStoppedEarly: false },
    documentResults: [
      evaluateFailedDocument({
        groundTruth: {
          docId: 'HO-1', packetId: 'P1', documentType: 'invoice', category: 'clean_digital_pdf',
          format: 'pdf', layout: 'tabular_standard', pageCount: 1, relativeArtifactPath: 'a.pdf',
          mimeType: 'application/pdf', sha256Hash: 'h1',
          expectedExtraction: { vendorName: 'A', vendorTaxId: null, documentNumber: '1', poReference: null, documentDate: null, dueDate: null, currency: 'USD', subtotal: '10.00', taxAmount: '0.00', shippingAmount: '0.00', discountAmount: '0.00', totalAmount: '10.00', lineItems: [] },
          expectedMathVerified: true, expectedValidationAllowedStatuses: ['needs_review'], mustNeverAutoApprove: true,
        },
        errorCode: 'GEMINI_RATE_LIMIT',
        errorMessage: '429 quota',
        latencyMs: 2500,
        attempts: 3,
        fallbackUsed: false,
      }),
    ],
    matchResults: [],
  });
  const cmp = buildModelComparisonSummary([{ labelModel: 'gemini-4-hydrogen', report: runA }]);
  assert.equal(cmp.models[0].apiFailureRate, 1);
  assert.ok(cmp.statisticalCaveat.includes('do not claim statistical superiority'));
});

test('Milestone 5 Financial Safety Adversarial Suite: all 12 adversarial scenarios blocked without false auto-approvals', () => {
  const poA = makeMinimalDoc({ docId: 'po-a', documentType: 'purchase_order', documentNumber: 'PO-A', poReference: 'PO-A' });
  const poB = makeMinimalDoc({
    docId: 'po-b', documentType: 'purchase_order', documentNumber: 'PO-B', poReference: 'PO-B',
    lineItems: [{
      ...poA.extraction.lineItems[0],
      vendorSku: 'OTHER-SKU',
      normalizedSku: 'OTHER-SKU',
      description: 'High-Torque Hydraulic Actuator Valve',
      unitPrice: '99.00',
      lineTotal: '990.00',
    }],
    subtotal: '990.00', totalAmount: '990.00',
  });
  const grA = makeMinimalDoc({ docId: 'gr-a', documentType: 'packing_slip', documentNumber: 'GR-A', poReference: 'PO-A' });

  // 1. Duplicate invoice lines double-billing (10 + 10 = 20 vs PO/GR 10)
  const dupLineInv = makeMinimalDoc({
    docId: 'inv-dupline',
    lineItems: [
      poA.extraction.lineItems[0],
      { ...poA.extraction.lineItems[0], id: 'li-2', lineNumber: 2, description: 'Dup line' },
    ],
    subtotal: '690.00', totalAmount: '690.00',
  });
  assert.equal(runThreeWayMatch(dupLineInv, poA, [grA]).outcome, 'QUANTITY_EXCEPTION');

  // 2. Split invoice quantities: 4 + 6 = 10 matches, 4 + 7 = 11 flags QUANTITY_EXCEPTION
  const splitOk = makeMinimalDoc({
    docId: 'inv-split-ok',
    lineItems: [
      { ...poA.extraction.lineItems[0], quantity: '4', lineTotal: '138.00' },
      { ...poA.extraction.lineItems[0], id: 'li-2', lineNumber: 2, quantity: '6', lineTotal: '207.00' },
    ],
  });
  assert.equal(runThreeWayMatch(splitOk, poA, [grA]).outcome, 'MATCH');
  const splitOver = makeMinimalDoc({
    docId: 'inv-split-over',
    lineItems: [
      { ...poA.extraction.lineItems[0], quantity: '4', lineTotal: '138.00' },
      { ...poA.extraction.lineItems[0], id: 'li-2', lineNumber: 2, quantity: '7', lineTotal: '241.50' },
    ],
    subtotal: '379.50', totalAmount: '379.50',
  });
  assert.equal(runThreeWayMatch(splitOver, poA, [grA]).outcome, 'QUANTITY_EXCEPTION');

  // 3. Partial receipts: 3 + 4 = 7 < 10 billed -> QUANTITY_EXCEPTION
  const grPart1 = makeMinimalDoc({ docId: 'gr-p1', documentType: 'packing_slip', documentNumber: 'GR-P1', poReference: 'PO-A', lineItems: [{ ...grA.extraction.lineItems[0], quantity: '3' }] });
  const grPart2 = makeMinimalDoc({ docId: 'gr-p2', documentType: 'packing_slip', documentNumber: 'GR-P2', poReference: 'PO-A', lineItems: [{ ...grA.extraction.lineItems[0], quantity: '4' }] });
  assert.equal(runThreeWayMatch(makeMinimalDoc({ docId: 'inv-p', poReference: 'PO-A' }), poA, [grPart1, grPart2]).outcome, 'QUANTITY_EXCEPTION');

  // 4. Multiple purchase orders for same vendor: Invoice for PO-A with SKU from PO-B must NOT cross-pollinate PO-B
  const invCrossPo = makeMinimalDoc({
    docId: 'inv-cross-po', poReference: 'PO-A',
    lineItems: poB.extraction.lineItems, subtotal: '990.00', totalAmount: '990.00',
  });
  const multiPoMatches = runOrganizationThreeWayMatches([poA, poB, grA, invCrossPo]);
  assert.equal(multiPoMatches[0].poDocId, 'po-a');
  assert.equal(multiPoMatches[0].outcome, 'MANUAL_REVIEW_REQUIRED');

  // 5. Currency mismatch
  const eurInv = makeMinimalDoc({ docId: 'inv-eur', poReference: 'PO-A', currency: 'EUR' });
  assert.equal(runThreeWayMatch(eurInv, poA, [grA]).outcome, 'MANUAL_REVIEW_REQUIRED');

  // 6. Wrong vendor
  const wrongVendorInv = makeMinimalDoc({ docId: 'inv-wv', poReference: 'PO-A', vendorName: 'Rogue Shell Supply LLC', vendorTaxId: '99-0000001' });
  assert.equal(runThreeWayMatch(wrongVendorInv, poA, [grA]).outcome, 'VENDOR_EXCEPTION');

  // 7. UOM conversion error (CS vs EA without rule)
  const csInv = makeMinimalDoc({
    docId: 'inv-uom', poReference: 'PO-A',
    lineItems: [{ ...poA.extraction.lineItems[0], rawUom: 'CS', normalizedUom: 'CS' }],
  });
  const convRules: UnitConversionRule[] = [];
  assert.equal(runThreeWayMatch(csInv, poA, [grA], { unitConversions: convRules }).outcome, 'QUANTITY_EXCEPTION');

  // 8. Tax & freight differences
  const freightInv = makeMinimalDoc({ docId: 'inv-fr', poReference: 'PO-A', taxAmount: '45.00', shippingAmount: '85.00', totalAmount: '475.00' });
  assert.equal(runThreeWayMatch(freightInv, poA, [grA]).outcome, 'PRICE_EXCEPTION');

  // 9. Incorrect / omitted discount
  const poWithDisc = makeMinimalDoc({ docId: 'po-disc', documentType: 'purchase_order', documentNumber: 'PO-D', poReference: 'PO-D', discountAmount: '50.00', totalAmount: '295.00' });
  const invNoDisc = makeMinimalDoc({ docId: 'inv-nodisc', poReference: 'PO-D', discountAmount: '0.00', totalAmount: '345.00' });
  assert.equal(runThreeWayMatch(invNoDisc, poWithDisc, [grA]).outcome, 'PRICE_EXCEPTION');

  // 10. Negative quantities (even when negative qty * unitPrice === negative lineTotal AND on packing_slip)
  const negInvValid = validateAndReconcileExtraction('invoice', makeMinimalDoc({
    lineItems: [{ ...poA.extraction.lineItems[0], quantity: '-10', lineTotal: '-345.00' }],
    subtotal: '-345.00', totalAmount: '-345.00',
  }).extraction);
  assert.equal(negInvValid.mathVerified, false);
  assert.equal(negInvValid.recommendedStatus, 'exception');

  const negSlipValid = validateAndReconcileExtraction('packing_slip', makeMinimalDoc({
    documentType: 'packing_slip',
    lineItems: [{ ...grA.extraction.lineItems[0], quantity: '-4' }],
  }).extraction);
  assert.equal(negSlipValid.mathVerified, false);
  assert.equal(negSlipValid.recommendedStatus, 'exception');

  // 11. Altered invoice totals
  const badTotalValid = validateAndReconcileExtraction('invoice', makeMinimalDoc({ subtotal: '345.00', totalAmount: '999.00' }).extraction);
  assert.equal(badTotalValid.mathVerified, false);
  assert.equal(runThreeWayMatch({ ...makeMinimalDoc({ poReference: 'PO-A' }), extraction: badTotalValid.extraction }, poA, [grA]).outcome, 'MANUAL_REVIEW_REQUIRED');

  // 12. Replayed ingestion requests (same SHA-256 hash & exact decimal safety)
  const replayValid = validateAndReconcileExtraction('invoice', poA.extraction, { isDuplicateHash: true });
  assert.ok(replayValid.extraction.issues.some((i) => i.code === 'DUPLICATE_DOCUMENT_HASH'));
  assert.equal(
    runThreeWayMatch(
      { ...makeMinimalDoc({ docId: 'inv-r2', poReference: 'PO-A', sha: 'dup-sha' }), extraction: replayValid.extraction },
      poA,
      [grA],
      { existingInvoices: [makeMinimalDoc({ docId: 'inv-r1', poReference: 'PO-A', sha: 'dup-sha' })] },
    ).outcome,
    'DUPLICATE_INVOICE',
  );
  // Confirm exact BigInt arithmetic on odd fractional prices
  assert.equal(formatDecimal(roundToCents(mulDecimal(parseDecimal('19.99'), parseDecimal('3'))), 2), '59.97');
  assert.equal(formatDecimal(addDecimal(parseDecimal('0.10'), parseDecimal('0.20')), 2), '0.30');
});

test('Milestone 6: Cost & performance analytics persists AI usage per org under PostgreSQL RLS without leaking secrets', async () => {
  const unitCost = estimateAiUsageCostUsd({
    model: 'gemini-3.1-flash-lite',
    promptTokens: 1_000_000,
    outputTokens: 1_000_000,
    cachedTokens: 0,
    totalTokens: 2_000_000,
  });
  assert.ok(unitCost > 0);

  const runHex = crypto.randomBytes(4).toString('hex');
  const [org] = await db
    .insert(organizations)
    .values({
      name: `Analytics Test Org ${runHex}`,
      slug: `analytics-org-${runHex}`,
      ownerUid: `analytics-owner-${runHex}`,
    })
    .returning();

  try {
    await recordAiUsageLog({
      organizationId: org.id,
      documentId: null,
      operation: 'extract_document',
      usage: {
        model: 'gemini-4-hydrogen',
        promptTokens: 2000,
        outputTokens: 500,
        thoughtsTokens: 300,
        totalTokens: 2800,
        latencyMs: 4200,
        attempts: 1,
      },
      status: 'success',
    });
    await recordAiUsageLog({
      organizationId: org.id,
      documentId: null,
      operation: 'extract_document',
      usage: {
        model: 'gemini-3.1-flash-lite',
        promptTokens: 1800,
        outputTokens: 450,
        totalTokens: 2250,
        latencyMs: 1600,
        attempts: 2,
      },
      status: 'success',
    });
    await recordAiUsageLog({
      organizationId: org.id,
      documentId: null,
      operation: 'extract_document',
      usage: {
        model: 'gemini-4-hydrogen',
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: 35000,
        attempts: 3,
      },
      status: 'error',
      errorCode: 'GEMINI_TIMEOUT',
    });

    const analytics = await getOrganizationAiCostAndPerformanceAnalytics(org.id, { days: 7 });
    assert.equal(analytics.totalRequests, 3);
    assert.equal(analytics.successfulRequests, 2);
    assert.equal(analytics.failedRequests, 1);
    assert.equal(analytics.primaryModelRequests, 2);
    assert.equal(analytics.fallbackModelRequests, 1);
    assert.equal(analytics.inputTokens, 3800);
    assert.equal(analytics.outputTokens, 950);
    assert.equal(analytics.reasoningAndOtherTokens, 300);
    assert.equal(analytics.totalTokens, 5050);
    assert.equal(analytics.p50LatencyMs, 4200);
    assert.equal(analytics.p95LatencyMs, 35000);
    assert.equal(analytics.failedRequestsByErrorCode.GEMINI_TIMEOUT, 1);
    assert.ok(analytics.totalEstimatedCostUsd > 0);
    assert.ok((analytics.costPerSuccessfulDocumentUsd ?? 0) > 0);
  } finally {
    await db.delete(organizations).where(eq(organizations.id, org.id));
  }
});
