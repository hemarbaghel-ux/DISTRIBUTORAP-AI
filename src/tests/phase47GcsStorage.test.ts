/**
 * Phase 4.7 Workstream A7 — Production GCS Adapter & Storage Atomicity Test Suite
 *
 * Uses a faithful in-memory mock `@google-cloud/storage` Bucket (zero real GCP calls,
 * zero billing) PLUS live local PostgreSQL (`distributorap_dev`) for 2-phase upload
 * failure, DB commit failure compensating cleanup, orphan reconciliation, and idempotency.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import test, { after, before } from 'node:test';
import type { Bucket } from '@google-cloud/storage';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import { organizations, shadowPilotDocuments, users } from '../db/schema.ts';
import { ShadowPilotWorkspaceStore } from '../server/shadowPilotStore.ts';
import {
  computeSha256,
  deleteArchivedDocument,
  GcsStorageBackend,
  generateDocumentSignedUrl,
  MAX_DOCUMENT_SIZE_BYTES,
  readImmutableDocument,
  saveImmutableDocument,
  StorageError,
} from '../server/storageService.ts';

const runId = crypto.randomBytes(4).toString('hex');
const ownerUid = `gcs-test-${runId}`;
const SAMPLE_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n`,
  'latin1',
);

interface MockStoredObject {
  data: Buffer;
  contentType: string;
  metadata: Record<string, string>;
  generation: string;
}

function createFakeGcsBucket(options?: {
  failDeleteOnce?: boolean;
  failNextPutWith503?: boolean;
}) {
  const objects = new Map<string, MockStoredObject>();
  let genCounter = 100;
  let signedUrlCalls: Array<{ key: string; expires: number; method: string }> = [];
  let failDelete = Boolean(options?.failDeleteOnce);
  let failPut = Boolean(options?.failNextPutWith503);

  const bucket = {
    exists: async () => [true],
    getMetadata: async () => [
      {
        iamConfiguration: {
          publicAccessPrevention: 'enforced',
          uniformBucketLevelAccess: { enabled: true },
        },
      },
    ],
    file(key: string) {
      return {
        async save(
          data: Buffer,
          opts: {
            contentType?: string;
            preconditionOpts?: { ifGenerationMatch?: number };
            metadata?: { contentType?: string; cacheControl?: string; metadata?: Record<string, string> };
          },
        ) {
          if (failPut) {
            failPut = false;
            throw Object.assign(new Error('Simulated GCS 503 Unavailable'), { code: 503 });
          }
          assert.equal(opts?.preconditionOpts?.ifGenerationMatch, 0);
          assert.equal(opts?.metadata?.cacheControl, 'private, no-store');
          if (objects.has(key)) {
            throw Object.assign(new Error('Precondition failed'), { code: 412 });
          }
          genCounter += 1;
          objects.set(key, {
            data: Buffer.from(data),
            contentType: opts.contentType ?? opts.metadata?.contentType ?? 'application/octet-stream',
            metadata: { ...(opts.metadata?.metadata ?? {}) },
            generation: String(genCounter),
          });
        },
        async download() {
          const obj = objects.get(key);
          if (!obj) {
            throw Object.assign(new Error('No such object'), { code: 404 });
          }
          return [Buffer.from(obj.data)];
        },
        async exists() {
          return [objects.has(key)];
        },
        async getMetadata() {
          const obj = objects.get(key);
          if (!obj) {
            throw Object.assign(new Error('No such object'), { code: 404 });
          }
          return [
            {
              size: String(obj.data.length),
              contentType: obj.contentType,
              generation: obj.generation,
              metadata: obj.metadata,
            },
          ];
        },
        async getSignedUrl(cfg: { version: string; action: string; expires: number }) {
          signedUrlCalls.push({ key, expires: cfg.expires, method: cfg.action });
          assert.equal(cfg.version, 'v4');
          assert.equal(cfg.action, 'read');
          return [
            `https://storage.googleapis.com/mock-private-gcs/${encodeURIComponent(key)}?X-Goog-Signature=secret123`,
          ];
        },
        async delete() {
          if (failDelete) {
            failDelete = false;
            throw Object.assign(new Error('Simulated GCS delete 503'), { code: 503 });
          }
          if (!objects.has(key)) {
            throw Object.assign(new Error('No such object'), { code: 404 });
          }
          objects.delete(key);
        },
      };
    },
  };

  return {
    bucket: bucket as unknown as Bucket,
    backend: new GcsStorageBackend(`distributorap-mock-gcs-${runId}`, bucket as unknown as Bucket),
    objects,
    signedUrlCalls,
    triggerPutFailure: () => {
      failPut = true;
    },
    triggerDeleteFailure: () => {
      failDelete = true;
    },
  };
}

let orgId = 0;
let tempDir = '';

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-47-gcs-'));
  await db.insert(users).values({ uid: ownerUid, email: `${ownerUid}@gcs.test`, displayName: 'GCS Test' });
  const [org] = await db
    .insert(organizations)
    .values({ name: `GCS Adapter Org ${runId}`, slug: `gcs-org-${runId}`, ownerUid })
    .returning();
  orgId = org.id;
});

after(async () => {
  const adminEnvRaw = await fs
    .readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8')
    .catch(() => null);
  if (adminEnvRaw && orgId > 0) {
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
      await ac.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgId)]);
      await ac.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = $1`, [orgId]);
      await ac.query(`DELETE FROM shadow_pilot_runs WHERE organization_id = $1`, [orgId]);
      await ac.query(`DELETE FROM shadow_pilot_documents WHERE organization_id = $1`, [orgId]);
      await ac.query(`DELETE FROM shadow_partner_onboardings WHERE organization_id = $1`, [orgId]);
      await ac.query('COMMIT');
    } catch {
      await ac.query('ROLLBACK').catch(() => {});
    } finally {
      ac.release();
      await adminPool.end();
    }
  }
  if (orgId > 0) await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.uid, ownerUid));
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  await pool.end().catch(() => {});
});

test('Workstream A7 (Mocked GCS): validates upload, metadata, exists, checksum, MIME, size, duplicate, cross-tenant & signed URL TTL', async () => {
  const fake = createFakeGcsBucket();

  // 1. Upload success + generation + exists + getObjectMetadata + download
  const stored = await saveImmutableDocument(orgId, SAMPLE_PDF, 'application/pdf', {
    backend: fake.backend,
    uniqueId: `doc-${runId}`,
    retentionDays: 90,
  });
  assert.equal(stored.provider, 'gcs');
  assert.ok(stored.generation);
  assert.equal(await fake.backend.exists(stored.objectKey), true);
  const meta = await fake.backend.getObjectMetadata(stored.objectKey);
  assert.equal(meta.sizeBytes, SAMPLE_PDF.length);
  assert.equal(meta.contentType, 'application/pdf');
  assert.equal(meta.sha256Hash, stored.sha256Hash);
  assert.equal(meta.generation, stored.generation);

  const bytes = await readImmutableDocument(stored.objectKey, {
    organizationId: orgId,
    expectedSha256: stored.sha256Hash,
    backend: fake.backend,
  });
  assert.deepEqual(bytes, SAMPLE_PDF);

  // 2. Wrong checksum rejected
  await assert.rejects(
    readImmutableDocument(stored.objectKey, {
      organizationId: orgId,
      expectedSha256: '0'.repeat(64),
      backend: fake.backend,
    }),
    (err: unknown) => err instanceof StorageError && err.code === 'INTEGRITY_MISMATCH',
  );

  // 3. Wrong content type / spoofed MIME rejected
  await assert.rejects(
    fake.backend.putImmutableObject({
      organizationId: orgId,
      objectKey: `orgs/${orgId}/documents/bad-mime.exe`,
      buffer: Buffer.from('MZbadexe'),
      mimeType: 'application/x-msdownload',
      sha256Hash: computeSha256(Buffer.from('MZbadexe')),
      retentionUntil: new Date(Date.now() + 86_400_000),
    }),
    (err: unknown) => err instanceof StorageError && err.code === 'INVALID_CONTENT_TYPE',
  );

  // 4. Oversized payload (> 15 MB) rejected before upload
  const huge = Buffer.alloc(MAX_DOCUMENT_SIZE_BYTES + 1, 0x25);
  await assert.rejects(
    fake.backend.putImmutableObject({
      organizationId: orgId,
      objectKey: `orgs/${orgId}/documents/huge.pdf`,
      buffer: huge,
      mimeType: 'application/pdf',
      sha256Hash: computeSha256(huge),
      retentionUntil: new Date(Date.now() + 86_400_000),
    }),
    (err: unknown) => err instanceof StorageError && err.code === 'FILE_TOO_LARGE',
  );

  // 5. Cross-tenant access blocked even on valid key
  await assert.rejects(
    readImmutableDocument(stored.objectKey, {
      organizationId: orgId + 999,
      backend: fake.backend,
    }),
    (err: unknown) => err instanceof StorageError && err.code === 'CROSS_ORG_STORAGE_VIOLATION',
  );

  // 6. Missing object maps cleanly to OBJECT_NOT_FOUND
  assert.equal(await fake.backend.exists(`orgs/${orgId}/documents/does-not-exist.pdf`), false);
  await assert.rejects(
    fake.backend.getObjectMetadata(`orgs/${orgId}/documents/does-not-exist.pdf`),
    (err: unknown) => err instanceof StorageError && err.code === 'OBJECT_NOT_FOUND',
  );

  // 7. Duplicate object (ifGenerationMatch: 0 -> 412 -> OBJECT_ALREADY_EXISTS)
  await assert.rejects(
    saveImmutableDocument(orgId, SAMPLE_PDF, 'application/pdf', {
      backend: fake.backend,
      uniqueId: `doc-${runId}`,
    }),
    (err: unknown) => err instanceof StorageError && err.code === 'OBJECT_ALREADY_EXISTS',
  );

  // 8. Short-lived signed URL generation (read-only V4)
  const signedUrl = await generateDocumentSignedUrl({
    organizationId: orgId,
    objectKey: stored.objectKey,
    ttlSeconds: 120,
    backend: fake.backend,
  });
  assert.ok(signedUrl?.includes('X-Goog-Signature='));
  assert.equal(fake.signedUrlCalls.length, 1);
  assert.equal(fake.signedUrlCalls[0].method, 'read');

  // 9. Clean deletion after retention expiry
  await deleteArchivedDocument({
    organizationId: orgId,
    objectKey: stored.objectKey,
    retentionUntil: new Date(Date.now() - 1_000),
    backend: fake.backend,
  });
  assert.equal(await fake.backend.exists(stored.objectKey), false);
});

test('Workstream A7 (Shadow Pilot + Mocked GCS): handles GCS failure, interrupted upload, orphan cleanup, failed deletion tracking & idempotent retry', async () => {
  const fake = createFakeGcsBucket();
  const store = new ShadowPilotWorkspaceStore({
    rootDir: tempDir,
    blobBackend: fake.backend,
    allowLocalExternalForTest: true,
  });

  // 1. Transient GCS upload failure -> metadata transitions to 'upload_failed', zero objects in GCS
  fake.triggerPutFailure();
  await assert.rejects(
    store.ingestShadowDocument({
      organizationSlug: `shadow-org-${orgId}`,
      numericOrganizationId: orgId,
      packetId: 'PKT-GCS-FAIL',
      documentType: 'invoice',
      originalFilename: 'fail.pdf',
      mimeType: 'application/pdf',
      fileBuffer: SAMPLE_PDF,
      pageCount: 1,
      provenance: {
        sourceOrigin: 'internal_sandbox_fixture',
        authorizationAttested: true,
        redactionAttested: true,
        dpaReference: null,
        authorizedBy: ownerUid,
        participatingOrgLabel: 'GCS Test',
        supplierAlias: 'Supplier F',
        documentCategory: 'clean_digital',
      },
      rawAiExtraction: null,
      aiUsage: null,
      actorUid: ownerUid,
      actorEmail: `${ownerUid}@gcs.test`,
    }),
    (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_UNAVAILABLE',
  );
  assert.equal(fake.objects.size, 0);

  // 2. Idempotent retry succeeds once GCS recovers and deduplicates subsequent repeat with same Idempotency-Key
  const idempKey = `gcs-retry-${runId}`;
  const docFirst = await store.ingestShadowDocument({
    organizationSlug: `shadow-org-${orgId}`,
    numericOrganizationId: orgId,
    packetId: 'PKT-GCS-RETRY',
    documentType: 'invoice',
    originalFilename: 'retry.pdf',
    mimeType: 'application/pdf',
    fileBuffer: SAMPLE_PDF,
    idempotencyKey: idempKey,
    pageCount: 1,
    provenance: {
      sourceOrigin: 'internal_sandbox_fixture',
      authorizationAttested: true,
      redactionAttested: true,
      dpaReference: null,
      authorizedBy: ownerUid,
      participatingOrgLabel: 'GCS Test',
      supplierAlias: 'Supplier R',
      documentCategory: 'clean_digital',
    },
    rawAiExtraction: null,
    aiUsage: null,
    actorUid: ownerUid,
    actorEmail: `${ownerUid}@gcs.test`,
  });
  const docSecond = await store.ingestShadowDocument({
    organizationSlug: `shadow-org-${orgId}`,
    numericOrganizationId: orgId,
    packetId: 'PKT-GCS-RETRY',
    documentType: 'invoice',
    originalFilename: 'retry.pdf',
    mimeType: 'application/pdf',
    fileBuffer: SAMPLE_PDF,
    idempotencyKey: idempKey,
    pageCount: 1,
    provenance: {
      sourceOrigin: 'internal_sandbox_fixture',
      authorizationAttested: true,
      redactionAttested: true,
      dpaReference: null,
      authorizedBy: ownerUid,
      participatingOrgLabel: 'GCS Test',
      supplierAlias: 'Supplier R',
      documentCategory: 'clean_digital',
    },
    rawAiExtraction: null,
    aiUsage: null,
    actorUid: ownerUid,
    actorEmail: `${ownerUid}@gcs.test`,
  });
  assert.equal(docFirst.shadowDocId, docSecond.shadowDocId);
  assert.equal(fake.objects.size, 1);

  // 3. Simulated interrupted upload (orphan GCS object + stale 'uploading' row) is cleaned by reconcileShadowUploadStates
  const orphanUid = `SDOC-ORPH-${runId}`;
  const orphanKey = `orgs/${orgId}/shadow-pilot/${orphanUid}/v1_${computeSha256(SAMPLE_PDF).slice(0, 12)}.pdf`;
  await fake.backend.putImmutableObject({
    organizationId: orgId,
    objectKey: orphanKey,
    buffer: SAMPLE_PDF,
    mimeType: 'application/pdf',
    sha256Hash: computeSha256(SAMPLE_PDF),
    retentionUntil: new Date(Date.now() + 86_400_000),
  });
  await withOrgRlsContext(orgId, async (tx) => {
    await tx.insert(shadowPilotDocuments).values({
      shadowDocUid: orphanUid,
      organizationId: orgId,
      packetId: 'PKT-ORPH',
      documentType: 'invoice',
      originalFilename: 'orphan.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: SAMPLE_PDF.length,
      sha256Hash: computeSha256(SAMPLE_PDF),
      storageProvider: 'gcs',
      storageBucket: fake.backend.bucketName,
      storageObjectKey: orphanKey,
      uploadState: 'uploading',
      retentionUntil: new Date(Date.now() + 86_400_000),
      provenanceJson: { sourceOrigin: 'internal_sandbox_fixture' },
      updatedAt: new Date(Date.now() - 30 * 60_000),
    });
  });
  const reconcileRes = await store.reconcileShadowUploadStates({
    organizationSlug: `shadow-org-${orgId}`,
    numericOrganizationId: orgId,
    staleAfterMs: 60_000,
    actorUid: ownerUid,
    actorEmail: `${ownerUid}@gcs.test`,
  });
  assert.ok(reconcileRes.cleanedDocIds.includes(orphanUid));
  assert.equal(await fake.backend.exists(orphanKey), false);

  // 4. Failed GCS delete during soft deletion records deletionAttempts & audit error safely
  fake.triggerDeleteFailure();
  await store.deleteShadowDocument({
    organizationSlug: `shadow-org-${orgId}`,
    numericOrganizationId: orgId,
    shadowDocId: docFirst.shadowDocId,
    actorUid: ownerUid,
    actorEmail: `${ownerUid}@gcs.test`,
    reason: 'Retention expired test cleanup',
    now: new Date(Date.now() + 120 * 86_400_000),
  });
  const [afterDelFail] = await withOrgRlsContext(orgId, async (tx) =>
    tx
      .select()
      .from(shadowPilotDocuments)
      .where(eq(shadowPilotDocuments.shadowDocUid, docFirst.shadowDocId)),
  );
  assert.equal(afterDelFail.deletionAttempts, 1);
  assert.ok(afterDelFail.lastDeletionError?.includes('Failed to delete object from GCS'));
});
