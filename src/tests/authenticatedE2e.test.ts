import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { eq, inArray } from 'drizzle-orm';
import { createApp } from '../server/createApp.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { computeSha256, LocalDevStorageBackend } from '../server/storageService.ts';
import { HardenedExtractionOutcome } from '../server/geminiService.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import {
  aiUsageLogs,
  approvals,
  auditLogs,
  documents,
  exceptions,
  exportBatches,
  exportItems,
  extractionLineItems,
  extractionResults,
  extractions,
  goodsReceipts,
  invoiceLines,
  invoices,
  matchResults,
  organizationMembers,
  organizations,
  orgGovernanceSettings,
  processingJobs,
  products,
  purchaseOrderLines,
  purchaseOrders,
  receiptLines,
  unitConversions,
  users,
  vendors,
  vendorVerifications,
} from '../db/schema.ts';
import {
  ApExceptionRecord,
  AuditLogRecord,
  DocumentRecord,
  DocumentType,
  ExportBatchRecord,
  ThreeWayMatchResult,
} from '../types/ap.ts';

const runId = crypto.randomBytes(4).toString('hex');

function makePdf(tag: string): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page >>\n(${tag}-${runId})\nendobj\n%%EOF\n`,
    'latin1',
  );
}

const PO_PDF = makePdf('PO-2026-500');
const GR_PDF = makePdf('GR-2026-500');
const INV_PDF = makePdf('INV-2026-500');
const HIGH_VAL_INV_PDF = makePdf('INV-2026-990-HIGHVAL');
const RETRY_INV_PDF = makePdf('INV-2026-RETRY');

const STAGING_USERS = {
  reviewer: {
    uid: `e2e-rev-${runId}`,
    email: `reviewer.${runId}@staging-ap.local`,
    token: `e2e-tok-rev-${runId}`,
  },
  controller: {
    uid: `e2e-ctrl-${runId}`,
    email: `controller.${runId}@staging-ap.local`,
    token: `e2e-tok-ctrl-${runId}`,
  },
};

const tokenVerifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  const user = Object.values(STAGING_USERS).find((u) => u.token === token);
  if (!user) {
    throw new AuthVerificationError('TOKEN_INVALID', 'Invalid test token');
  }
  return {
    uid: user.uid,
    email: user.email,
    name: user.email.split('@')[0],
  } as unknown as DecodedIdToken;
};

let failRetryDocOnce = true;

async function stagingExtractDocument(
  _buf: Buffer,
  _mime: string,
  filename: string,
  documentType: DocumentType,
  options?: { isDuplicateHash?: boolean },
): Promise<HardenedExtractionOutcome> {
  if (filename.includes('retry-test')) {
    if (failRetryDocOnce) {
      failRetryDocOnce = false;
      throw new Error('Transient 503 extraction backend outage');
    }
    const base = validateAndReconcileExtraction(
      documentType,
      {
        modelUsed: 'gemini-4-hydrogen',
        vendorName: 'Summit Industrial Supply',
        vendorTaxId: '88-1234567',
        vendorAddress: '400 Dock St, Seattle WA',
        documentNumber: `INV-RETRY-${runId}`,
        poReference: `PO-500-${runId}`,
        documentDate: '2026-11-22',
        dueDate: '2026-12-22',
        currency: 'USD',
        subtotal: '200.00',
        taxAmount: '0.00',
        shippingAmount: '0.00',
        discountAmount: '0.00',
        totalAmount: '200.00',
        fieldEvidence: {
          vendorName: { rawExcerpt: 'Summit Industrial Supply', pageNumber: 1, confidence: 0.98 },
          documentNumber: { rawExcerpt: `INV-RETRY-${runId}`, pageNumber: 1, confidence: 0.98 },
          totalAmount: { rawExcerpt: '$200.00', pageNumber: 1, confidence: 0.98 },
        },
        issues: [],
        mathVerified: true,
        lineItems: [
          {
            id: 'li-r1',
            lineNumber: 1,
            vendorSku: 'PUMP-200',
            normalizedSku: 'PUMP200',
            description: 'Centrifugal Seal Kit',
            quantity: '2',
            rawUom: 'EA',
            normalizedUom: 'EA',
            unitPrice: '100.00',
            lineTotal: '200.00',
            evidence: { rawExcerpt: 'PUMP-200 2 EA 100.00 200.00', pageNumber: 1, confidence: 0.98 },
            mathStatus: 'exact',
            mathDelta: '0.00',
          },
        ],
      },
      options,
    );
    return {
      ...base,
      usage: { model: 'gemini-4-hydrogen', promptTokens: 200, outputTokens: 120, totalTokens: 320, latencyMs: 30, attempts: 1 },
    };
  }

  if (filename.includes('high-value')) {
    const base = validateAndReconcileExtraction(
      documentType,
      {
        modelUsed: 'gemini-4-hydrogen',
        vendorName: 'Apex Hydraulic Distributors',
        vendorTaxId: '94-9988776',
        vendorAddress: '880 Industrial Blvd, Portland OR',
        documentNumber: `INV-HV-${runId}`,
        poReference: `PO-500-${runId}`,
        documentDate: '2026-11-21',
        dueDate: '2026-12-21',
        currency: 'USD',
        subtotal: '15000.00',
        taxAmount: '0.00',
        shippingAmount: '0.00',
        discountAmount: '0.00',
        totalAmount: '15000.00',
        fieldEvidence: {
          vendorName: { rawExcerpt: 'Apex Hydraulic Distributors', pageNumber: 1, confidence: 0.99 },
          documentNumber: { rawExcerpt: `INV-HV-${runId}`, pageNumber: 1, confidence: 0.99 },
          totalAmount: { rawExcerpt: '$15,000.00', pageNumber: 1, confidence: 0.99 },
        },
        issues: [],
        mathVerified: true,
        lineItems: [
          {
            id: 'li-hv-1',
            lineNumber: 1,
            vendorSku: 'HYD-VALVE-90',
            normalizedSku: 'HYDVALVE90',
            description: 'High-Pressure Hydraulic Manifold',
            quantity: '15',
            rawUom: 'EA',
            normalizedUom: 'EA',
            unitPrice: '1000.00',
            lineTotal: '15000.00',
            evidence: { rawExcerpt: 'HYD-VALVE-90 15 EA 1000.00 15000.00', pageNumber: 1, confidence: 0.99 },
            mathStatus: 'exact',
            mathDelta: '0.00',
          },
        ],
      },
      options,
    );
    return {
      ...base,
      usage: { model: 'gemini-4-hydrogen', promptTokens: 450, outputTokens: 210, totalTokens: 660, latencyMs: 55, attempts: 1 },
    };
  }

  if (documentType === 'purchase_order') {
    const base = validateAndReconcileExtraction(
      'purchase_order',
      {
        modelUsed: 'gemini-4-hydrogen',
        vendorName: 'Apex Hydraulic Distributors',
        vendorTaxId: '94-9988776',
        vendorAddress: '880 Industrial Blvd, Portland OR',
        documentNumber: `PO-500-${runId}`,
        poReference: `PO-500-${runId}`,
        documentDate: '2026-11-10',
        dueDate: '2026-11-25',
        currency: 'USD',
        subtotal: '1000.00',
        taxAmount: '80.00',
        shippingAmount: '0.00',
        discountAmount: '0.00',
        totalAmount: '1080.00',
        fieldEvidence: {
          vendorName: { rawExcerpt: 'Apex Hydraulic Distributors', pageNumber: 1, confidence: 0.99 },
          documentNumber: { rawExcerpt: `PO-500-${runId}`, pageNumber: 1, confidence: 0.99 },
          totalAmount: { rawExcerpt: '$1,080.00', pageNumber: 1, confidence: 0.99 },
        },
        issues: [],
        mathVerified: true,
        lineItems: [
          {
            id: 'li-po-1',
            lineNumber: 1,
            vendorSku: 'HYD-HOSE-50',
            normalizedSku: 'HYDHOSE50',
            description: 'Braided Hydraulic Hose 50ft',
            quantity: '10',
            rawUom: 'EA',
            normalizedUom: 'EA',
            unitPrice: '100.00',
            lineTotal: '1000.00',
            evidence: { rawExcerpt: 'HYD-HOSE-50 10 EA 100.00 1000.00', pageNumber: 1, confidence: 0.99 },
            mathStatus: 'exact',
            mathDelta: '0.00',
          },
        ],
      },
      options,
    );
    return {
      ...base,
      usage: { model: 'gemini-4-hydrogen', promptTokens: 310, outputTokens: 190, totalTokens: 500, latencyMs: 40, attempts: 1 },
    };
  }

  if (documentType === 'packing_slip') {
    const base = validateAndReconcileExtraction(
      'packing_slip',
      {
        modelUsed: 'gemini-4-hydrogen',
        vendorName: 'Apex Hydraulic Distributors',
        vendorTaxId: '94-9988776',
        vendorAddress: '880 Industrial Blvd, Portland OR',
        documentNumber: `GR-500-${runId}`,
        poReference: `PO-500-${runId}`,
        documentDate: '2026-11-15',
        dueDate: null,
        currency: 'USD',
        subtotal: null,
        taxAmount: null,
        shippingAmount: null,
        discountAmount: null,
        totalAmount: null,
        fieldEvidence: {
          vendorName: { rawExcerpt: 'Apex Hydraulic Distributors', pageNumber: 1, confidence: 0.99 },
          poReference: { rawExcerpt: `PO-500-${runId}`, pageNumber: 1, confidence: 0.99 },
        },
        issues: [],
        mathVerified: true,
        lineItems: [
          {
            id: 'li-gr-1',
            lineNumber: 1,
            vendorSku: 'HYD-HOSE-50',
            normalizedSku: 'HYDHOSE50',
            description: 'Braided Hydraulic Hose 50ft',
            quantity: '10',
            rawUom: 'EA',
            normalizedUom: 'EA',
            unitPrice: '0.00',
            lineTotal: '0.00',
            evidence: { rawExcerpt: 'HYD-HOSE-50 10 EA RECEIVED', pageNumber: 1, confidence: 0.99 },
            mathStatus: 'exact',
            mathDelta: '0.00',
          },
        ],
      },
      options,
    );
    return {
      ...base,
      usage: { model: 'gemini-4-hydrogen', promptTokens: 280, outputTokens: 160, totalTokens: 440, latencyMs: 35, attempts: 1 },
    };
  }

  // Invoice with intentional unit price variance ($112.00 vs PO $100.00) to trigger PRICE_EXCEPTION
  const base = validateAndReconcileExtraction(
    'invoice',
    {
      modelUsed: 'gemini-4-hydrogen',
      vendorName: 'Apex Hydraulic Distributors',
      vendorTaxId: '94-9988776',
      vendorAddress: '880 Industrial Blvd, Portland OR',
      documentNumber: `INV-500-${runId}`,
      poReference: `PO-500-${runId}`,
      documentDate: '2026-11-18',
      dueDate: '2026-12-18',
      currency: 'USD',
      subtotal: '1120.00',
      taxAmount: '80.00',
      shippingAmount: '0.00',
      discountAmount: '0.00',
      totalAmount: '1200.00',
      fieldEvidence: {
        vendorName: { rawExcerpt: 'Apex Hydraulic Distributors', pageNumber: 1, confidence: 0.98 },
        documentNumber: { rawExcerpt: `INV-500-${runId}`, pageNumber: 1, confidence: 0.99 },
        poReference: { rawExcerpt: `PO-500-${runId}`, pageNumber: 1, confidence: 0.99 },
        totalAmount: { rawExcerpt: '$1,200.00', pageNumber: 1, confidence: 0.99 },
      },
      issues: [],
      mathVerified: true,
      lineItems: [
        {
          id: 'li-inv-1',
          lineNumber: 1,
          vendorSku: 'HYD-HOSE-50',
          normalizedSku: 'HYDHOSE50',
          description: 'Braided Hydraulic Hose 50ft',
          quantity: '10',
          rawUom: 'EA',
          normalizedUom: 'EA',
          unitPrice: '112.00',
          lineTotal: '1120.00',
          evidence: { rawExcerpt: 'HYD-HOSE-50 10 EA 112.00 1120.00', pageNumber: 1, confidence: 0.98 },
          mathStatus: 'exact',
          mathDelta: '0.00',
        },
      ],
    },
    options,
  );
  return {
    ...base,
    usage: { model: 'gemini-4-hydrogen', promptTokens: 410, outputTokens: 230, totalTokens: 640, latencyMs: 50, attempts: 1 },
  };
}

let server: http.Server;
let baseUrl = '';
let tempStorageDir = '';
let stagingOrgId = 0;

async function uploadDoc(
  token: string,
  buffer: Buffer,
  filename: string,
  documentType: DocumentType,
  extraHeaders?: Record<string, string>,
) {
  const form = new FormData();
  form.append('documentType', documentType);
  form.append('file', new Blob([new Uint8Array(buffer)], { type: 'application/pdf' }), filename);
  return fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(extraHeaders ?? {}) },
    body: form,
  });
}

before(async () => {
  tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-e2e-'));
  const app = createApp({
    tokenVerifier,
    storageBackend: new LocalDevStorageBackend(tempStorageDir),
    extractDocumentFn: stagingExtractDocument,
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;

  for (const u of Object.values(STAGING_USERS)) {
    await db
      .insert(users)
      .values({ uid: u.uid, email: u.email, displayName: u.email })
      .onConflictDoNothing();
  }

  const [org] = await db
    .insert(organizations)
    .values({
      name: `Staging Pilot Distributor ${runId}`,
      slug: `staging-pilot-${runId}`,
      ownerUid: STAGING_USERS.controller.uid,
    })
    .returning();
  stagingOrgId = org.id;

  await db.insert(organizationMembers).values([
    { organizationId: stagingOrgId, userUid: STAGING_USERS.reviewer.uid, role: 'ap_reviewer' },
    { organizationId: stagingOrgId, userUid: STAGING_USERS.controller.uid, role: 'controller' },
  ]);
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (stagingOrgId) {
    await withOrgRlsContext(stagingOrgId, async (tx) => {
      await tx.delete(exportItems).where(eq(exportItems.organizationId, stagingOrgId));
      await tx.delete(exportBatches).where(eq(exportBatches.organizationId, stagingOrgId));
      await tx.delete(aiUsageLogs).where(eq(aiUsageLogs.organizationId, stagingOrgId));
      await tx.delete(processingJobs).where(eq(processingJobs.organizationId, stagingOrgId));
      await tx.delete(approvals).where(eq(approvals.organizationId, stagingOrgId));
      await tx.delete(exceptions).where(eq(exceptions.organizationId, stagingOrgId));
      await tx.delete(matchResults).where(eq(matchResults.organizationId, stagingOrgId));
      await tx.delete(vendorVerifications).where(eq(vendorVerifications.organizationId, stagingOrgId));
      await tx.delete(invoiceLines).where(eq(invoiceLines.organizationId, stagingOrgId));
      await tx.delete(invoices).where(eq(invoices.organizationId, stagingOrgId));
      await tx.delete(receiptLines).where(eq(receiptLines.organizationId, stagingOrgId));
      await tx.delete(goodsReceipts).where(eq(goodsReceipts.organizationId, stagingOrgId));
      await tx.delete(purchaseOrderLines).where(eq(purchaseOrderLines.organizationId, stagingOrgId));
      await tx.delete(purchaseOrders).where(eq(purchaseOrders.organizationId, stagingOrgId));
      await tx.delete(extractionLineItems).where(eq(extractionLineItems.organizationId, stagingOrgId));
      await tx.delete(extractions).where(eq(extractions.organizationId, stagingOrgId));
      await tx.delete(extractionResults).where(eq(extractionResults.organizationId, stagingOrgId));
      await tx.delete(products).where(eq(products.organizationId, stagingOrgId));
      await tx.delete(vendors).where(eq(vendors.organizationId, stagingOrgId));
      await tx.delete(unitConversions).where(eq(unitConversions.organizationId, stagingOrgId));
      await tx.delete(auditLogs).where(eq(auditLogs.organizationId, stagingOrgId));
      await tx.delete(documents).where(eq(documents.organizationId, stagingOrgId));
      await tx.delete(orgGovernanceSettings).where(eq(orgGovernanceSettings.organizationId, stagingOrgId));
    }).catch(() => {});
    await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, stagingOrgId)).catch(() => {});
    await db.delete(organizations).where(eq(organizations.id, stagingOrgId)).catch(() => {});
  }
  await db
    .delete(users)
    .where(inArray(users.uid, Object.values(STAGING_USERS).map((u) => u.uid)))
    .catch(() => {});
  if (tempStorageDir) await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => {});
  await pool.end();
});

test('Full 16-Step Authenticated End-to-End AP Lifecycle, Dual Approval, Idempotent Export & Safe Retry', async () => {
  const revHeaders = { Authorization: `Bearer ${STAGING_USERS.reviewer.token}` };
  const ctrlHeaders = { Authorization: `Bearer ${STAGING_USERS.controller.token}` };

  // 1. Health & Readiness checks
  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const readyRes = await fetch(`${baseUrl}/api/health/ready`);
  assert.equal(readyRes.status, 200);
  const readyData = (await readyRes.json()) as {
    status: string;
    checks: { database: { ok: boolean }; storage: { ok: boolean } };
  };
  assert.equal(readyData.status, 'ready');
  assert.equal(readyData.checks.database.ok, true);
  assert.equal(readyData.checks.storage.ok, true);

  // 2. Authenticated session initialization
  const sessionRes = await fetch(`${baseUrl}/api/session`, { headers: revHeaders });
  assert.equal(sessionRes.status, 200);
  const sessionData = (await sessionRes.json()) as {
    organizations: Array<{ id: string; role: string }>;
  };
  assert.ok(sessionData.organizations.some((o) => o.id === String(stagingOrgId)));

  // 3. Upload Purchase Order PDF & verify immutable storage retrieval + SHA-256 match
  const poRes = await uploadDoc(STAGING_USERS.reviewer.token, PO_PDF, 'po-500.pdf', 'purchase_order');
  assert.equal(poRes.status, 201);
  const poBody = (await poRes.json()) as { document: DocumentRecord };
  assert.equal(poBody.document.sha256Hash, computeSha256(PO_PDF));

  const poFileRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents/${poBody.document.id}/file`, {
    headers: revHeaders,
  });
  assert.equal(poFileRes.status, 200);
  const poBytes = Buffer.from(await poFileRes.arrayBuffer());
  assert.deepEqual(poBytes, PO_PDF);

  // 4. Upload Goods Receipt / Packing Slip PDF
  const grRes = await uploadDoc(STAGING_USERS.reviewer.token, GR_PDF, 'gr-500.pdf', 'packing_slip');
  assert.equal(grRes.status, 201);

  // 5. Upload Supplier Invoice PDF (intentional $112 vs $100 unit price variance)
  const invRes = await uploadDoc(STAGING_USERS.reviewer.token, INV_PDF, 'inv-500.pdf', 'invoice');
  assert.equal(invRes.status, 201);
  const invBody = (await invRes.json()) as { document: DocumentRecord };
  const invDocId = invBody.document.id;
  assert.equal(invBody.document.originalSnapshot?.lineItems[0]?.unitPrice, '112.00');

  // 6. Verify deterministic 3-way match produced PRICE_EXCEPTION in PostgreSQL
  const matchRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/matching`, { headers: revHeaders });
  assert.equal(matchRes.status, 200);
  const { matchResults: matches } = (await matchRes.json()) as { matchResults: ThreeWayMatchResult[] };
  const invMatch = matches.find((m) => m.invoiceDocId === invDocId);
  assert.ok(invMatch);
  assert.equal(invMatch.outcome, 'PRICE_EXCEPTION');

  // 7. Verify exception created & resolve via authenticated API
  const excRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/exceptions`, { headers: revHeaders });
  assert.equal(excRes.status, 200);
  const { exceptions: excList } = (await excRes.json()) as { exceptions: ApExceptionRecord[] };
  const priceExc = excList.find((e) => e.documentId === invDocId && e.category === 'PRICE_EXCEPTION');
  assert.ok(priceExc);

  const resolveRes = await fetch(
    `${baseUrl}/api/orgs/${stagingOrgId}/exceptions/${priceExc.id}/resolve`,
    {
      method: 'POST',
      headers: { ...revHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reviewStatus: 'resolved',
        resolutionNotes: 'Supplier issued corrected credit memo aligning unit price to $100.00.',
      }),
    },
  );
  assert.equal(resolveRes.status, 200);
  const resolvedBody = (await resolveRes.json()) as { exception: ApExceptionRecord };
  assert.equal(resolvedBody.exception.reviewStatus, 'resolved');

  // 8. Manual audited extraction correction: fix unit price to $100.00 -> confirm original AI snapshot untouched & 3-way match becomes MATCH
  const editedExtraction = structuredClone(invBody.document.extraction);
  editedExtraction.lineItems[0].unitPrice = '100.00';
  editedExtraction.lineItems[0].lineTotal = '1000.00';
  editedExtraction.subtotal = '1000.00';
  editedExtraction.totalAmount = '1080.00';

  const patchRes = await fetch(
    `${baseUrl}/api/orgs/${stagingOrgId}/documents/${invDocId}/extraction`,
    {
      method: 'PATCH',
      headers: { ...revHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        extraction: editedExtraction,
        reason: 'Corrected Line 1 unit price from $112.00 to $100.00 per supplier credit memo CM-500.',
      }),
    },
  );
  assert.equal(patchRes.status, 200);
  const patchedBody = (await patchRes.json()) as { document: DocumentRecord };
  assert.equal(patchedBody.document.extraction.totalAmount, '1080.0000');
  // Immutable original AI snapshot preserved!
  assert.equal(patchedBody.document.originalSnapshot?.totalAmount, '1200.00');
  assert.equal(patchedBody.document.originalSnapshot?.lineItems[0]?.unitPrice, '112.00');

  const rematchRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/matching`, { headers: revHeaders });
  const { matchResults: rematched } = (await rematchRes.json()) as { matchResults: ThreeWayMatchResult[] };
  const cleanMatch = rematched.find((m) => m.invoiceDocId === invDocId);
  assert.equal(cleanMatch?.outcome, 'MATCH');

  // 9. Human verification of standard invoice (< $10,000 threshold -> verified immediately)
  const verifyRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents/${invDocId}/review`, {
    method: 'POST',
    headers: { ...revHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      decision: 'verified',
      notes: 'Verified against PO-500 and GR-500 after credit memo adjustment.',
    }),
  });
  assert.equal(verifyRes.status, 200);
  const verifyData = (await verifyRes.json()) as {
    document: DocumentRecord;
    approvalStage: string;
    dualApprovalRequired: boolean;
  };
  assert.equal(verifyData.document.status, 'verified');
  assert.equal(verifyData.dualApprovalRequired, false);

  // 10. High-Value Dual-Approval Governance ($15,000 >= $10,000 threshold)
  const hvRes = await uploadDoc(
    STAGING_USERS.reviewer.token,
    HIGH_VAL_INV_PDF,
    'high-value-inv.pdf',
    'invoice',
  );
  assert.equal(hvRes.status, 201);
  const hvDocId = ((await hvRes.json()) as { document: DocumentRecord }).document.id;

  // Stage 1: Primary approval by reviewer -> pending_second_approval
  const hvStage1 = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents/${hvDocId}/review`, {
    method: 'POST',
    headers: { ...revHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'verified', notes: 'Primary AP review completed.' }),
  });
  assert.equal(hvStage1.status, 200);
  const hvStage1Body = (await hvStage1.json()) as {
    document: DocumentRecord;
    approvalStage: string;
    dualApprovalRequired: boolean;
  };
  assert.equal(hvStage1Body.document.status, 'pending_second_approval');
  assert.equal(hvStage1Body.approvalStage, 'primary_approved');
  assert.equal(hvStage1Body.dualApprovalRequired, true);

  // Export must reject pending_second_approval documents
  const prematureExport = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/exports/batches`, {
    method: 'POST',
    headers: {
      ...ctrlHeaders,
      'Content-Type': 'application/json',
      'Idempotency-Key': `premature-${runId}`,
    },
    body: JSON.stringify({ format: 'csv', documentIds: [Number(hvDocId)] }),
  });
  assert.equal(prematureExport.status, 400);
  assert.equal(((await prematureExport.json()) as { code: string }).code, 'UNVERIFIED_DOCUMENTS_IN_EXPORT');

  // Same user cannot co-sign own approval -> 403 DUAL_APPROVAL_DISTINCT_USER_REQUIRED
  const selfCoSign = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents/${hvDocId}/review`, {
    method: 'POST',
    headers: { ...revHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'verified', notes: 'Attempted self second approval.' }),
  });
  assert.equal(selfCoSign.status, 403);
  assert.equal(((await selfCoSign.json()) as { code: string }).code, 'DUAL_APPROVAL_DISTINCT_USER_REQUIRED');

  // Stage 2: Distinct controller co-signs -> verified!
  const hvStage2 = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents/${hvDocId}/review`, {
    method: 'POST',
    headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'verified', notes: 'Controller second approval granted.' }),
  });
  assert.equal(hvStage2.status, 200);
  const hvStage2Body = (await hvStage2.json()) as { document: DocumentRecord; approvalStage: string };
  assert.equal(hvStage2Body.document.status, 'verified');
  assert.equal(hvStage2Body.approvalStage, 'final_approved');

  // 11. Idempotent Export Batch Creation, Replay, Duplicate Prevention & Reconciliation
  const expKey = `pilot-export-${runId}`;
  const exp1 = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/exports/batches`, {
    method: 'POST',
    headers: {
      ...revHeaders,
      'Content-Type': 'application/json',
      'Idempotency-Key': expKey,
    },
    body: JSON.stringify({ format: 'csv', documentIds: [Number(invDocId), Number(hvDocId)] }),
  });
  assert.equal(exp1.status, 201);
  const exp1Body = (await exp1.json()) as { batch: ExportBatchRecord & { payloadText: string }; replayed: boolean };
  assert.equal(exp1Body.replayed, false);
  assert.equal(exp1Body.batch.documentCount, 2);
  assert.equal(exp1Body.batch.items.length, 2);
  assert.equal(Number(exp1Body.batch.totalAmount), 16080);

  // Replay with SAME Idempotency-Key returns 200 + exact same batch without duplicate creation
  const expReplay = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/exports/batches`, {
    method: 'POST',
    headers: {
      ...revHeaders,
      'Content-Type': 'application/json',
      'Idempotency-Key': expKey,
    },
    body: JSON.stringify({ format: 'csv', documentIds: [Number(invDocId), Number(hvDocId)] }),
  });
  assert.equal(expReplay.status, 200);
  const expReplayBody = (await expReplay.json()) as { batch: ExportBatchRecord; replayed: boolean };
  assert.equal(expReplayBody.replayed, true);
  assert.equal(expReplayBody.batch.id, exp1Body.batch.id);
  assert.equal(expReplayBody.batch.batchCode, exp1Body.batch.batchCode);

  // Attempting to re-export already-exported doc under a NEW key -> 409 DUPLICATE_EXPORT_PREVENTED
  const dupExp = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/exports/batches`, {
    method: 'POST',
    headers: {
      ...revHeaders,
      'Content-Type': 'application/json',
      'Idempotency-Key': `dup-key-${runId}`,
    },
    body: JSON.stringify({ format: 'json', documentIds: [Number(invDocId)] }),
  });
  assert.equal(dupExp.status, 409);
  assert.equal(((await dupExp.json()) as { code: string }).code, 'DUPLICATE_EXPORT_PREVENTED');

  // Reconcile export batch (controller role)
  const reconcileRes = await fetch(
    `${baseUrl}/api/orgs/${stagingOrgId}/exports/batches/${exp1Body.batch.id}/reconcile`,
    {
      method: 'POST',
      headers: { ...ctrlHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'reconciled', externalSystemRef: `NS-BILL-BATCH-${runId}` }),
    },
  );
  assert.equal(reconcileRes.status, 200);
  const reconciled = (await reconcileRes.json()) as { batch: ExportBatchRecord };
  assert.equal(reconciled.batch.status, 'reconciled');
  assert.equal(reconciled.batch.externalSystemRef, `NS-BILL-BATCH-${runId}`);

  // Honest QBO sandbox readiness check
  const qboRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/exports/qbo/status`, {
    headers: revHeaders,
  });
  assert.equal(qboRes.status, 200);
  const qboData = (await qboRes.json()) as { qbo: { configured: boolean; environment: string } };
  assert.equal(qboData.qbo.configured, false);
  assert.equal(qboData.qbo.environment, 'sandbox');

  // 12. Failed Processing Job + Safe Retry (without duplicate documents or invoices)
  const failRes = await uploadDoc(
    STAGING_USERS.reviewer.token,
    RETRY_INV_PDF,
    'retry-test-inv.pdf',
    'invoice',
  );
  assert.equal(failRes.status, 500);

  const docsAfterFail = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents`, {
    headers: revHeaders,
  });
  const { documents: listAfterFail } = (await docsAfterFail.json()) as { documents: DocumentRecord[] };
  const failedDoc = listAfterFail.find((d) => d.originalFilename === 'retry-test-inv.pdf');
  assert.ok(failedDoc);
  assert.equal(failedDoc.processingStatus, 'failed');

  const retryRes = await fetch(
    `${baseUrl}/api/orgs/${stagingOrgId}/documents/${failedDoc.id}/retry`,
    { method: 'POST', headers: revHeaders },
  );
  assert.equal(retryRes.status, 200);
  const retryBody = (await retryRes.json()) as { document: DocumentRecord; attemptCount: number };
  assert.equal(retryBody.attemptCount, 2);
  assert.equal(retryBody.document.processingStatus, 'completed');
  assert.equal(retryBody.document.extraction.documentNumber, `INV-RETRY-${runId}`);

  // Confirm ZERO duplicate document rows created for retry-test-inv.pdf
  const docsAfterRetry = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/documents`, {
    headers: revHeaders,
  });
  const { documents: finalDocs } = (await docsAfterRetry.json()) as { documents: DocumentRecord[] };
  assert.equal(finalDocs.filter((d) => d.originalFilename === 'retry-test-inv.pdf').length, 1);

  // 13. Complete immutable audit trail verification
  const auditRes = await fetch(`${baseUrl}/api/orgs/${stagingOrgId}/audit-logs`, { headers: revHeaders });
  assert.equal(auditRes.status, 200);
  const { auditLogs: logs } = (await auditRes.json()) as { auditLogs: AuditLogRecord[] };
  const actions = new Set(logs.map((l) => l.action));
  for (const expectedAction of [
    'DOCUMENT_INGESTED_AND_EXTRACTED',
    'EXCEPTION_RESOLVED',
    'FINANCIAL_FIELDS_EDITED',
    'HUMAN_REVIEW_VERIFIED',
    'DUAL_APPROVAL_PRIMARY_RECORDED',
    'DUAL_APPROVAL_FINAL_VERIFIED',
    'EXPORT_BATCH_CREATED',
    'EXPORT_BATCH_RECONCILED',
    'DOCUMENT_PROCESSING_FAILED',
    'DOCUMENT_PROCESSING_RETRY_STARTED',
  ]) {
    assert.ok(actions.has(expectedAction), `Expected audit action "${expectedAction}" to be recorded`);
  }
});
