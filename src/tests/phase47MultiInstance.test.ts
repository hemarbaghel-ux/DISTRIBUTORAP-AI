/**
 * Phase 4.7 Workstream C2 & C3 — Multi-Instance Concurrency & Cross-Tenant Isolation Stress Tests
 *
 * Spawns TWO independent Express server instances (Instance A + Instance B) with distinct
 * `ProcessingJobWorker` instances (`workerInstanceId`) sharing the same live local PostgreSQL
 * `distributorap_dev` database and shared storage root.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import test, { after, before } from 'node:test';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { createApp } from '../server/createApp.ts';
import { ProcessingJobWorker } from '../server/jobWorker.ts';
import { ShadowPilotWorkspaceStore } from '../server/shadowPilotStore.ts';
import { LocalDevStorageBackend } from '../server/storageService.ts';
import { HardenedExtractionOutcome } from '../server/geminiService.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import {
  auditLogs,
  documents,
  organizationMembers,
  organizations,
  processingJobs,
  shadowPilotDocuments,
  users,
} from '../db/schema.ts';
import { computeSha256 } from '../server/storageService.ts';

const runId = crypto.randomBytes(4).toString('hex');
const USERS = {
  org1Admin: { uid: `mi-a-${runId}`, email: `mi.a.${runId}@test.local`, token: `tok-mi-a-${runId}` },
  org2Admin: { uid: `mi-b-${runId}`, email: `mi.b.${runId}@test.local`, token: `tok-mi-b-${runId}` },
};
const VALID_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n`,
  'latin1',
);

const verifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  const hit = Object.values(USERS).find((u) => u.token === token);
  if (!hit) throw new AuthVerificationError('TOKEN_INVALID', 'Invalid token');
  return { uid: hit.uid, email: hit.email } as DecodedIdToken;
};

function makeExtraction(docNo: string): HardenedExtractionOutcome {
  const validated = validateAndReconcileExtraction('invoice', {
    vendorName: 'Multi-Instance Wholesale Supply',
    vendorTaxId: '99-8877665',
    vendorAddress: '100 Supply St, Portland OR',
    documentNumber: docNo,
    poReference: 'PO-MI-100',
    documentDate: '2026-11-29',
    dueDate: '2026-12-29',
    currency: 'USD',
    subtotal: '100.00',
    taxAmount: '8.00',
    shippingAmount: '0.00',
    discountAmount: '0.00',
    totalAmount: '108.00',
    fieldEvidence: {
      vendorName: { rawExcerpt: 'Multi-Instance Wholesale Supply', pageNumber: 1, confidence: 0.99 },
    },
    mathVerified: true,
    modelUsed: 'gemini-3.1-flash-lite',
    lineItems: [
      {
        id: 'mi-li-1',
        lineNumber: 1,
        vendorSku: 'MI-01',
        normalizedSku: 'MI01',
        description: 'Valve',
        quantity: '2',
        rawUom: 'EA',
        normalizedUom: 'EA',
        unitPrice: '50.00',
        lineTotal: '100.00',
        evidence: { rawExcerpt: 'MI-01 2 EA 50.00 100.00', pageNumber: 1, confidence: 0.99 },
        mathStatus: 'exact',
        mathDelta: '0.00',
      },
    ],
    issues: [],
  });
  return {
    ...validated,
    usage: {
      model: 'gemini-3.1-flash-lite',
      fallbackUsed: false,
      promptTokens: 500,
      outputTokens: 200,
      totalTokens: 700,
      latencyMs: 30,
      attempts: 1,
    },
  };
}

let sharedStorageDir = '';
let org1Id = 0;
let org2Id = 0;
let serverA: http.Server;
let serverB: http.Server;
let urlA = '';
let urlB = '';
let workerA: ProcessingJobWorker;
let workerB: ProcessingJobWorker;
let workerCalls = 0;

before(async () => {
  sharedStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-47-mi-'));
  const sharedStorage = new LocalDevStorageBackend(path.join(sharedStorageDir, 'shared-blobs'));

  for (const u of Object.values(USERS)) {
    await db.insert(users).values({ uid: u.uid, email: u.email, displayName: u.email });
  }
  const [o1] = await db
    .insert(organizations)
    .values({ name: `Multi Org 1 ${runId}`, slug: `mi-org1-${runId}`, ownerUid: USERS.org1Admin.uid })
    .returning();
  const [o2] = await db
    .insert(organizations)
    .values({ name: `Multi Org 2 ${runId}`, slug: `mi-org2-${runId}`, ownerUid: USERS.org2Admin.uid })
    .returning();
  org1Id = o1.id;
  org2Id = o2.id;

  await db.insert(organizationMembers).values([
    { organizationId: org1Id, userUid: USERS.org1Admin.uid, role: 'admin' },
    { organizationId: org2Id, userUid: USERS.org2Admin.uid, role: 'admin' },
  ]);

  const fakeExtract = async (_buf: Buffer, _mime: string, name: string) => {
    workerCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return makeExtraction(`INV-${name}-${workerCalls}`);
  };

  workerA = new ProcessingJobWorker({
    resolveStorage: () => sharedStorage,
    extractDocumentFn: fakeExtract as unknown as ProcessingJobWorker['extractDocumentFn'],
    workerInstanceId: `inst-alpha-${runId}`,
    leaseDurationMs: 2_000,
    autoRetryOnAsyncFailure: false,
  });
  workerB = new ProcessingJobWorker({
    resolveStorage: () => sharedStorage,
    extractDocumentFn: fakeExtract as unknown as ProcessingJobWorker['extractDocumentFn'],
    workerInstanceId: `inst-beta-${runId}`,
    leaseDurationMs: 2_000,
    autoRetryOnAsyncFailure: false,
  });

  const appA = createApp({
    tokenVerifier: verifier,
    storageBackend: sharedStorage,
    shadowPilotStore: new ShadowPilotWorkspaceStore({
      rootDir: path.join(sharedStorageDir, 'shadow-a'),
      allowLocalExternalForTest: true,
    }),
    jobWorker: workerA,
    extractDocumentFn: fakeExtract as unknown as ProcessingJobWorker['extractDocumentFn'],
  });
  const appB = createApp({
    tokenVerifier: verifier,
    storageBackend: sharedStorage,
    shadowPilotStore: new ShadowPilotWorkspaceStore({
      rootDir: path.join(sharedStorageDir, 'shadow-b'),
      allowLocalExternalForTest: true,
    }),
    jobWorker: workerB,
    extractDocumentFn: fakeExtract as unknown as ProcessingJobWorker['extractDocumentFn'],
  });

  serverA = http.createServer(appA);
  serverB = http.createServer(appB);
  await Promise.all([
    new Promise<void>((res) => serverA.listen(0, '127.0.0.1', () => res())),
    new Promise<void>((res) => serverB.listen(0, '127.0.0.1', () => res())),
  ]);
  urlA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
  urlB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;
});

after(async () => {
  await Promise.all([
    new Promise<void>((res) => serverA.close(() => res())),
    new Promise<void>((res) => serverB.close(() => res())),
  ]);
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
      for (const oid of [org1Id, org2Id].filter((id) => id > 0)) {
        await ac.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(oid)]);
        await ac.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = $1`, [oid]);
        await ac.query(`DELETE FROM shadow_pilot_runs WHERE organization_id = $1`, [oid]);
        await ac.query(`DELETE FROM shadow_pilot_documents WHERE organization_id = $1`, [oid]);
        await ac.query(`DELETE FROM shadow_partner_onboardings WHERE organization_id = $1`, [oid]);
      }
      await ac.query('COMMIT');
    } catch {
      await ac.query('ROLLBACK').catch(() => {});
    } finally {
      ac.release();
      await adminPool.end();
    }
  }
  for (const oid of [org1Id, org2Id].filter((id) => id > 0)) {
    await db.delete(organizations).where(eq(organizations.id, oid));
  }
  for (const u of Object.values(USERS)) {
    await db.delete(users).where(eq(users.uid, u.uid));
  }
  await fs.rm(sharedStorageDir, { recursive: true, force: true }).catch(() => {});
  await pool.end().catch(() => {});
});

test('Workstream C2: Two app instances share auth/DB state, prevent duplicate job claiming via SKIP LOCKED, and recover expired leases', async () => {
  // 1. Ingest a document in Instance A in queued mode (we'll manually claim via workers to verify race safety)
  const form = new FormData();
  form.append('documentType', 'invoice');
  form.append('file', new Blob([new Uint8Array(VALID_PDF)], { type: 'application/pdf' }), 'mi-skip-lock.pdf');
  const ingestRes = await fetch(`${urlA}/api/orgs/${org1Id}/documents/ingest?mode=async`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${USERS.org1Admin.token}` },
    body: form,
  });
  assert.equal(ingestRes.status, 202);
  const { document: ingestedDoc } = (await ingestRes.json()) as {
    document: { id: string };
    job: { id: string };
  };

  // Let Instance A & B read the persisted doc across instances (zero process-local state)
  await workerA.drain();
  const docsFromB = await fetch(`${urlB}/api/orgs/${org1Id}/documents`, {
    headers: { Authorization: `Bearer ${USERS.org1Admin.token}` },
  });
  assert.equal(docsFromB.status, 200);
  const docsBody = (await docsFromB.json()) as { documents: Array<{ id: string }> };
  assert.ok(docsBody.documents.some((d) => d.id === ingestedDoc.id));

  // 2. Concurrent FOR UPDATE SKIP LOCKED claim race on a fresh queued job
  const pdf2 = Buffer.from(`${VALID_PDF.toString('latin1')}\n%skip-${runId}`, 'latin1');
  const hash2 = computeSha256(pdf2);
  const sharedStorage = new LocalDevStorageBackend(path.join(sharedStorageDir, 'shared-blobs'));
  const objKey2 = `orgs/${org1Id}/documents/skip_${hash2.slice(0, 12)}.pdf`;
  await sharedStorage.putImmutableObject({
    organizationId: org1Id,
    objectKey: objKey2,
    buffer: pdf2,
    mimeType: 'application/pdf',
    sha256Hash: hash2,
    retentionUntil: new Date(Date.now() + 86_400_000),
  });
  const docRow2 = await withOrgRlsContext(org1Id, async (tx) => {
    const [d] = await tx
      .insert(documents)
      .values({
        organizationId: org1Id,
        documentType: 'invoice',
        originalFilename: 'race.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: pdf2.length,
        sha256Hash: hash2,
        storagePath: objKey2,
        status: 'processing',
        processingStatus: 'queued',
        uploadedByUid: USERS.org1Admin.uid,
        uploadedByEmail: USERS.org1Admin.email,
      })
      .returning();
    await tx.insert(processingJobs).values({
      organizationId: org1Id,
      documentId: d.id,
      idempotencyKey: `race-${runId}`,
      status: 'queued',
      stage: 'queued',
      attemptCount: 0,
      maxAttempts: 3,
    });
    return d;
  });

  const callsBefore = workerCalls;
  const [resA, resB] = await Promise.all([
    workerA.processNextAvailableJob({
      organizationId: org1Id,
      actorUid: USERS.org1Admin.uid,
      actorEmail: USERS.org1Admin.email,
    }),
    workerB.processNextAvailableJob({
      organizationId: org1Id,
      actorUid: USERS.org1Admin.uid,
      actorEmail: USERS.org1Admin.email,
    }),
  ]);
  const executedCount = [resA, resB].filter((r) => r && r.executed).length;
  assert.equal(executedCount, 1, 'Exactly one worker instance may claim & execute the queued job');
  assert.equal(workerCalls - callsBefore, 1);

  // 3. Lease expiration recovery: Worker B recovers work abandoned by crashed Worker A
  await withOrgRlsContext(org1Id, async (tx) => {
    await tx
      .update(processingJobs)
      .set({
        status: 'running',
        stage: 'extracting',
        attemptCount: 1,
        workerInstanceId: workerA.workerInstanceId,
        leaseExpiresAt: new Date(Date.now() - 5_000), // Expired lease
        completedAt: null,
      })
      .where(eq(processingJobs.documentId, docRow2.id));
  });

  const recovered = await workerB.processNextAvailableJob({
    organizationId: org1Id,
    actorUid: USERS.org1Admin.uid,
    actorEmail: USERS.org1Admin.email,
  });
  assert.equal(recovered?.executed, true);
  assert.equal(recovered?.job?.attemptCount, 2);
  const recoveryAudit = await withOrgRlsContext(org1Id, async (tx) =>
    tx.select().from(auditLogs).where(eq(auditLogs.entityId, String(docRow2.id))),
  );
  assert.ok(recoveryAudit.some((a) => a.action === 'DOCUMENT_PROCESSING_RECOVERED'));

  // 4. Concurrent shadow orphan reconciliation across Instance A & Instance B
  const staleUid = `SDOC-CONC-RECON-${runId}`;
  await withOrgRlsContext(org1Id, async (tx) => {
    await tx.insert(shadowPilotDocuments).values({
      shadowDocUid: staleUid,
      organizationId: org1Id,
      packetId: 'PKT-CONC-RECON',
      documentType: 'invoice',
      originalFilename: 'conc-stale.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: VALID_PDF.length,
      sha256Hash: computeSha256(VALID_PDF),
      storageProvider: 'local_dev',
      storageObjectKey: `orgs/${org1Id}/shadow-pilot/${staleUid}/v1_abc.pdf`,
      uploadState: 'uploading',
      retentionUntil: new Date(Date.now() + 86_400_000),
      provenanceJson: { sourceOrigin: 'internal_sandbox_fixture' },
      updatedAt: new Date(Date.now() - 30 * 60_000),
    });
  });

  const [recA, recB] = await Promise.all([
    fetch(`${urlA}/api/orgs/${org1Id}/shadow-pilot/reconcile-uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.org1Admin.token}` },
      body: JSON.stringify({ staleAfterMs: 60_000 }),
    }),
    fetch(`${urlB}/api/orgs/${org1Id}/shadow-pilot/reconcile-uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.org1Admin.token}` },
      body: JSON.stringify({ staleAfterMs: 60_000 }),
    }),
  ]);
  assert.equal(recA.status, 200);
  assert.equal(recB.status, 200);
  const bodyA = (await recA.json()) as { reconciliation: { cleanedCount: number } };
  const bodyB = (await recB.json()) as { reconciliation: { cleanedCount: number } };
  assert.equal(
    bodyA.reconciliation.cleanedCount + bodyB.reconciliation.cleanedCount,
    1,
    'Concurrent reconcilers must clean the orphaned row exactly once',
  );
});

test('Workstream C3: Concurrent multi-instance isolation stress test blocks cross-tenant reads, signed URLs & onboarding mutations', async () => {
  // Ingest one shadow doc per org across opposite instances
  async function ingestShadow(base: string, targetOrg: number, token: string, suffix: string) {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(VALID_PDF)], { type: 'application/pdf' }), `${suffix}.pdf`);
    fd.append('documentType', 'invoice');
    fd.append('packetId', `PKT-STRESS-${suffix}`);
    fd.append('sourceOrigin', 'internal_sandbox_fixture');
    fd.append('authorizationAttested', 'true');
    fd.append('redactionAttested', 'true');
    fd.append('supplierAlias', `Vendor ${suffix}`);
    const r = await fetch(`${base}/api/orgs/${targetOrg}/shadow-pilot/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: fd,
    });
    assert.equal(r.status, 201);
    return ((await r.json()) as { shadowDocument: { shadowDocId: string } }).shadowDocument.shadowDocId;
  }

  const [docOrg1, docOrg2] = await Promise.all([
    ingestShadow(urlA, org1Id, USERS.org1Admin.token, 'org1'),
    ingestShadow(urlB, org2Id, USERS.org2Admin.token, 'org2'),
  ]);

  // Burst concurrent cross-tenant probes across both instances
  const probes = await Promise.all([
    fetch(`${urlB}/api/orgs/${org2Id}/shadow-pilot/workspace`, {
      headers: { Authorization: `Bearer ${USERS.org1Admin.token}` },
    }),
    fetch(`${urlA}/api/orgs/${org1Id}/shadow-pilot/workspace`, {
      headers: { Authorization: `Bearer ${USERS.org2Admin.token}` },
    }),
    fetch(`${urlB}/api/orgs/${org2Id}/shadow-pilot/documents/${docOrg2}/signed-url`, {
      headers: { Authorization: `Bearer ${USERS.org1Admin.token}` },
    }),
    fetch(`${urlA}/api/orgs/${org1Id}/shadow-pilot/documents/${docOrg1}/signed-url`, {
      headers: { Authorization: `Bearer ${USERS.org2Admin.token}` },
    }),
    fetch(`${urlB}/api/orgs/${org2Id}/shadow-pilot/onboarding`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.org1Admin.token}` },
      body: JSON.stringify({ onboarding: { checklist: {} } }),
    }),
    fetch(`${urlA}/api/orgs/${org1Id}/shadow-pilot/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.org2Admin.token}` },
      body: JSON.stringify({}),
    }),
  ]);

  for (const res of probes) {
    assert.equal(res.status, 403, 'Every cross-tenant attempt must fail closed with HTTP 403');
  }
});
