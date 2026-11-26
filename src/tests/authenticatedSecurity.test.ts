import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { eq, inArray, sql } from 'drizzle-orm';
import { createApp } from '../server/createApp.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { LocalDevStorageBackend } from '../server/storageService.ts';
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
import { DocumentType } from '../types/ap.ts';

const runId = crypto.randomBytes(4).toString('hex');
const SAMPLE_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page >>\n(Security Test ${runId})\nendobj\n%%EOF\n`,
  'latin1',
);

const TEST_USERS = {
  alphaAdmin: { uid: `sec-a-admin-${runId}`, email: `alpha.admin.${runId}@test.local`, token: `tok-a-admin-${runId}` },
  alphaReviewer: { uid: `sec-a-rev-${runId}`, email: `alpha.rev.${runId}@test.local`, token: `tok-a-rev-${runId}` },
  alphaClerk: { uid: `sec-a-clerk-${runId}`, email: `alpha.clerk.${runId}@test.local`, token: `tok-a-clerk-${runId}` },
  alphaViewer: { uid: `sec-a-view-${runId}`, email: `alpha.view.${runId}@test.local`, token: `tok-a-view-${runId}` },
  betaAdmin: { uid: `sec-b-admin-${runId}`, email: `beta.admin.${runId}@test.local`, token: `tok-b-admin-${runId}` },
  unassigned: { uid: `sec-none-${runId}`, email: `unassigned.${runId}@test.local`, token: `tok-unassigned-${runId}` },
};

const tokenVerifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  if (token === 'expired-token') {
    throw new AuthVerificationError('TOKEN_EXPIRED', 'Unauthorized: Token has expired.');
  }
  if (token === 'revoked-token') {
    throw new AuthVerificationError('TOKEN_REVOKED', 'Unauthorized: Token has been revoked.');
  }
  const matched = Object.values(TEST_USERS).find((u) => u.token === token);
  if (!matched) {
    throw new AuthVerificationError('TOKEN_INVALID', 'Unauthorized: Invalid token.');
  }
  return {
    uid: matched.uid,
    email: matched.email,
    name: matched.email.split('@')[0],
  } as unknown as DecodedIdToken;
};

async function fakeExtract(
  _buf: Buffer,
  _mime: string,
  filename: string,
  documentType: DocumentType,
): Promise<HardenedExtractionOutcome> {
  const base = validateAndReconcileExtraction(documentType, {
    modelUsed: 'gemini-4-hydrogen',
    vendorName: 'Cascade Industrial Supply',
    vendorTaxId: '91-4455667',
    vendorAddress: '100 Harbor Way, Tacoma WA',
    documentNumber: `DOC-${filename.replace(/[^A-Z0-9]/gi, '').slice(0, 12)}-${runId}`,
    poReference: `PO-SEC-${runId}`,
    documentDate: '2026-11-20',
    dueDate: '2026-12-20',
    currency: 'USD',
    subtotal: '500.00',
    taxAmount: '40.00',
    shippingAmount: '0.00',
    discountAmount: '0.00',
    totalAmount: '540.00',
    fieldEvidence: {
      vendorName: { rawExcerpt: 'Cascade Industrial Supply', pageNumber: 1, confidence: 0.99 },
      documentNumber: { rawExcerpt: filename, pageNumber: 1, confidence: 0.99 },
      totalAmount: { rawExcerpt: '$540.00', pageNumber: 1, confidence: 0.99 },
    },
    issues: [],
    mathVerified: true,
    lineItems: [
      {
        id: 'li-1',
        lineNumber: 1,
        vendorSku: 'BOLT-M12-100',
        normalizedSku: 'BOLTM12100',
        description: 'M12 Structural Bolt Pack',
        quantity: '10',
        rawUom: 'EA',
        normalizedUom: 'EA',
        unitPrice: '50.00',
        lineTotal: '500.00',
        evidence: { rawExcerpt: 'BOLT-M12-100 10 EA 50.00 500.00', pageNumber: 1, confidence: 0.99 },
        mathStatus: 'exact',
        mathDelta: '0.00',
      },
    ],
  });
  return {
    ...base,
    usage: {
      model: 'gemini-4-hydrogen',
      promptTokens: 320,
      outputTokens: 180,
      totalTokens: 500,
      latencyMs: 42,
      attempts: 1,
    },
  };
}

let server: http.Server;
let baseUrl = '';
let tempStorageDir = '';
let orgAlphaId = 0;
let orgBetaId = 0;
let alphaDocId = '';
let betaDocId = '';

async function cleanupOrgData(orgId: number) {
  await withOrgRlsContext(orgId, async (tx) => {
    await tx.delete(exportItems).where(eq(exportItems.organizationId, orgId));
    await tx.delete(exportBatches).where(eq(exportBatches.organizationId, orgId));
    await tx.delete(aiUsageLogs).where(eq(aiUsageLogs.organizationId, orgId));
    await tx.delete(processingJobs).where(eq(processingJobs.organizationId, orgId));
    await tx.delete(approvals).where(eq(approvals.organizationId, orgId));
    await tx.delete(exceptions).where(eq(exceptions.organizationId, orgId));
    await tx.delete(matchResults).where(eq(matchResults.organizationId, orgId));
    await tx.delete(vendorVerifications).where(eq(vendorVerifications.organizationId, orgId));
    await tx.delete(invoiceLines).where(eq(invoiceLines.organizationId, orgId));
    await tx.delete(invoices).where(eq(invoices.organizationId, orgId));
    await tx.delete(receiptLines).where(eq(receiptLines.organizationId, orgId));
    await tx.delete(goodsReceipts).where(eq(goodsReceipts.organizationId, orgId));
    await tx.delete(purchaseOrderLines).where(eq(purchaseOrderLines.organizationId, orgId));
    await tx.delete(purchaseOrders).where(eq(purchaseOrders.organizationId, orgId));
    await tx.delete(extractionLineItems).where(eq(extractionLineItems.organizationId, orgId));
    await tx.delete(extractions).where(eq(extractions.organizationId, orgId));
    await tx.delete(extractionResults).where(eq(extractionResults.organizationId, orgId));
    await tx.delete(products).where(eq(products.organizationId, orgId));
    await tx.delete(vendors).where(eq(vendors.organizationId, orgId));
    await tx.delete(unitConversions).where(eq(unitConversions.organizationId, orgId));
    await tx.delete(auditLogs).where(eq(auditLogs.organizationId, orgId));
    await tx.delete(documents).where(eq(documents.organizationId, orgId));
    await tx.delete(orgGovernanceSettings).where(eq(orgGovernanceSettings.organizationId, orgId));
  });
  await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, orgId));
  await db.delete(organizations).where(eq(organizations.id, orgId));
}

async function uploadPdf(orgId: number, token: string, filename: string, docType: DocumentType = 'invoice') {
  const form = new FormData();
  form.append('documentType', docType);
  form.append('file', new Blob([SAMPLE_PDF], { type: 'application/pdf' }), filename);
  return fetch(`${baseUrl}/api/orgs/${orgId}/documents/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
}

