import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Bucket } from '@google-cloud/storage';
import {
  assertStorageKeyBelongsToOrg,
  buildOrgScopedObjectKey,
  computeSha256,
  createConfiguredStorageBackend,
  deleteArchivedDocument,
  GcsStorageBackend,
  generateDocumentSignedUrl,
  LocalDevStorageBackend,
  readImmutableDocument,
  saveImmutableDocument,
  StorageError,
} from '../server/storageService.ts';

const SAMPLE_PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n%%EOF\n',
  'latin1',
);

test('buildOrgScopedObjectKey builds strict org-prefixed immutable paths', () => {
  const hash = computeSha256(SAMPLE_PDF);
  const key = buildOrgScopedObjectKey(42, hash, 'application/pdf', 'doc-abc');
  assert.match(key, /^orgs\/42\/documents\/\d{4}\/\d{2}\/doc-abc_[a-f0-9]{12}\.pdf$/);
});

test('assertStorageKeyBelongsToOrg blocks cross-tenant prefixes and path traversal', () => {
  assert.doesNotThrow(() =>
    assertStorageKeyBelongsToOrg('orgs/10/documents/2026/11/abc.pdf', 10),
  );
  assert.throws(
    () => assertStorageKeyBelongsToOrg('orgs/11/documents/2026/11/abc.pdf', 10),
    (err: unknown) => err instanceof StorageError && err.code === 'CROSS_ORG_STORAGE_VIOLATION',
  );
  assert.throws(
    () => assertStorageKeyBelongsToOrg('orgs/10/../11/documents/abc.pdf', 10),
    (err: unknown) => err instanceof StorageError && err.code === 'CROSS_ORG_STORAGE_VIOLATION',
  );
});

