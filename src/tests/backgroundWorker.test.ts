/**
 * Milestone 6 — Asynchronous Background Processing Worker Live-PostgreSQL Tests
 *
 * Runs against the live Cloud SQL PostgreSQL 18.6 database with a deterministic extraction
 * stub so retry/timeout/dead-letter/concurrency paths are verified against real PostgreSQL
 * RLS transactions and real immutable storage without requiring external Gemini credentials.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { eq } from 'drizzle-orm';
import { Express } from 'express';
import { DecodedIdToken } from 'firebase-admin/auth';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import {
  aiUsageLogs,
  auditLogs,
  documents,
  exceptions,
  extractionLineItems,
  extractionResults,
  extractions,
  invoiceLines,
  invoices,
  matchResults,
  organizationMembers,
  organizations,
  orgGovernanceSettings,
  processingJobs,
  products,
  users,
  vendors,
} from '../db/schema.ts';
import { createApp } from '../server/createApp.ts';
import { ProcessingJobWorker } from '../server/jobWorker.ts';
import { LocalDevStorageBackend } from '../server/storageService.ts';
import { HardenedExtractionOutcome } from '../server/geminiService.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { DocumentType } from '../types/ap.ts';

const runId = crypto.randomBytes(4).toString('hex');
const adminUid = `worker-admin-${runId}`;
const otherOrgUid = `worker-other-${runId}`;
const VALID_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n%%EOF\n',
  'utf8',
);

const TOKENS: Record<string, DecodedIdToken> = {
  'tok-worker-admin': {
    uid: adminUid,
    email: `${adminUid}@worker.test`,
    name: 'Worker Admin',
  } as unknown as DecodedIdToken,
  'tok-worker-other': {
    uid: otherOrgUid,
    email: `${otherOrgUid}@worker.test`,
    name: 'Other Org Admin',
  } as unknown as DecodedIdToken,
};

const fakeVerifier = async (token: string): Promise<DecodedIdToken> => {
  const user = TOKENS[token];
  if (!user) throw new Error('Invalid token');
  return user;
};

async function withServer<T>(app: Express, fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function uploadPdf(
  baseUrl: string,
  targetOrgId: number,
  token: string,
  pdfBytes: Buffer,
  filename: string,
  extraFields: Record<string, string> = {},
  query = '?mode=async',
) {
  const form = new FormData();
  form.append('documentType', 'invoice');
  for (const [k, v] of Object.entries(extraFields)) {
    form.append(k, v);
  }
  form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), filename);
  const res = await fetch(`${baseUrl}/api/orgs/${targetOrgId}/documents/ingest${query}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = await res.json();
  return { status: res.status, body };
}

function makeSuccessOutcome(invoiceNumber: string): HardenedExtractionOutcome {
  const validated = validateAndReconcileExtraction('invoice', {
    modelUsed: 'deterministic-worker-test',
    vendorName: 'Cascade Pipe & Valve LLC',
    vendorTaxId: '91-4455667',
    vendorAddress: '400 Industrial Way, Seattle WA',
    documentNumber: invoiceNumber,
    poReference: `PO-WK-${runId}`,
    documentDate: '2026-11-20',
    dueDate: '2026-12-20',
    currency: 'USD',
    subtotal: '400.00',
    taxAmount: '32.00',
    shippingAmount: '0.00',
    discountAmount: '0.00',
    totalAmount: '432.00',
    fieldEvidence: {
      vendorName: { rawExcerpt: 'Cascade Pipe & Valve LLC', pageNumber: 1, confidence: 0.99 },
      documentNumber: { rawExcerpt: invoiceNumber, pageNumber: 1, confidence: 0.99 },
      totalAmount: { rawExcerpt: '$432.00', pageNumber: 1, confidence: 0.99 },
    },
    issues: [],
    mathVerified: true,
    lineItems: [
      {
        id: 'li-1',
        lineNumber: 1,
        vendorSku: 'PV-100',
        normalizedSku: 'PV100',
        description: 'Ball Valve 1in Brass',
        quantity: '10',
        rawUom: 'EA',
        normalizedUom: 'EA',
        unitPrice: '40.00',
        lineTotal: '400.00',
        evidence: { rawExcerpt: 'PV-100 10 EA 40.00 400.00', pageNumber: 1, confidence: 0.98 },
        mathStatus: 'exact',
        mathDelta: '0.00',
      },
    ],
  });

  return {
    ...validated,
    usage: {
      model: 'deterministic-worker-test',
      promptTokens: 300,
      outputTokens: 150,
      totalTokens: 450,
      latencyMs: 25,
      attempts: 1,
    },
  };
}

let tempStorageDir = '';
let orgId = 0;
let otherOrgId = 0;

async function cleanupOrg(targetOrgId: number) {
  if (!targetOrgId) return;
  await withOrgRlsContext(targetOrgId, async (tx) => {
    await tx.delete(aiUsageLogs).where(eq(aiUsageLogs.organizationId, targetOrgId));
    await tx.delete(processingJobs).where(eq(processingJobs.organizationId, targetOrgId));
    await tx.delete(exceptions).where(eq(exceptions.organizationId, targetOrgId));
    await tx.delete(matchResults).where(eq(matchResults.organizationId, targetOrgId));
    await tx.delete(invoiceLines).where(eq(invoiceLines.organizationId, targetOrgId));
    await tx.delete(invoices).where(eq(invoices.organizationId, targetOrgId));
    await tx.delete(extractionLineItems).where(eq(extractionLineItems.organizationId, targetOrgId));
    await tx.delete(extractions).where(eq(extractions.organizationId, targetOrgId));
    await tx.delete(extractionResults).where(eq(extractionResults.organizationId, targetOrgId));
    await tx.delete(auditLogs).where(eq(auditLogs.organizationId, targetOrgId));
    await tx.delete(documents).where(eq(documents.organizationId, targetOrgId));
    await tx.delete(products).where(eq(products.organizationId, targetOrgId));
    await tx.delete(vendors).where(eq(vendors.organizationId, targetOrgId));
    await tx.delete(orgGovernanceSettings).where(eq(orgGovernanceSettings.organizationId, targetOrgId));
  }).catch(() => {});
  await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, targetOrgId)).catch(() => {});
  await db.delete(organizations).where(eq(organizations.id, targetOrgId)).catch(() => {});
}

before(async () => {
  tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), `ap-worker-test-${runId}-`));
  await db
    .insert(users)
    .values([
      { uid: adminUid, email: `${adminUid}@worker.test`, displayName: 'Worker Admin' },
      { uid: otherOrgUid, email: `${otherOrgUid}@worker.test`, displayName: 'Other Admin' },
    ])
    .onConflictDoNothing();

  const [o1] = await db
    .insert(organizations)
    .values({ name: `Worker Org ${runId}`, slug: `worker-org-${runId}`, ownerUid: adminUid })
    .returning();
  const [o2] = await db
    .insert(organizations)
    .values({ name: `Worker Other ${runId}`, slug: `worker-other-${runId}`, ownerUid: otherOrgUid })
    .returning();
  orgId = o1.id;
  otherOrgId = o2.id;

  await db.insert(organizationMembers).values([
    { organizationId: orgId, userUid: adminUid, role: 'admin' },
    { organizationId: otherOrgId, userUid: otherOrgUid, role: 'admin' },
  ]);
});

after(async () => {
  await cleanupOrg(orgId);
  await cleanupOrg(otherOrgId);
  await db.delete(users).where(eq(users.uid, adminUid)).catch(() => {});
  await db.delete(users).where(eq(users.uid, otherOrgUid)).catch(() => {});
  if (tempStorageDir) {
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => {});
  }
  await pool.end();
});

test('Async ingestion returns 202 Accepted, processes via background worker, exposes job status, and enforces org isolation', async () => {
  const storage = new LocalDevStorageBackend(tempStorageDir);
  const app = createApp({
    tokenVerifier: fakeVerifier,
    storageBackend: storage,
    extractDocumentFn: async (_buf, _mime, _name, _type: DocumentType) =>
      makeSuccessOutcome(`INV-ASYNC-${runId}`),
    jobRetryBaseDelayMs: 15,
  });

  await withServer(app, async (baseUrl) => {
    const ingestRes = await uploadPdf(baseUrl, orgId, 'tok-worker-admin', VALID_PDF, 'async-inv.pdf');
    assert.equal(ingestRes.status, 202);
    assert.equal(ingestRes.body.processingMode, 'async');
    assert.equal(ingestRes.body.job.status, 'queued');
    const docId = Number(ingestRes.body.document.id);

    const worker = app.locals.jobWorker as ProcessingJobWorker;
    await worker.drain();

    const jobFetch = await fetch(`${baseUrl}/api/orgs/${orgId}/documents/${docId}/job`, {
      headers: { Authorization: 'Bearer tok-worker-admin' },
    });
    const jobBody = await jobFetch.json();
    assert.equal(jobFetch.status, 200);
    assert.equal(jobBody.job.status, 'completed');
    assert.equal(jobBody.job.attemptCount, 1);

    const listFetch = await fetch(`${baseUrl}/api/orgs/${orgId}/jobs`, {
      headers: { Authorization: 'Bearer tok-worker-admin' },
    });
    const listBody = await listFetch.json();
    assert.equal(listFetch.status, 200);
    assert.ok(listBody.jobs.some((j: { documentId: string }) => j.documentId === String(docId)));

    // Cross-org access to job visibility must be denied (403)
    const crossFetch = await fetch(`${baseUrl}/api/orgs/${orgId}/jobs`, {
      headers: { Authorization: 'Bearer tok-worker-other' },
    });
    assert.equal(crossFetch.status, 403);
  });
});

test('Concurrent worker claim prevents duplicate execution and produces zero duplicate invoices', async () => {
  const storage = new LocalDevStorageBackend(tempStorageDir);
  let extractCalls = 0;

  const app = createApp({
    tokenVerifier: fakeVerifier,
    storageBackend: storage,
    extractDocumentFn: async () => {
      extractCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return makeSuccessOutcome(`INV-CONCUR-${runId}`);
    },
    autoRetryOnAsyncFailure: false,
  });

  await withServer(app, async (baseUrl) => {
    const ingestRes = await uploadPdf(
      baseUrl,
      orgId,
      'tok-worker-admin',
      Buffer.concat([VALID_PDF, Buffer.from('\n%concur')]),
      'concur-inv.pdf',
    );
    assert.equal(ingestRes.status, 202);
    const docId = Number(ingestRes.body.document.id);
    const jobId = Number(ingestRes.body.job.id);
    const worker = app.locals.jobWorker as ProcessingJobWorker;

    const dupAttempt = await worker.executeJob({
      organizationId: orgId,
      jobId,
      actorUid: adminUid,
      actorEmail: `${adminUid}@worker.test`,
    });
    await worker.drain();

    assert.equal(extractCalls, 1, 'Extractor must run exactly once even under concurrent worker claims');
    assert.equal(dupAttempt.executed, false);
    assert.ok(
      dupAttempt.skipReason === 'JOB_ALREADY_RUNNING' ||
        dupAttempt.skipReason === 'JOB_ALREADY_COMPLETED',
    );

    const invoiceCount = await withOrgRlsContext(orgId, async (tx) => {
      const rows = await tx.select().from(invoices).where(eq(invoices.documentId, docId));
      return rows.length;
    });
    assert.equal(invoiceCount, 1, 'Exactly 1 invoice row must exist for the document');
  });
});

test('Transient failure retries with backoff and completes with zero duplicate invoices', async () => {
  const storage = new LocalDevStorageBackend(tempStorageDir);
  let attempts = 0;

  const app = createApp({
    tokenVerifier: fakeVerifier,
    storageBackend: storage,
    extractDocumentFn: async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new Error(`Transient upstream 503 failure #${attempts}`);
      }
      return makeSuccessOutcome(`INV-RETRY-${runId}`);
    },
    jobRetryBaseDelayMs: 15,
    autoRetryOnAsyncFailure: true,
  });

  await withServer(app, async (baseUrl) => {
    const ingestRes = await uploadPdf(
      baseUrl,
      orgId,
      'tok-worker-admin',
      Buffer.concat([VALID_PDF, Buffer.from('\n%retry')]),
      'retry-inv.pdf',
      { maxAttempts: '3' },
    );
    assert.equal(ingestRes.status, 202);
    const docId = Number(ingestRes.body.document.id);
    const worker = app.locals.jobWorker as ProcessingJobWorker;
    await worker.drain();

    assert.equal(attempts, 3, 'Worker should succeed on attempt 3 after 2 transient failures');

    const jobFetch = await fetch(`${baseUrl}/api/orgs/${orgId}/documents/${docId}/job`, {
      headers: { Authorization: 'Bearer tok-worker-admin' },
    });
    const jobBody = await jobFetch.json();
    assert.equal(jobFetch.status, 200);
    assert.equal(jobBody.job.status, 'completed');
    assert.equal(jobBody.job.attemptCount, 3);

    const invoiceCount = await withOrgRlsContext(orgId, async (tx) => {
      const rows = await tx.select().from(invoices).where(eq(invoices.documentId, docId));
      return rows.length;
    });
    assert.equal(invoiceCount, 1, 'Retry completion must never create duplicate invoice rows');
  });
});

test('Processing timeout and max-attempts exhaustion transition job to dead_letter with audit log', async () => {
  const storage = new LocalDevStorageBackend(tempStorageDir);

  const app = createApp({
    tokenVerifier: fakeVerifier,
    storageBackend: storage,
    extractDocumentFn: async () => {
      await new Promise((r) => setTimeout(r, 250));
      return makeSuccessOutcome(`INV-SLOW-${runId}`);
    },
    jobTimeoutMs: 80,
    jobRetryBaseDelayMs: 15,
    autoRetryOnAsyncFailure: true,
  });

  await withServer(app, async (baseUrl) => {
    const ingestRes = await uploadPdf(
      baseUrl,
      orgId,
      'tok-worker-admin',
      Buffer.concat([VALID_PDF, Buffer.from('\n%timeout-dlq')]),
      'timeout-dlq.pdf',
      { maxAttempts: '2' },
    );
    assert.equal(ingestRes.status, 202);
    const docId = Number(ingestRes.body.document.id);
    const worker = app.locals.jobWorker as ProcessingJobWorker;
    await worker.drain();

    const jobFetch = await fetch(`${baseUrl}/api/orgs/${orgId}/documents/${docId}/job`, {
      headers: { Authorization: 'Bearer tok-worker-admin' },
    });
    const jobBody = await jobFetch.json();
    assert.equal(jobFetch.status, 200);
    assert.equal(jobBody.job.status, 'dead_letter');
    assert.equal(jobBody.job.attemptCount, 2);
    assert.match(jobBody.job.lastError ?? '', /JOB_PROCESSING_TIMEOUT/);

    // Manual retry on a dead-lettered job must return 409 Conflict
    const retryFetch = await fetch(`${baseUrl}/api/orgs/${orgId}/documents/${docId}/retry`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-worker-admin' },
    });
    const retryBody = await retryFetch.json();
    assert.equal(retryFetch.status, 409);
    assert.equal(retryBody.code, 'JOB_DEAD_LETTERED');

    // Audit trail must record DOCUMENT_PROCESSING_DEAD_LETTERED
    const dlqAuditExists = await withOrgRlsContext(orgId, async (tx) => {
      const rows = await tx.select().from(auditLogs).where(eq(auditLogs.entityId, String(docId)));
      return rows.some((r) => r.action === 'DOCUMENT_PROCESSING_DEAD_LETTERED');
    });
    assert.equal(dlqAuditExists, true);
  });
});

test('Internal Cloud Tasks push endpoint fails closed when WORKER_SHARED_SECRET is unset and enforces timing-safe auth when configured', async () => {
  const storage = new LocalDevStorageBackend(tempStorageDir);
  const app = createApp({
    tokenVerifier: fakeVerifier,
    storageBackend: storage,
    extractDocumentFn: async () => makeSuccessOutcome(`INV-PUSH-${runId}`),
  });

  const prevSecret = process.env.WORKER_SHARED_SECRET;
  try {
    await withServer(app, async (baseUrl) => {
      delete process.env.WORKER_SHARED_SECRET;
      const r1 = await fetch(`${baseUrl}/api/internal/jobs/999999/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ organizationId: orgId }),
      });
      const b1 = await r1.json();
      assert.equal(r1.status, 503);
      assert.equal(b1.code, 'WORKER_SECRET_NOT_CONFIGURED');

      process.env.WORKER_SHARED_SECRET = `secret-${runId}`;
      const r2 = await fetch(`${baseUrl}/api/internal/jobs/999999/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Secret': 'wrong-secret' },
        body: JSON.stringify({ organizationId: orgId }),
      });
      const b2 = await r2.json();
      assert.equal(r2.status, 401);
      assert.equal(b2.code, 'WORKER_AUTH_FAILED');

      const r3 = await fetch(`${baseUrl}/api/internal/jobs/999999/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Secret': `secret-${runId}` },
        body: JSON.stringify({ organizationId: orgId }),
      });
      const b3 = await r3.json();
      assert.equal(r3.status, 404);
      assert.equal(b3.code, 'JOB_NOT_FOUND');
    });
  } finally {
    if (prevSecret === undefined) {
      delete process.env.WORKER_SHARED_SECRET;
    } else {
      process.env.WORKER_SHARED_SECRET = prevSecret;
    }
  }
});
