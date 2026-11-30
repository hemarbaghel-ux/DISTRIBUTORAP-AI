import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { and, eq, sql } from 'drizzle-orm';
import { createApp } from '../server/createApp.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { LocalDevStorageBackend, StorageBackend } from '../server/storageService.ts';
import { HardenedExtractionOutcome } from '../server/geminiService.ts';
import { ShadowPilotWorkspaceStore } from '../server/shadowPilotStore.ts';
import {
  assertShadowIntakeAuthorized,
  compareShadowFourWay,
  evaluateShadowPilotCorpus,
  ShadowHumanGroundTruth,
  ShadowPilotDocumentRecord,
} from '../lib/shadowPilot.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import {
  organizationMembers,
  organizations,
  shadowPilotDocuments,
  shadowPilotRuns,
  users,
} from '../db/schema.ts';
import { listOrganizationDocuments } from '../db/repository.ts';
import { DocumentType, ExtractionRecord } from '../types/ap.ts';

const runId = crypto.randomBytes(4).toString('hex');
const TEST_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page >>\n(Shadow Test ${runId})\nendobj\n%%EOF\n`,
  'latin1',
);

const USERS = {
  admin: { uid: `shd-admin-${runId}`, email: `shd.admin.${runId}@test.local`, token: `tok-shd-admin-${runId}` },
  reviewer: { uid: `shd-rev-${runId}`, email: `shd.rev.${runId}@test.local`, token: `tok-shd-rev-${runId}` },
  viewer: { uid: `shd-view-${runId}`, email: `shd.view.${runId}@test.local`, token: `tok-shd-view-${runId}` },
  otherAdmin: { uid: `shd-other-${runId}`, email: `shd.other.${runId}@test.local`, token: `tok-shd-other-${runId}` },
};

const tokenVerifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  const match = Object.values(USERS).find((u) => u.token === token);
  if (!match) throw new AuthVerificationError('TOKEN_INVALID', 'Invalid test token.');
  return { uid: match.uid, email: match.email } as DecodedIdToken;
};

let server: http.Server;
let baseUrl = '';
let tempRoot = '';
let orgId = 0;
let otherOrgId = 0;
let shadowStore: ShadowPilotWorkspaceStore;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-shadow-test-'));
  const prodStorage = new LocalDevStorageBackend(path.join(tempRoot, 'prod-storage'));
  shadowStore = new ShadowPilotWorkspaceStore({
    rootDir: path.join(tempRoot, 'shadow-pilot'),
    allowLocalExternalForTest: true,
  });

  for (const u of Object.values(USERS)) {
    await db.insert(users).values({ uid: u.uid, email: u.email, displayName: u.email });
  }
  const [orgA] = await db
    .insert(organizations)
    .values({ name: `Shadow Pilot Alpha ${runId}`, slug: `shd-alpha-${runId}`, ownerUid: USERS.admin.uid })
    .returning();
  const [orgB] = await db
    .insert(organizations)
    .values({ name: `Shadow Pilot Beta ${runId}`, slug: `shd-beta-${runId}`, ownerUid: USERS.otherAdmin.uid })
    .returning();
  orgId = orgA.id;
  otherOrgId = orgB.id;

  await db.insert(organizationMembers).values([
    { organizationId: orgId, userUid: USERS.admin.uid, role: 'admin' },
    { organizationId: orgId, userUid: USERS.reviewer.uid, role: 'ap_reviewer' },
    { organizationId: orgId, userUid: USERS.viewer.uid, role: 'viewer' },
    { organizationId: otherOrgId, userUid: USERS.otherAdmin.uid, role: 'admin' },
  ]);

  const fakeExtract = async (
    _buf: Buffer,
    _mime: string,
    filename: string,
    documentType: DocumentType,
  ): Promise<HardenedExtractionOutcome> => {
    const raw: ExtractionRecord = {
      modelUsed: 'gemini-3.1-flash-lite',
      vendorName: filename.includes('po') ? 'Redacted Oak Hardware Co.' : 'Redacted Oak Hardware',
      vendorTaxId: '12-3456789',
      vendorAddress: '[REDACTED]',
      documentNumber: filename.includes('po') ? 'PO-RW-700' : 'INV-RW-700',
      poReference: 'PO-RW-700',
      documentDate: '2026-11-28',
      dueDate: documentType === 'invoice' ? '2026-12-28' : null,
      currency: 'USD',
      subtotal: '240.00',
      taxAmount: '19.20',
      shippingAmount: '0.00',
      discountAmount: '0.00',
      totalAmount: filename.includes('inv') ? '265.00' : '259.20', // Deliberate $5.80 AI misread on invoice total!
      fieldEvidence: {
        vendorName: { rawExcerpt: 'Redacted Oak Hardware', pageNumber: 1, confidence: 0.99 },
        totalAmount: { rawExcerpt: filename.includes('inv') ? '265.00' : '259.20', pageNumber: 1, confidence: 0.98 },
      },
      issues: [],
      mathVerified: true,
      lineItems: [
        {
          id: 'li-1',
          lineNumber: 1,
          vendorSku: 'OAK-ALIAS-1',
          normalizedSku: 'OAK-ALIAS-1',
          description: 'Stainless Anchor Kit',
          quantity: '10',
          rawUom: 'CS',
          normalizedUom: 'CS',
          unitPrice: '24.00',
          lineTotal: '240.00',
          evidence: { rawExcerpt: 'OAK-ALIAS-1 10 CS', pageNumber: 1, confidence: 0.99 },
          mathStatus: 'exact',
          mathDelta: '0.00',
        },
      ],
    };
    const validated = validateAndReconcileExtraction(documentType, raw);
    return {
      ...validated,
      usage: {
        model: 'gemini-3.1-flash-lite',
        promptTokens: 1200,
        outputTokens: 600,
        thoughtsTokens: 0,
        cachedTokens: 0,
        totalTokens: 1800,
        latencyMs: 900,
        attempts: 1,
        fallbackUsed: false,
      },
    };
  };

  const app = createApp({
    tokenVerifier,
    storageBackend: prodStorage,
    shadowPilotStore: shadowStore,
    extractDocumentFn: fakeExtract,
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const adminEnvRaw = await fs
    .readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8')
    .catch(() => null);
  if (adminEnvRaw) {
    const parsed = dotenv.parse(adminEnvRaw);
    const adminPool = new Pool({
      host: process.env.SQL_HOST || '127.0.0.1',
      port: Number(process.env.SQL_PORT || 5432),
      database: process.env.SQL_DB_NAME || 'distributorap_dev',
      user: parsed.SQL_ADMIN_USER || 'postgres',
      password: parsed.SQL_ADMIN_PASSWORD || '',
      max: 1,
    });
    const ac = await adminPool.connect();
    try {
      await ac.query('BEGIN');
      await ac.query(`SELECT set_config('app.shadow_governance_purge', 'authorized', true)`);
      for (const id of [orgId, otherOrgId]) {
        if (id > 0) {
          await ac.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(id)]);
          await ac.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = $1`, [id]);
          await ac.query(`DELETE FROM shadow_pilot_runs WHERE organization_id = $1`, [id]);
          await ac.query(`DELETE FROM shadow_pilot_documents WHERE organization_id = $1`, [id]);
          await ac.query(`DELETE FROM shadow_partner_onboardings WHERE organization_id = $1`, [id]);
        }
      }
      await ac.query('COMMIT');
    } catch {
      await ac.query('ROLLBACK').catch(() => {});
    } finally {
      ac.release();
      await adminPool.end();
    }
  }
  for (const id of [orgId, otherOrgId]) {
    if (id > 0) await db.delete(organizations).where(eq(organizations.id, id));
  }
  for (const u of Object.values(USERS)) {
    await db.delete(users).where(eq(users.uid, u.uid));
  }
  await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  await pool.end().catch(() => {});
});