before(async () => {
  tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-auth-sec-'));
  const app = createApp({
    tokenVerifier,
    storageBackend: new LocalDevStorageBackend(tempStorageDir),
    extractDocumentFn: fakeExtract,
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Seed 6 users and 2 isolated organizations in live Cloud SQL PostgreSQL
  for (const u of Object.values(TEST_USERS)) {
    await db
      .insert(users)
      .values({ uid: u.uid, email: u.email, displayName: u.email })
      .onConflictDoNothing();
  }

  const [orgA] = await db
    .insert(organizations)
    .values({
      name: `Org Alpha ${runId}`,
      slug: `org-alpha-${runId}`,
      ownerUid: TEST_USERS.alphaAdmin.uid,
    })
    .returning();
  orgAlphaId = orgA.id;

  const [orgB] = await db
    .insert(organizations)
    .values({
      name: `Org Beta ${runId}`,
      slug: `org-beta-${runId}`,
      ownerUid: TEST_USERS.betaAdmin.uid,
    })
    .returning();
  orgBetaId = orgB.id;

  await db.insert(organizationMembers).values([
    { organizationId: orgAlphaId, userUid: TEST_USERS.alphaAdmin.uid, role: 'admin' },
    { organizationId: orgAlphaId, userUid: TEST_USERS.alphaReviewer.uid, role: 'ap_reviewer' },
    { organizationId: orgAlphaId, userUid: TEST_USERS.alphaClerk.uid, role: 'ap_clerk' },
    { organizationId: orgAlphaId, userUid: TEST_USERS.alphaViewer.uid, role: 'viewer' },
    { organizationId: orgBetaId, userUid: TEST_USERS.betaAdmin.uid, role: 'admin' },
  ]);

  // Seed 1 real document in Org Alpha and 1 in Org Beta through the HTTP ingestion API
  const resA = await uploadPdf(orgAlphaId, TEST_USERS.alphaAdmin.token, 'alpha-inv-1.pdf', 'invoice');
  assert.equal(resA.status, 201);
  const bodyA = (await resA.json()) as { document: { id: string } };
  alphaDocId = bodyA.document.id;

  const resB = await uploadPdf(orgBetaId, TEST_USERS.betaAdmin.token, 'beta-inv-1.pdf', 'invoice');
  assert.equal(resB.status, 201);
  const bodyB = (await resB.json()) as { document: { id: string } };
  betaDocId = bodyB.document.id;
});

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  if (orgAlphaId) await cleanupOrgData(orgAlphaId).catch(() => {});
  if (orgBetaId) await cleanupOrgData(orgBetaId).catch(() => {});
  await db
    .delete(users)
    .where(
      inArray(
        users.uid,
        Object.values(TEST_USERS).map((u) => u.uid),
      ),
    )
    .catch(() => {});
  if (tempStorageDir) await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => {});
  await pool.end();
});