test('LocalDevStorageBackend enforces upload, SHA-256 verification, immutability, retention lock, and missing/tampered errors', async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-storage-test-'));
  const backend = new LocalDevStorageBackend(tempRoot);

  try {
    // Upload
    const stored = await saveImmutableDocument(7, SAMPLE_PDF, 'application/pdf', {
      backend,
      uniqueId: 'fixed-id-1',
      retentionDays: 365,
    });
    assert.equal(stored.provider, 'local_dev');
    assert.ok(stored.objectKey.startsWith('orgs/7/documents/'));

    // Download & integrity check
    const bytes = await readImmutableDocument(stored.objectKey, {
      organizationId: 7,
      expectedSha256: stored.sha256Hash,
      backend,
    });
    assert.deepEqual(bytes, SAMPLE_PDF);

    // Cross-org read blocked
    await assert.rejects(
      () => readImmutableDocument(stored.objectKey, { organizationId: 8, backend }),
      (err: unknown) => err instanceof StorageError && err.code === 'CROSS_ORG_STORAGE_VIOLATION',
    );

    // Non-overwrite immutability enforced
    await assert.rejects(
      () =>
        saveImmutableDocument(7, SAMPLE_PDF, 'application/pdf', {
          backend,
          uniqueId: 'fixed-id-1',
        }),
      (err: unknown) => err instanceof StorageError && err.code === 'OBJECT_ALREADY_EXISTS',
    );

    // Missing object returns OBJECT_NOT_FOUND
    await assert.rejects(
      () =>
        readImmutableDocument('orgs/7/documents/2026/11/missing_000000000000.pdf', {
          organizationId: 7,
          backend,
        }),
      (err: unknown) => err instanceof StorageError && err.code === 'OBJECT_NOT_FOUND',
    );

    // Retention policy blocks premature deletion
    await assert.rejects(
      () =>
        deleteArchivedDocument({
          organizationId: 7,
          objectKey: stored.objectKey,
          retentionUntil: stored.retentionUntil,
          backend,
        }),
      (err: unknown) => err instanceof StorageError && err.code === 'RETENTION_LOCKED',
    );

    // Tampered file triggers INTEGRITY_MISMATCH
    const tamperedPath = path.join(tempRoot, stored.objectKey);
    await fs.writeFile(tamperedPath, Buffer.from('%PDF-1.4\nTAMPERED\n%%EOF'));
    await assert.rejects(
      () =>
        readImmutableDocument(stored.objectKey, {
          organizationId: 7,
          expectedSha256: stored.sha256Hash,
          backend,
        }),
      (err: unknown) => err instanceof StorageError && err.code === 'INTEGRITY_MISMATCH',
    );

    // Expired retention allows clean deletion
    await deleteArchivedDocument({
      organizationId: 7,
      objectKey: stored.objectKey,
      retentionUntil: new Date(Date.now() - 10_000),
      backend,
    });
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

test('GcsStorageBackend enforces private org paths, ifGenerationMatch: 0, V4 signed URLs, and GCS error mapping', async () => {
  const objects = new Map<string, { data: Buffer; metadata: Record<string, unknown> }>();
  let failNextWith500 = false;

  const mockBucket = {
    file(key: string) {
      return {
        async save(data: Buffer, opts: { preconditionOpts?: { ifGenerationMatch?: number }; metadata?: Record<string, unknown> }) {
          if (failNextWith500) {
            failNextWith500 = false;
            const err = Object.assign(new Error('GCS backend transient failure'), { code: 500 });
            throw err;
          }
          assert.equal(opts.preconditionOpts?.ifGenerationMatch, 0);
          assert.equal(opts.metadata?.cacheControl, 'private, no-store');
          if (objects.has(key)) {
            throw Object.assign(new Error('Precondition failed'), { code: 412 });
          }
          objects.set(key, { data: Buffer.from(data), metadata: opts.metadata ?? {} });
        },
        async getMetadata() {
          return [{ generation: '1700000001' }];
        },
        async download() {
          const hit = objects.get(key);
          if (!hit) {
            throw Object.assign(new Error('No such object'), { code: 404 });
          }
          return [hit.data];
        },
        async getSignedUrl(cfg: { version: string; action: string; expires: number }) {
          assert.equal(cfg.version, 'v4');
          assert.equal(cfg.action, 'read');
          assert.ok(cfg.expires > Date.now());
          return [`https://storage.googleapis.com/private-ap-bucket/${encodeURIComponent(key)}?X-Goog-Signature=test`];
        },
        async delete() {
          if (!objects.delete(key)) {
            throw Object.assign(new Error('No such object'), { code: 404 });
          }
        },
      };
    },
    async exists() {
      return [true];
    },
    async getMetadata() {
      return [
        {
          iamConfiguration: {
            publicAccessPrevention: 'enforced',
            uniformBucketLevelAccess: { enabled: true },
          },
        },
      ];
    },
  } as unknown as Bucket;

  const gcs = new GcsStorageBackend('private-ap-bucket', mockBucket);

  const stored = await saveImmutableDocument(99, SAMPLE_PDF, 'application/pdf', {
    backend: gcs,
    uniqueId: 'gcs-immutable-1',
  });
  assert.equal(stored.provider, 'gcs');
  assert.equal(stored.bucket, 'private-ap-bucket');
  assert.equal(stored.generation, '1700000001');
  assert.ok(stored.objectKey.startsWith('orgs/99/documents/'));

  // Non-overwrite 412 -> OBJECT_ALREADY_EXISTS
  await assert.rejects(
    () =>
      saveImmutableDocument(99, SAMPLE_PDF, 'application/pdf', {
        backend: gcs,
        uniqueId: 'gcs-immutable-1',
      }),
    (err: unknown) => err instanceof StorageError && err.code === 'OBJECT_ALREADY_EXISTS',
  );

  // Download + SHA-256 verification
  const downloaded = await readImmutableDocument(stored.objectKey, {
    organizationId: 99,
    expectedSha256: stored.sha256Hash,
    backend: gcs,
  });
  assert.deepEqual(downloaded, SAMPLE_PDF);

  // V4 short-lived signed URL
  const signedUrl = await generateDocumentSignedUrl({
    organizationId: 99,
    objectKey: stored.objectKey,
    ttlSeconds: 180,
    backend: gcs,
  });
  assert.ok(signedUrl?.startsWith('https://storage.googleapis.com/private-ap-bucket/'));

  // Missing GCS object -> OBJECT_NOT_FOUND
  await assert.rejects(
    () =>
      readImmutableDocument('orgs/99/documents/2026/11/missing_123456789012.pdf', {
        organizationId: 99,
        backend: gcs,
      }),
    (err: unknown) => err instanceof StorageError && err.code === 'OBJECT_NOT_FOUND',
  );

  // Storage failure -> STORAGE_UNAVAILABLE
  failNextWith500 = true;
  await assert.rejects(
    () => saveImmutableDocument(99, SAMPLE_PDF, 'application/pdf', { backend: gcs }),
    (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_UNAVAILABLE',
  );

  // Health check reports PAP + UBLA
  const health = await gcs.healthCheck();
  assert.equal(health.ok, true);
  assert.match(health.detail ?? '', /publicAccessPrevention=enforced/);
});

test('createConfiguredStorageBackend refuses local fallback in production even if ALLOW_LOCAL_STORAGE_FALLBACK is true', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevBucket = process.env.GCS_BUCKET_NAME;
  const prevAllow = process.env.ALLOW_LOCAL_STORAGE_FALLBACK;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.GCS_BUCKET_NAME;
    delete process.env.ALLOW_LOCAL_STORAGE_FALLBACK;

    assert.throws(
      () => createConfiguredStorageBackend(),
      (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
    );

    process.env.ALLOW_LOCAL_STORAGE_FALLBACK = 'true';
    assert.throws(
      () => createConfiguredStorageBackend(),
      (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevBucket !== undefined) process.env.GCS_BUCKET_NAME = prevBucket;
    else delete process.env.GCS_BUCKET_NAME;
    if (prevAllow !== undefined) process.env.ALLOW_LOCAL_STORAGE_FALLBACK = prevAllow;
    else delete process.env.ALLOW_LOCAL_STORAGE_FALLBACK;
  }
});