test('Milestone 1 Privacy Guard: rejects unredacted, unauthorized, or missing-DPA documents fail-closed', async () => {
  assert.throws(
    () =>
      assertShadowIntakeAuthorized({
        sourceOrigin: 'authorized_redacted_external',
        authorizationAttested: true,
        redactionAttested: false,
        dpaReference: 'DPA-001',
        authorizedBy: 'legal@co',
        participatingOrgLabel: 'Org1',
        supplierAlias: 'Sup1',
        documentCategory: 'clean_digital',
      }),
    /SHADOW_INTAKE_UNREDACTED/,
  );

  assert.throws(
    () =>
      assertShadowIntakeAuthorized({
        sourceOrigin: 'authorized_redacted_external',
        authorizationAttested: true,
        redactionAttested: true,
        dpaReference: null,
        authorizedBy: 'legal@co',
        participatingOrgLabel: 'Org1',
        supplierAlias: 'Sup1',
        documentCategory: 'clean_digital',
      }),
    /SHADOW_INTAKE_MISSING_DPA/,
  );

  // HTTP rejects unredacted payload with 400 and viewer role with 403
  const badFd = new FormData();
  badFd.append('file', new Blob([new Uint8Array(TEST_PDF)], { type: 'application/pdf' }), 'inv.pdf');
  badFd.append('documentType', 'invoice');
  badFd.append('sourceOrigin', 'authorized_redacted_external');
  badFd.append('authorizationAttested', 'true');
  badFd.append('redactionAttested', 'false');
  badFd.append('dpaReference', 'DPA-2026-01');

  const badRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${USERS.admin.token}` },
    body: badFd,
  });
  assert.equal(badRes.status, 400);

  const viewerRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${USERS.viewer.token}` },
    body: badFd,
  });
  assert.equal(viewerRes.status, 403);
});