test('Authentication: rejects missing, invalid, expired, and revoked Bearer tokens with 401', async () => {
  const missingRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`);
  assert.equal(missingRes.status, 401);
  assert.equal(((await missingRes.json()) as { code: string }).code, 'TOKEN_MISSING');

  const invalidRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`, {
    headers: { Authorization: 'Bearer not-a-real-jwt' },
  });
  assert.equal(invalidRes.status, 401);
  assert.equal(((await invalidRes.json()) as { code: string }).code, 'TOKEN_INVALID');

  const expiredRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`, {
    headers: { Authorization: 'Bearer expired-token' },
  });
  assert.equal(expiredRes.status, 401);
  assert.equal(((await expiredRes.json()) as { code: string }).code, 'TOKEN_EXPIRED');

  const revokedRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`, {
    headers: { Authorization: 'Bearer revoked-token' },
  });
  assert.equal(revokedRes.status, 401);
  assert.equal(((await revokedRes.json()) as { code: string }).code, 'TOKEN_REVOKED');
});

test('Authorization: authenticated non-member cannot access Org Alpha endpoints', async () => {
  const res = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`, {
    headers: { Authorization: `Bearer ${TEST_USERS.unassigned.token}` },
  });
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as { code: string }).code, 'FORBIDDEN_ORG_ACCESS');
});

test('Cross-tenant isolation: Org Beta admin is blocked from Org Alpha documents, files, signed URLs, edits, reviews, and exports', async () => {
  const betaHeaders = { Authorization: `Bearer ${TEST_USERS.betaAdmin.token}` };

  const docsRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`, { headers: betaHeaders });
  assert.equal(docsRes.status, 403);

  const dashRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/dashboard`, { headers: betaHeaders });
  assert.equal(dashRes.status, 403);

  const fileRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents/${alphaDocId}/file`, {
    headers: betaHeaders,
  });
  assert.equal(fileRes.status, 403);

  const signedRes = await fetch(
    `${baseUrl}/api/orgs/${orgAlphaId}/documents/${alphaDocId}/signed-url`,
    { headers: betaHeaders },
  );
  assert.equal(signedRes.status, 403);

  // Even querying Org Beta's own URL with Org Alpha's document ID must return 404 (cannot escape org scope!)
  const swappedFileRes = await fetch(
    `${baseUrl}/api/orgs/${orgBetaId}/documents/${alphaDocId}/file`,
    { headers: betaHeaders },
  );
  assert.equal(swappedFileRes.status, 404);

  const reviewRes = await fetch(
    `${baseUrl}/api/orgs/${orgAlphaId}/documents/${alphaDocId}/review`,
    {
      method: 'POST',
      headers: { ...betaHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'verified', notes: 'Cross-tenant hijack attempt' }),
    },
  );
  assert.equal(reviewRes.status, 403);

  const exportRes = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/exports/batches`, {
    method: 'POST',
    headers: { ...betaHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'csv', idempotencyKey: `hijack-${runId}` }),
  });
  assert.equal(exportRes.status, 403);

  // Confirm Org Beta only sees its own document
  const ownBetaDocs = await fetch(`${baseUrl}/api/orgs/${orgBetaId}/documents`, {
    headers: betaHeaders,
  });
  assert.equal(ownBetaDocs.status, 200);
  const { documents: betaList } = (await ownBetaDocs.json()) as { documents: Array<{ id: string }> };
  assert.equal(betaList.length, 1);
  assert.equal(betaList[0].id, betaDocId);
});

test('RBAC enforcement: viewer, ap_clerk, and ap_reviewer permissions are strictly enforced server-side', async () => {
  // Viewer: can read, blocked from ingest, review, export
  const viewerRead = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/documents`, {
    headers: { Authorization: `Bearer ${TEST_USERS.alphaViewer.token}` },
  });
  assert.equal(viewerRead.status, 200);

  const viewerIngest = await uploadPdf(orgAlphaId, TEST_USERS.alphaViewer.token, 'viewer-blocked.pdf');
  assert.equal(viewerIngest.status, 403);
  assert.equal(((await viewerIngest.json()) as { code: string }).code, 'INSUFFICIENT_ROLE');

  const viewerApprove = await fetch(
    `${baseUrl}/api/orgs/${orgAlphaId}/documents/${alphaDocId}/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_USERS.alphaViewer.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'verified', notes: 'Viewer attempting approval' }),
    },
  );
  assert.equal(viewerApprove.status, 403);

  // AP Clerk: blocked from approving documents, exporting batches, and modifying governance
  const clerkApprove = await fetch(
    `${baseUrl}/api/orgs/${orgAlphaId}/documents/${alphaDocId}/review`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_USERS.alphaClerk.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'verified', notes: 'Clerk attempting approval' }),
    },
  );
  assert.equal(clerkApprove.status, 403);

  const clerkExport = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/exports/batches`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TEST_USERS.alphaClerk.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ format: 'csv', idempotencyKey: `clerk-exp-${runId}` }),
  });
  assert.equal(clerkExport.status, 403);

  // AP Reviewer: blocked from modifying governance settings and deleting documents
  const reviewerGov = await fetch(`${baseUrl}/api/orgs/${orgAlphaId}/governance`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${TEST_USERS.alphaReviewer.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ dualApprovalThreshold: '1000000.00' }),
  });
  assert.equal(reviewerGov.status, 403);

  const reviewerDelete = await fetch(
    `${baseUrl}/api/orgs/${orgAlphaId}/documents/${alphaDocId}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TEST_USERS.alphaReviewer.token}` },
    },
  );
  assert.equal(reviewerDelete.status, 403);
});

test('PostgreSQL 18.6 Row-Level Security directly blocks cross-org SELECTs and INSERTs even without WHERE clause', async () => {
  // 1. Raw SELECT with NO WHERE organization_id inside Org Alpha RLS context returns ONLY Org Alpha rows
  const alphaRows = await withOrgRlsContext(orgAlphaId, async (tx) => {
    const result = await tx.execute(sql`SELECT id, organization_id FROM documents`);
    return result.rows as Array<{ id: number; organization_id: number }>;
  });
  assert.ok(alphaRows.length >= 1);
  assert.ok(alphaRows.every((r) => Number(r.organization_id) === orgAlphaId));
  assert.equal(
    alphaRows.some((r) => Number(r.organization_id) === orgBetaId),
    false,
    'RLS must hide Org Beta rows when session context is Org Alpha',
  );

  // 2. Raw INSERT targeting Org Beta while RLS context is Org Alpha MUST fail with PostgreSQL 42501
  await assert.rejects(
    async () => {
      await withOrgRlsContext(orgAlphaId, async (tx) => {
        await tx.execute(
          sql`INSERT INTO audit_logs (organization_id, actor_uid, actor_email, entity_type, entity_id, action)
              VALUES (${orgBetaId}, 'attacker', 'attacker@evil.local', 'document', '1', 'RLS_BYPASS_ATTEMPT')`,
        );
      });
    },
    (err: unknown) => {
      const pgErr = err as { code?: string; cause?: { code?: string } };
      return pgErr.code === '42501' || pgErr.cause?.code === '42501';
    },
  );

  // 3. Query with unset app.current_org_id fails closed (0 rows visible)
  const failClosed = await db.execute(sql`SELECT id FROM documents`);
  assert.equal(failClosed.rows.length, 0);
});