test('Milestone 1, 3, 4, 5 & 7: Full Shadow Pilot lifecycle isolates from production, preserves raw AI snapshots, measures disagreement & workload, enforces retention', async () => {
  // Helper to upload via multipart
  async function uploadShadow(
    filename: string,
    documentType: DocumentType,
    packetId: string,
    category: string,
    origin: 'authorized_redacted_external' | 'internal_sandbox_fixture',
  ) {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(TEST_PDF)], { type: 'application/pdf' }), filename);
    fd.append('documentType', documentType);
    fd.append('packetId', packetId);
    fd.append('documentCategory', category);
    fd.append('sourceOrigin', origin);
    fd.append('authorizationAttested', 'true');
    fd.append('redactionAttested', 'true');
    if (origin === 'authorized_redacted_external') {
      fd.append('dpaReference', 'DPA-PILOT-TEST');
      fd.append('participatingOrgLabel', 'Authorized Sandbox Tenant');
    }
    const res = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${USERS.admin.token}` },
      body: fd,
    });
    assert.equal(res.status, 201);
    return (await res.json()) as { shadowDocument: ShadowPilotDocumentRecord; autonomousPostingBlocked: boolean };
  }

  const poRes = await uploadShadow('po.pdf', 'purchase_order', 'PKT-RW-1', 'inconsistent_layout', 'authorized_redacted_external');
  const slipRes = await uploadShadow('slip.pdf', 'packing_slip', 'PKT-RW-1', 'partial_goods_receipt', 'authorized_redacted_external');
  const invRes = await uploadShadow('inv.pdf', 'invoice', 'PKT-RW-1', 'complex_tax', 'authorized_redacted_external');

  assert.equal(poRes.autonomousPostingBlocked, true);
  assert.equal(invRes.shadowDocument.rawAiExtraction?.totalAmount, '265.00');

  // Verify zero leakage into production PostgreSQL documents table
  const prodDocs = await listOrganizationDocuments(orgId);
  assert.equal(prodDocs.length, 0, 'Shadow pilot documents must NEVER enter production documents table');

  // Verify cross-org HTTP isolation
  const crossOrg = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/workspace`, {
    headers: { Authorization: `Bearer ${USERS.otherAdmin.token}` },
  });
  assert.equal(crossOrg.status, 403);

  // Reviewer establishes verified ground truth + corrects AI's $265.00 -> $259.20 while preserving rawAiExtraction untouched
  const invGt: ShadowHumanGroundTruth = {
    vendorName: 'Redacted Oak Hardware Co.',
    vendorTaxId: '12-3456789',
    documentNumber: 'INV-RW-700',
    poReference: 'PO-RW-700',
    documentDate: '2026-11-28',
    dueDate: '2026-12-28',
    currency: 'USD',
    subtotal: '240.00',
    taxAmount: '19.20',
    shippingAmount: '0.00',
    discountAmount: '0.00',
    totalAmount: '259.20',
    mathVerified: true,
    expectedPacketOutcome: 'MATCH',
    lineItems: [
      {
        lineNumber: 1, vendorSku: 'OAK-ALIAS-1', normalizedSku: 'OAK-ALIAS-1',
        description: 'Stainless Anchor Kit', quantity: '10', rawUom: 'CS', normalizedUom: 'CS',
        unitPrice: '24.00', lineTotal: '240.00',
      },
    ],
    workload: {
      reviewerEmail: USERS.reviewer.email,
      reviewedAt: new Date().toISOString(),
      humanReviewDurationMs: 14500,
      exceptionResolutionDurationMs: 6200,
      notes: 'Fixed OCR grand total and vendor legal suffix',
    },
  };
  const invCorrected: ExtractionRecord = {
    ...structuredClone(invRes.shadowDocument.rawAiExtraction!),
    vendorName: 'Redacted Oak Hardware Co.',
    totalAmount: '259.20',
  };

  for (const [sdoc, gt, corr] of [
    [poRes.shadowDocument, { ...invGt, documentNumber: 'PO-RW-700', dueDate: null, expectedPacketOutcome: undefined }, poRes.shadowDocument.rawAiExtraction!],
    [slipRes.shadowDocument, { ...invGt, documentNumber: 'INV-RW-700', dueDate: null, subtotal: null, taxAmount: null, shippingAmount: null, discountAmount: null, totalAmount: null, expectedPacketOutcome: undefined }, slipRes.shadowDocument.rawAiExtraction!],
    [invRes.shadowDocument, invGt, invCorrected],
  ] as const) {
    const gtRes = await fetch(
      `${baseUrl}/api/orgs/${orgId}/shadow-pilot/documents/${sdoc.shadowDocId}/ground-truth`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${USERS.reviewer.token}`,
        },
        body: JSON.stringify({ humanGroundTruth: gt, correctedExtraction: corr }),
      },
    );
    assert.equal(gtRes.status, 200);
    const saved = (await gtRes.json()).shadowDocument as ShadowPilotDocumentRecord;
    // Immutable raw snapshot NEVER overwritten!
    if (sdoc.shadowDocId === invRes.shadowDocument.shadowDocId) {
      assert.equal(saved.rawAiExtraction?.totalAmount, '265.00');
      assert.equal(saved.correctedExtraction?.totalAmount, '259.20');
      const cmp = compareShadowFourWay(saved);
      assert.equal(cmp.rawAiVsGroundTruth.missingExpectedFieldsCount, 0);
      assert.ok(cmp.rawAiVsCorrectedDisagreement.modifiedHeaderFields.includes('totalAmount'));
      assert.ok(cmp.rawAiVsCorrectedDisagreement.modifiedHeaderFields.includes('vendorName'));
      assert.equal(cmp.correctedVsGroundTruth.remainingDisagreementFields.length, 0);
    }
  }

  // Record alternate model comparison run on invoice
  await shadowStore.recordAlternateModelRun({
    organizationSlug: `shadow-org-${orgId}`,
    shadowDocId: invRes.shadowDocument.shadowDocId,
    model: 'gemini-4-hydrogen',
    rawAiExtraction: { ...structuredClone(invCorrected), modelUsed: 'gemini-4-hydrogen' },
    aiUsage: {
      model: 'gemini-4-hydrogen',
      fallbackUsed: false,
      attempts: 1,
      latencyMs: 6200,
      promptTokens: 3000,
      outputTokens: 800,
      thoughtsTokens: 900,
      cachedTokens: 0,
      totalTokens: 4700,
      status: 'success',
      errorCode: null,
    },
  });

  // Execute shadow matching & workload run
  const runRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/runs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${USERS.admin.token}`,
    },
    body: JSON.stringify({ runId: 'shadow-test-run-1' }),
  });
  assert.equal(runRes.status, 201);
  const { report } = (await runRes.json()) as { report: ReturnType<typeof evaluateShadowPilotCorpus> };

  assert.equal(report.shadowMatching.autonomousPostingEnabled, false);
  assert.equal(report.shadowMatching.overallAccuracy, 1);
  assert.equal(report.workloadMetrics.actualStraightThroughProcessingRate, 0);
  assert.equal(report.workloadMetrics.falseApprovalCount, 0);
  assert.equal(report.workloadMetrics.manualCorrectionsPerInvoice, 2);
  assert.ok(report.modelComparison !== null);

  // Retention protection blocks premature deletion with HTTP 409
  const delLocked = await fetch(
    `${baseUrl}/api/orgs/${orgId}/shadow-pilot/documents/${invRes.shadowDocument.shadowDocId}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${USERS.admin.token}` },
    },
  );
  assert.equal(delLocked.status, 409);

  // Verify deletion works cleanly once retention expires
  await shadowStore.deleteShadowDocument({
    organizationSlug: `shadow-org-${orgId}`,
    shadowDocId: invRes.shadowDocument.shadowDocId,
    actorUid: USERS.admin.uid,
    actorEmail: USERS.admin.email,
    reason: 'Retention expired test cleanup',
    now: new Date(Date.now() + 120 * 86_400_000),
  });
  const logs = await shadowStore.listAuditLogs(`shadow-org-${orgId}`);
  assert.ok(logs.some((l) => l.action === 'SHADOW_DOCUMENT_DELETED'));
});

test('Phase 4.6 Persistence: enforces DB triggers, rollback, idempotency, upload recovery, concurrency & restart continuity', async () => {
  const shadowSlug = `shadow-org-${orgId}`;
  const activeDocs = await shadowStore.listDocuments(shadowSlug, { numericOrganizationId: orgId });
  assert.ok(activeDocs.length >= 2, 'Expected PO and packing slip active in PostgreSQL');
  const retainedDoc = activeDocs[0];

  // 1. Soft-deleted invoice from previous test still retains immutable DB row + rawAiExtractionJson
  const allIncludingSoftDeleted = await shadowStore.listDocuments(shadowSlug, {
    includeSoftDeleted: true,
    numericOrganizationId: orgId,
  });
  const softDeletedInv = allIncludingSoftDeleted.find((d) => d.uploadState === 'soft_deleted');
  assert.ok(softDeletedInv, 'Soft-deleted document row must remain preserved for audit continuity');
  assert.equal(softDeletedInv.rawAiExtraction?.totalAmount, '265.00');

  const pgErrorMessage = (err: unknown): string => {
    const e = err as { cause?: { message?: string }; message?: string };
    return `${e?.cause?.message ?? ''} ${e?.message ?? ''}`;
  };

  // 2. DB trigger blocks raw_ai_extraction_json mutation under runtime app role
  await assert.rejects(
    withOrgRlsContext(orgId, async (tx) => {
      await tx.execute(
        sql`UPDATE shadow_pilot_documents SET raw_ai_extraction_json = '{"tampered":true}'::jsonb WHERE shadow_doc_uid = ${retainedDoc.shadowDocId}`,
      );
    }),
    (err: unknown) => /IMMUTABLE_RAW_EXTRACTION/.test(pgErrorMessage(err)),
  );

  // 3. DB grants/trigger block UPDATE and DELETE on shadow_pilot_audit_logs under runtime role
  await assert.rejects(
    withOrgRlsContext(orgId, async (tx) => {
      await tx.execute(
        sql`UPDATE shadow_pilot_audit_logs SET reason = 'tampered' WHERE organization_id = ${orgId}`,
      );
    }),
    (err: unknown) => /(permission denied|IMMUTABLE_AUDIT_LOG)/i.test(pgErrorMessage(err)),
  );
  await assert.rejects(
    withOrgRlsContext(orgId, async (tx) => {
      await tx.execute(sql`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = ${orgId}`);
    }),
    (err: unknown) => /(permission denied|IMMUTABLE_AUDIT_LOG)/i.test(pgErrorMessage(err)),
  );

  // 4. PostgreSQL RBAC & retention trigger block direct DELETE on retained shadow_pilot_documents
  await assert.rejects(
    withOrgRlsContext(orgId, async (tx) => {
      await tx.execute(
        sql`DELETE FROM shadow_pilot_documents WHERE shadow_doc_uid = ${retainedDoc.shadowDocId}`,
      );
    }),
    (err: unknown) => /(permission denied|RETENTION_LOCK_ACTIVE)/i.test(pgErrorMessage(err)),
  );

  // 5. DB transaction rollback drops uncommitted shadow_pilot_documents insert cleanly
  const rollbackUid = `SDOC-ROLLBACK-${runId}`;
  await assert.rejects(
    withOrgRlsContext(orgId, async (tx) => {
      await tx.insert(shadowPilotDocuments).values({
        shadowDocUid: rollbackUid,
        organizationId: orgId,
        packetId: 'PKT-RB',
        documentType: 'invoice',
        originalFilename: 'rollback.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 128,
        sha256Hash: 'b'.repeat(64),
        storageProvider: 'local_dev',
        storageObjectKey: `orgs/${orgId}/shadow-pilot/${rollbackUid}.pdf`,
        uploadState: 'committed',
        retentionUntil: new Date(Date.now() + 86_400_000),
        provenanceJson: { sourceOrigin: 'internal_sandbox_fixture' },
      });
      throw new Error('INTENTIONAL_ROLLBACK_TEST');
    }),
    /INTENTIONAL_ROLLBACK_TEST/,
  );
  const afterRb = await withOrgRlsContext(orgId, async (tx) =>
    tx.select().from(shadowPilotDocuments).where(eq(shadowPilotDocuments.shadowDocUid, rollbackUid)),
  );
  assert.equal(afterRb.length, 0, 'Rolled-back shadow insert must not persist');

  // 6. Idempotent duplicate upload prevention (HTTP Idempotency-Key)
  const idempKey = `idemp-${runId}-po`;
  async function postWithIdemp() {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(TEST_PDF)], { type: 'application/pdf' }), 'idemp.pdf');
    fd.append('documentType', 'purchase_order');
    fd.append('packetId', 'PKT-IDEMP');
    fd.append('sourceOrigin', 'internal_sandbox_fixture');
    fd.append('authorizationAttested', 'true');
    fd.append('redactionAttested', 'true');
    fd.append('supplierAlias', 'Idemp Vendor');
    fd.append('documentCategory', 'clean_digital');
    return fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${USERS.admin.token}`,
        'Idempotency-Key': idempKey,
      },
      body: fd,
    });
  }
  const firstIdemp = await postWithIdemp();
  const secondIdemp = await postWithIdemp();
  assert.equal(firstIdemp.status, 201);
  assert.equal(secondIdemp.status, 201);
  const doc1 = ((await firstIdemp.json()) as { shadowDocument: ShadowPilotDocumentRecord }).shadowDocument;
  const doc2 = ((await secondIdemp.json()) as { shadowDocument: ShadowPilotDocumentRecord }).shadowDocument;
  assert.equal(doc1.shadowDocId, doc2.shadowDocId, 'Repeated Idempotency-Key must deduplicate cleanly');

  // 7. Storage upload failure recovery transitions DB state to 'upload_failed'
  const failingBackend: StorageBackend = {
    provider: 'gcs',
    bucketName: 'mock-failing-gcs',
    putImmutableObject: async () => {
      throw new Error('SIMULATED_GCS_TRANSIENT_FAILURE');
    },
    getObjectBytes: async () => Buffer.alloc(0),
    exists: async () => false,
    getObjectMetadata: async () => ({
      sizeBytes: 0,
      contentType: null,
      sha256Hash: null,
      retentionUntil: null,
      generation: null,
    }),
    getSignedReadUrl: async () => null,
    deleteObject: async () => {},
    healthCheck: async () => ({ ok: false, provider: 'gcs', bucket: 'mock-failing-gcs' }),
  };
  await assert.rejects(
    shadowStore.ingestShadowDocument({
      organizationSlug: shadowSlug,
      numericOrganizationId: orgId,
      packetId: 'PKT-FAIL',
      documentType: 'invoice',
      originalFilename: 'fail.pdf',
      mimeType: 'application/pdf',
      fileBuffer: TEST_PDF,
      pageCount: 1,
      provenance: {
        sourceOrigin: 'authorized_redacted_external',
        authorizationAttested: true,
        redactionAttested: true,
        dpaReference: 'DPA-FAIL-TEST',
        authorizedBy: USERS.admin.email,
        participatingOrgLabel: 'Alpha',
        supplierAlias: 'Fail Vendor',
        documentCategory: 'clean_digital',
      },
      rawAiExtraction: null,
      aiUsage: null,
      blobBackend: failingBackend,
      actorUid: USERS.admin.uid,
      actorEmail: USERS.admin.email,
    }),
    /SIMULATED_GCS_TRANSIENT_FAILURE/,
  );
  const failedRows = await withOrgRlsContext(orgId, async (tx) =>
    tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, orgId),
          eq(shadowPilotDocuments.uploadState, 'upload_failed'),
        ),
      ),
  );
  assert.equal(failedRows.length, 1);

  // 8. Orphan / interrupted 'uploading' recovery removes object and transitions row to 'orphan_cleaned'
  const staleUid = `SDOC-STALE-${runId}`;
  const staleKey = `orgs/${orgId}/shadow-pilot/${staleUid}.pdf`;
  const localBackend = new LocalDevStorageBackend(path.join(tempRoot, 'prod-storage'));
  await localBackend.putImmutableObject({
    organizationId: orgId,
    objectKey: staleKey,
    buffer: TEST_PDF,
    mimeType: 'application/pdf',
    sha256Hash: crypto.createHash('sha256').update(TEST_PDF).digest('hex'),
    retentionUntil: new Date(Date.now() + 86_400_000),
  });
  await withOrgRlsContext(orgId, async (tx) => {
    await tx.insert(shadowPilotDocuments).values({
      shadowDocUid: staleUid,
      organizationId: orgId,
      packetId: 'PKT-STALE',
      documentType: 'invoice',
      originalFilename: 'stale.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: TEST_PDF.length,
      sha256Hash: crypto.createHash('sha256').update(TEST_PDF).digest('hex'),
      storageProvider: 'local_dev',
      storageObjectKey: staleKey,
      uploadState: 'uploading',
      retentionUntil: new Date(Date.now() + 86_400_000),
      provenanceJson: { sourceOrigin: 'internal_sandbox_fixture' },
      updatedAt: new Date(Date.now() - 60 * 60_000),
    });
  });

  // Viewer denied reconcile-uploads; Admin reconciles stale object & row
  const denyReconcile = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/reconcile-uploads`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${USERS.viewer.token}` },
  });
  assert.equal(denyReconcile.status, 403);

  const okReconcile = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/reconcile-uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.admin.token}` },
    body: JSON.stringify({ staleAfterMs: 60_000 }),
  });
  assert.equal(okReconcile.status, 200);
  const { reconciliation } = (await okReconcile.json()) as {
    reconciliation: { cleanedCount: number; cleanedDocIds: string[] };
  };
  assert.ok(reconciliation.cleanedDocIds.includes(staleUid));
  await assert.rejects(
    localBackend.getObjectBytes(staleKey),
    (err: unknown) => (err as { code?: string })?.code === 'OBJECT_NOT_FOUND',
  );

  // 9. Concurrent shadow evaluation runs + multi-instance restart persistence
  const [concA, concB] = await Promise.all([
    fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.admin.token}` },
      body: JSON.stringify({ runId: `conc-run-a-${runId}` }),
    }),
    fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.admin.token}` },
      body: JSON.stringify({ runId: `conc-run-b-${runId}` }),
    }),
  ]);
  assert.equal(concA.status, 201);
  assert.equal(concB.status, 201);

  const freshInstanceStore = new ShadowPilotWorkspaceStore({
    rootDir: path.join(tempRoot, 'fresh-restarted-instance'),
    allowLocalExternalForTest: true,
  });
  const freshRuns = await freshInstanceStore.listShadowRuns(shadowSlug, orgId);
  assert.ok(freshRuns.some((r) => r.runId === `conc-run-a-${runId}`));
  assert.ok(freshRuns.some((r) => r.runId === `conc-run-b-${runId}`));
  const dbRuns = await withOrgRlsContext(orgId, async (tx) =>
    tx.select().from(shadowPilotRuns).where(eq(shadowPilotRuns.organizationId, orgId)),
  );
  assert.ok(dbRuns.length >= 3);
});
