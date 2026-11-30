import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Bucket, Storage } from '@google-cloud/storage';
import {
  isAllowedDocumentMime,
  MAX_DOCUMENT_SIZE_BYTES,
  validateFileMagicBytes,
} from './documentSecurity.ts';
import { logEvent } from './logger.ts';

export { isAllowedDocumentMime, MAX_DOCUMENT_SIZE_BYTES, validateFileMagicBytes };

const STORAGE_ROOT = path.resolve(process.cwd(), 'workspace', 'storage');
const DEFAULT_RETENTION_DAYS = Number(process.env.DOCUMENT_RETENTION_DAYS || 2555); // 7 years AP retention

const ALLOWED_MIME_TO_EXT: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
};

export type StorageErrorCode =
  | 'STORAGE_UNAVAILABLE'
  | 'OBJECT_NOT_FOUND'
  | 'OBJECT_ALREADY_EXISTS'
  | 'INTEGRITY_MISMATCH'
  | 'RETENTION_LOCKED'
  | 'CROSS_ORG_STORAGE_VIOLATION'
  | 'INVALID_STORAGE_KEY'
  | 'INVALID_CONTENT_TYPE'
  | 'FILE_TOO_LARGE'
  | 'STORAGE_CONFIG_ERROR';

export interface StorageObjectMetadata {
  sizeBytes: number | null;
  contentType: string | null;
  sha256Hash: string | null;
  retentionUntil: string | null;
  generation: string | null;
}

function validateImmutableUploadInputs(params: {
  organizationId: number;
  objectKey: string;
  buffer: Buffer;
  mimeType: string;
  sha256Hash: string;
  expectedSizeBytes?: number;
}): void {
  assertStorageKeyBelongsToOrg(params.objectKey, params.organizationId);
  const normalizedMime = params.mimeType.toLowerCase();
  if (!ALLOWED_MIME_TO_EXT[normalizedMime] || !isAllowedDocumentMime(normalizedMime)) {
    throw new StorageError('INVALID_CONTENT_TYPE', `Unsupported document MIME type: ${params.mimeType}`);
  }
  if (!params.buffer || params.buffer.length === 0) {
    throw new StorageError('FILE_TOO_LARGE', 'Cannot store empty 0-byte object.');
  }
  if (params.buffer.length > MAX_DOCUMENT_SIZE_BYTES) {
    throw new StorageError(
      'FILE_TOO_LARGE',
      `Object size (${params.buffer.length} bytes) exceeds 15 MB maximum limit.`,
    );
  }
  if (
    params.expectedSizeBytes !== undefined &&
    params.buffer.length !== params.expectedSizeBytes
  ) {
    throw new StorageError(
      'INTEGRITY_MISMATCH',
      `Object size (${params.buffer.length}) does not match expected size (${params.expectedSizeBytes}).`,
    );
  }
  const computed = computeSha256(params.buffer);
  if (computed.toLowerCase() !== params.sha256Hash.trim().toLowerCase()) {
    throw new StorageError(
      'INTEGRITY_MISMATCH',
      `Uploaded payload SHA-256 (${computed}) does not match expected SHA-256 (${params.sha256Hash}).`,
    );
  }
  const sig = validateFileMagicBytes(params.buffer, normalizedMime);
  if (!sig.valid) {
    throw new StorageError('INVALID_CONTENT_TYPE', sig.reason ?? 'Invalid file signature.');
  }
}

export class StorageError extends Error {
  readonly code: StorageErrorCode;

  constructor(code: StorageErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'StorageError';
    this.code = code;
  }
}

export interface StoredDocumentArtifact {
  provider: 'gcs' | 'local_dev';
  bucket: string | null;
  objectKey: string;
  /** Alias preserved for backwards compatibility with existing callers */
  relativePath: string;
  sha256Hash: string;
  generation: string | null;
  retentionUntil: Date;
}

export interface StorageBackend {
  readonly provider: 'gcs' | 'local_dev';
  readonly bucketName: string | null;
  putImmutableObject(params: {
    organizationId: number;
    objectKey: string;
    buffer: Buffer;
    mimeType: string;
    sha256Hash: string;
    retentionUntil: Date;
    expectedSizeBytes?: number;
  }): Promise<{ generation: string | null }>;
  getObjectBytes(objectKey: string): Promise<Buffer>;
  exists(objectKey: string): Promise<boolean>;
  getObjectMetadata(objectKey: string): Promise<StorageObjectMetadata>;
  getSignedReadUrl(objectKey: string, ttlSeconds: number): Promise<string | null>;
  deleteObject(objectKey: string): Promise<void>;
  healthCheck(): Promise<{ ok: boolean; provider: 'gcs' | 'local_dev'; bucket: string | null; detail?: string }>;
}

export function computeSha256(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function buildOrgScopedObjectKey(
  organizationId: number,
  sha256Hash: string,
  mimeType: string,
  uniqueId?: string,
): string {
  const safeOrgId = String(organizationId).replace(/[^0-9]/g, '');
  if (!safeOrgId || Number(safeOrgId) <= 0) {
    throw new StorageError('INVALID_STORAGE_KEY', 'Invalid organization ID for storage path.');
  }
  const ext = ALLOWED_MIME_TO_EXT[mimeType.toLowerCase()];
  if (!ext) {
    throw new StorageError('INVALID_STORAGE_KEY', `Unsupported MIME type: ${mimeType}`);
  }
  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const token = (uniqueId ?? crypto.randomUUID()).replace(/[^a-zA-Z0-9-]/g, '');
  return `orgs/${safeOrgId}/documents/${yyyy}/${mm}/${token}_${sha256Hash.slice(0, 12)}.${ext}`;
}

/**
 * Enforces strict organization prefix ownership on every object key read or delete,
 * preventing cross-tenant object key confusion or path traversal.
 */
export function assertStorageKeyBelongsToOrg(objectKey: string, organizationId: number): void {
  const normalized = objectKey.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.includes('..') || normalized.includes('\0')) {
    throw new StorageError(
      'CROSS_ORG_STORAGE_VIOLATION',
      'Invalid storage key: path traversal sequences are forbidden.',
    );
  }
  const safeOrgId = String(organizationId).replace(/[^0-9]/g, '');
  const expectedPrefixes = [`orgs/${safeOrgId}/`, `organizations/${safeOrgId}/`];
  if (!expectedPrefixes.some((p) => normalized.startsWith(p))) {
    throw new StorageError(
      'CROSS_ORG_STORAGE_VIOLATION',
      `Storage access denied: object key does not belong to organization ${safeOrgId}.`,
    );
  }
}

/**
 * Production Google Cloud Storage backend using Application Default Credentials (IAM / Cloud Run service identity).
 * Enforces private object upload, non-overwrite preconditions (ifGenerationMatch: 0),
 * SHA-256 metadata, and V4 short-lived signed URLs.
 */
export class GcsStorageBackend implements StorageBackend {
  readonly provider = 'gcs' as const;
  readonly bucketName: string;
  private readonly bucket: Bucket;

  constructor(bucketName: string, injectedBucket?: Bucket) {
    if (!bucketName || !bucketName.trim()) {
      throw new StorageError(
        'STORAGE_CONFIG_ERROR',
        'GCS_BUCKET_NAME is required for Google Cloud Storage backend.',
      );
    }
    this.bucketName = bucketName.trim();
    if (injectedBucket) {
      this.bucket = injectedBucket;
    } else {
      const storage = new Storage();
      this.bucket = storage.bucket(this.bucketName);
    }
  }

  async putImmutableObject(params: {
    organizationId: number;
    objectKey: string;
    buffer: Buffer;
    mimeType: string;
    sha256Hash: string;
    retentionUntil: Date;
    expectedSizeBytes?: number;
  }): Promise<{ generation: string | null }> {
    validateImmutableUploadInputs(params);
    const file = this.bucket.file(params.objectKey);
    try {
      await file.save(params.buffer, {
        resumable: false,
        contentType: params.mimeType,
        preconditionOpts: { ifGenerationMatch: 0 },
        metadata: {
          contentType: params.mimeType,
          cacheControl: 'private, no-store',
          metadata: {
            organizationId: String(params.organizationId),
            sha256: params.sha256Hash,
            retentionUntil: params.retentionUntil.toISOString(),
            immutable: 'true',
          },
        },
      });
      const [meta] = await file.getMetadata().catch(() => [{ generation: null }]);
      return { generation: meta?.generation ? String(meta.generation) : null };
    } catch (error: unknown) {
      const code = (error as { code?: number })?.code;
      if (code === 412) {
        throw new StorageError(
          'OBJECT_ALREADY_EXISTS',
          'Refused to overwrite existing immutable archived document in GCS.',
          { cause: error },
        );
      }
      logEvent('alert', 'gcs_upload_failed', {
        organizationId: params.organizationId,
        errorCode: String(code ?? 'UNKNOWN'),
        message: error instanceof Error ? error.message : 'GCS upload failed',
        metadata: { bucket: this.bucketName, objectKey: params.objectKey },
      });
      throw new StorageError(
        'STORAGE_UNAVAILABLE',
        'Failed to archive document in Google Cloud Storage.',
        { cause: error },
      );
    }
  }

  async getObjectBytes(objectKey: string): Promise<Buffer> {
    const file = this.bucket.file(objectKey);
    try {
      const [bytes] = await file.download();
      return bytes;
    } catch (error: unknown) {
      const code = (error as { code?: number })?.code;
      if (code === 404) {
        throw new StorageError(
          'OBJECT_NOT_FOUND',
          'Archived source document could not be found in Google Cloud Storage.',
          { cause: error },
        );
      }
      logEvent('error', 'gcs_download_failed', {
        errorCode: String(code ?? 'UNKNOWN'),
        message: error instanceof Error ? error.message : 'GCS download failed',
        metadata: { bucket: this.bucketName, objectKey },
      });
      throw new StorageError(
        'STORAGE_UNAVAILABLE',
        'Failed to download document from Google Cloud Storage.',
        { cause: error },
      );
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    const file = this.bucket.file(objectKey);
    try {
      const [found] = await file.exists();
      return Boolean(found);
    } catch {
      return false;
    }
  }

  async getObjectMetadata(objectKey: string): Promise<StorageObjectMetadata> {
    const file = this.bucket.file(objectKey);
    try {
      const [meta] = await file.getMetadata();
      const customMeta = (meta?.metadata ?? {}) as Record<string, string | undefined>;
      const parsedSize = meta?.size !== undefined ? Number(meta.size) : null;
      return {
        sizeBytes: parsedSize !== null && Number.isFinite(parsedSize) ? parsedSize : null,
        contentType: meta?.contentType ?? null,
        sha256Hash: customMeta.sha256 ?? null,
        retentionUntil: customMeta.retentionUntil ?? null,
        generation: meta?.generation ? String(meta.generation) : null,
      };
    } catch (error: unknown) {
      const code = (error as { code?: number })?.code;
      if (code === 404) {
        throw new StorageError('OBJECT_NOT_FOUND', 'Object metadata not found in GCS.', {
          cause: error,
        });
      }
      throw new StorageError('STORAGE_UNAVAILABLE', 'Failed to read object metadata from GCS.', {
        cause: error,
      });
    }
  }

  async getSignedReadUrl(objectKey: string, ttlSeconds: number): Promise<string | null> {
    const clampedTtl = Math.max(30, Math.min(900, Math.floor(ttlSeconds)));
    const file = this.bucket.file(objectKey);
    try {
      const [url] = await file.getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + clampedTtl * 1000,
      });
      return url;
    } catch (error) {
      logEvent('warn', 'gcs_signed_url_unavailable', {
        message: error instanceof Error ? error.message : 'Signed URL generation unavailable',
        metadata: { bucket: this.bucketName, objectKey },
      });
      return null;
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    const file = this.bucket.file(objectKey);
    try {
      await file.delete();
    } catch (error: unknown) {
      const code = (error as { code?: number })?.code;
      if (code === 404) {
        throw new StorageError('OBJECT_NOT_FOUND', 'Object not found in GCS.', { cause: error });
      }
      throw new StorageError('STORAGE_UNAVAILABLE', 'Failed to delete object from GCS.', {
        cause: error,
      });
    }
  }

  async healthCheck(): Promise<{
    ok: boolean;
    provider: 'gcs' | 'local_dev';
    bucket: string | null;
    detail?: string;
  }> {
    try {
      const [exists] = await this.bucket.exists();
      if (!exists) {
        return {
          ok: false,
          provider: 'gcs',
          bucket: this.bucketName,
          detail: `GCS bucket "${this.bucketName}" does not exist or is inaccessible.`,
        };
      }
      const [meta] = await this.bucket.getMetadata().catch(() => [null]);
      const pap = meta?.iamConfiguration?.publicAccessPrevention ?? 'unknown';
      const ubla = Boolean(meta?.iamConfiguration?.uniformBucketLevelAccess?.enabled);
      return {
        ok: true,
        provider: 'gcs',
        bucket: this.bucketName,
        detail: `publicAccessPrevention=${pap}, uniformBucketLevelAccess=${ubla}`,
      };
    } catch (error) {
      return {
        ok: false,
        provider: 'gcs',
        bucket: this.bucketName,
        detail: error instanceof Error ? error.message : 'GCS health check failed',
      };
    }
  }
}

/**
 * Explicit development-only local filesystem fallback backend.
 * Enforces canonical path confinement, non-overwrite ('wx'), and org-prefix isolation.
 */
export class LocalDevStorageBackend implements StorageBackend {
  readonly provider = 'local_dev' as const;
  readonly bucketName = null;
  private readonly rootDir: string;

  constructor(rootDir: string = STORAGE_ROOT) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafePath(objectKey: string): string {
    const cleaned = objectKey.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
      throw new StorageError('INVALID_STORAGE_KEY', 'Access denied: invalid storage key.');
    }
    const resolved = path.resolve(this.rootDir, cleaned);
    if (!resolved.startsWith(this.rootDir + path.sep)) {
      throw new StorageError('INVALID_STORAGE_KEY', 'Access denied: path outside storage boundary.');
    }
    return resolved;
  }

  async putImmutableObject(params: {
    organizationId: number;
    objectKey: string;
    buffer: Buffer;
    mimeType: string;
    sha256Hash: string;
    retentionUntil: Date;
    expectedSizeBytes?: number;
  }): Promise<{ generation: string | null }> {
    validateImmutableUploadInputs(params);
    const targetPath = this.resolveSafePath(params.objectKey);
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await fs.writeFile(targetPath, params.buffer, { flag: 'wx' });
      return { generation: `local-${Date.now()}` };
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        throw new StorageError(
          'OBJECT_ALREADY_EXISTS',
          'Refused to overwrite existing immutable archived document.',
          { cause: error },
        );
      }
      throw new StorageError('STORAGE_UNAVAILABLE', 'Local storage write failed.', {
        cause: error,
      });
    }
  }

  async getObjectBytes(objectKey: string): Promise<Buffer> {
    const targetPath = this.resolveSafePath(objectKey);
    try {
      return await fs.readFile(targetPath);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new StorageError(
          'OBJECT_NOT_FOUND',
          'Archived source document not found on storage backend.',
          { cause: error },
        );
      }
      throw new StorageError('STORAGE_UNAVAILABLE', 'Failed to read archived document.', {
        cause: error,
      });
    }
  }

  async exists(objectKey: string): Promise<boolean> {
    const targetPath = this.resolveSafePath(objectKey);
    try {
      await fs.access(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  async getObjectMetadata(objectKey: string): Promise<StorageObjectMetadata> {
    const targetPath = this.resolveSafePath(objectKey);
    try {
      const stat = await fs.stat(targetPath);
      const bytes = await fs.readFile(targetPath);
      return {
        sizeBytes: stat.size,
        contentType: objectKey.endsWith('.png')
          ? 'image/png'
          : objectKey.endsWith('.jpg') || objectKey.endsWith('.jpeg')
            ? 'image/jpeg'
            : 'application/pdf',
        sha256Hash: computeSha256(bytes),
        retentionUntil: null,
        generation: `local-${Math.floor(stat.mtimeMs)}`,
      };
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new StorageError('OBJECT_NOT_FOUND', 'Object not found on local storage.', {
          cause: error,
        });
      }
      throw new StorageError('STORAGE_UNAVAILABLE', 'Failed to read object metadata.', {
        cause: error,
      });
    }
  }

  async getSignedReadUrl(_objectKey: string, _ttlSeconds: number): Promise<string | null> {
    // Local dev backend streams directly through the authenticated Express route.
    return null;
  }

  async deleteObject(objectKey: string): Promise<void> {
    const targetPath = this.resolveSafePath(objectKey);
    try {
      await fs.unlink(targetPath);
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        throw new StorageError('OBJECT_NOT_FOUND', 'Object not found.', { cause: error });
      }
      throw new StorageError('STORAGE_UNAVAILABLE', 'Failed to delete object.', { cause: error });
    }
  }

  async healthCheck(): Promise<{
    ok: boolean;
    provider: 'gcs' | 'local_dev';
    bucket: string | null;
    detail?: string;
  }> {
    try {
      await fs.mkdir(this.rootDir, { recursive: true });
      return {
        ok: true,
        provider: 'local_dev',
        bucket: null,
        detail: 'Explicit development local filesystem storage fallback active.',
      };
    } catch (error) {
      return {
        ok: false,
        provider: 'local_dev',
        bucket: null,
        detail: error instanceof Error ? error.message : 'Local storage directory unavailable',
      };
    }
  }
}

let activeBackend: StorageBackend | null = null;

const VALID_GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;
const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;
const VALID_STORAGE_BACKENDS = new Set(['', 'gcs', 'local']);

export function validateGcsBucketName(bucketName: string): string {
  const trimmed = bucketName.trim();
  if (
    !trimmed ||
    trimmed.includes('..') ||
    IPV4_RE.test(trimmed) ||
    !VALID_GCS_BUCKET_RE.test(trimmed)
  ) {
    throw new StorageError(
      'STORAGE_CONFIG_ERROR',
      'Invalid GCS_BUCKET_NAME format. Must be a bare lowercase bucket name (3-63 chars, no gs:// prefix or whitespace).',
    );
  }
  return trimmed;
}

export function createConfiguredStorageBackend(): StorageBackend {
  const rawGcsBucket = process.env.GCS_BUCKET_NAME;
  const gcsBucket = (rawGcsBucket ?? '').trim();
  const explicitBackend = (process.env.STORAGE_BACKEND ?? '').trim().toLowerCase();
  const isProd = process.env.NODE_ENV === 'production';
  const allowLocalFallbackRaw = (process.env.ALLOW_LOCAL_STORAGE_FALLBACK ?? '').trim().toLowerCase();
  const rawLocation = process.env.GCS_BUCKET_LOCATION;
  const rawProjectId = process.env.GCS_PROJECT_ID;

  if (!VALID_STORAGE_BACKENDS.has(explicitBackend)) {
    throw new StorageError(
      'STORAGE_CONFIG_ERROR',
      'Unsupported STORAGE_BACKEND configuration. Allowed values are "gcs" or "local" (dev/test only).',
    );
  }

  if (rawLocation !== undefined && rawLocation.length > 0 && rawLocation.trim() === '') {
    throw new StorageError(
      'STORAGE_CONFIG_ERROR',
      'Invalid GCS_BUCKET_LOCATION configuration: value must not be whitespace-only.',
    );
  }
  if (rawLocation && rawLocation.trim() && !/^[a-z0-9-]+$/.test(rawLocation.trim())) {
    throw new StorageError(
      'STORAGE_CONFIG_ERROR',
      'Invalid GCS_BUCKET_LOCATION format. Expected a valid GCP region identifier.',
    );
  }
  if (rawProjectId !== undefined && rawProjectId.length > 0 && rawProjectId.trim() === '') {
    throw new StorageError(
      'STORAGE_CONFIG_ERROR',
      'Invalid GCS_PROJECT_ID configuration: value must not be whitespace-only.',
    );
  }

  if (isProd) {
    if (allowLocalFallbackRaw !== '' && allowLocalFallbackRaw !== 'false') {
      throw new StorageError(
        'STORAGE_CONFIG_ERROR',
        'ALLOW_LOCAL_STORAGE_FALLBACK cannot be enabled in production. Private Google Cloud Storage is mandatory.',
      );
    }
    if (explicitBackend === 'local') {
      throw new StorageError(
        'STORAGE_CONFIG_ERROR',
        'STORAGE_BACKEND=local is forbidden in production. Configure private Google Cloud Storage ("gcs").',
      );
    }
    if (!gcsBucket) {
      throw new StorageError(
        'STORAGE_CONFIG_ERROR',
        'Production deployment requires GCS_BUCKET_NAME for private Google Cloud Storage (local filesystem fallback is disabled in production).',
      );
    }
    return new GcsStorageBackend(validateGcsBucketName(gcsBucket));
  }

  if (rawGcsBucket !== undefined && rawGcsBucket.length > 0 && !gcsBucket) {
    throw new StorageError(
      'STORAGE_CONFIG_ERROR',
      'Invalid GCS_BUCKET_NAME configuration: value must not be whitespace-only.',
    );
  }

  if (explicitBackend === 'gcs') {
    if (!gcsBucket) {
      throw new StorageError(
        'STORAGE_CONFIG_ERROR',
        'STORAGE_BACKEND=gcs requires a valid non-empty GCS_BUCKET_NAME.',
      );
    }
    return new GcsStorageBackend(validateGcsBucketName(gcsBucket));
  }

  if (gcsBucket && explicitBackend !== 'local') {
    return new GcsStorageBackend(validateGcsBucketName(gcsBucket));
  }

  return new LocalDevStorageBackend(STORAGE_ROOT);
}

export function getStorageBackend(): StorageBackend {
  if (!activeBackend) {
    activeBackend = createConfiguredStorageBackend();
  }
  return activeBackend;
}

export function setStorageBackendForTesting(backend: StorageBackend | null): void {
  activeBackend = backend;
}

/**
 * Archives an original document immutably under its organization prefix,
 * validates magic bytes, computes SHA-256, and attaches retention metadata.
 */
export async function saveImmutableDocument(
  organizationId: number,
  buffer: Buffer,
  mimeType: string,
  options?: {
    backend?: StorageBackend;
    retentionDays?: number;
    uniqueId?: string;
  },
): Promise<StoredDocumentArtifact> {
  const sig = validateFileMagicBytes(buffer, mimeType);
  if (!sig.valid) {
    throw new Error(sig.reason ?? `Invalid document file (${mimeType})`);
  }

  const sha256Hash = computeSha256(buffer);
  const objectKey = buildOrgScopedObjectKey(
    organizationId,
    sha256Hash,
    mimeType,
    options?.uniqueId,
  );

  const retentionDays = Math.max(
    1,
    Math.floor(options?.retentionDays ?? DEFAULT_RETENTION_DAYS),
  );
  const retentionUntil = new Date(Date.now() + retentionDays * 86_400_000);

  const backend = options?.backend ?? getStorageBackend();
  const { generation } = await backend.putImmutableObject({
    organizationId,
    objectKey,
    buffer,
    mimeType,
    sha256Hash,
    retentionUntil,
  });

  return {
    provider: backend.provider,
    bucket: backend.bucketName,
    objectKey,
    relativePath: objectKey,
    sha256Hash,
    generation,
    retentionUntil,
  };
}

/**
 * Reads an archived document and optionally verifies organization prefix isolation
 * and SHA-256 integrity hash against PostgreSQL metadata.
 */
export async function readImmutableDocument(
  objectKey: string,
  options?: {
    organizationId?: number;
    expectedSha256?: string;
    backend?: StorageBackend;
  },
): Promise<Buffer> {
  if (options?.organizationId !== undefined) {
    assertStorageKeyBelongsToOrg(objectKey, options.organizationId);
  }
  const backend = options?.backend ?? getStorageBackend();
  const bytes = await backend.getObjectBytes(objectKey);

  if (options?.expectedSha256) {
    const actualHash = computeSha256(bytes);
    if (actualHash !== options.expectedSha256) {
      logEvent('alert', 'storage_integrity_mismatch', {
        organizationId: options.organizationId,
        errorCode: 'INTEGRITY_MISMATCH',
        metadata: {
          objectKey,
          expectedSha256: options.expectedSha256,
          actualSha256: actualHash,
        },
      });
      throw new StorageError(
        'INTEGRITY_MISMATCH',
        'Archived document failed SHA-256 integrity verification.',
      );
    }
  }

  return bytes;
}

/**
 * Deletes an archived document strictly after checking organization ownership and retention lock.
 */
export async function deleteArchivedDocument(params: {
  organizationId: number;
  objectKey: string;
  retentionUntil?: Date | null;
  forceBypassRetention?: boolean;
  backend?: StorageBackend;
}): Promise<void> {
  assertStorageKeyBelongsToOrg(params.objectKey, params.organizationId);
  if (
    params.retentionUntil &&
    params.retentionUntil.getTime() > Date.now() &&
    !params.forceBypassRetention
  ) {
    throw new StorageError(
      'RETENTION_LOCKED',
      `Document is under financial retention policy until ${params.retentionUntil.toISOString()}.`,
    );
  }
  const backend = params.backend ?? getStorageBackend();
  await backend.deleteObject(params.objectKey);
}

export async function generateDocumentSignedUrl(params: {
  organizationId: number;
  objectKey: string;
  ttlSeconds?: number;
  backend?: StorageBackend;
}): Promise<string | null> {
  assertStorageKeyBelongsToOrg(params.objectKey, params.organizationId);
  const backend = params.backend ?? getStorageBackend();
  return backend.getSignedReadUrl(params.objectKey, params.ttlSeconds ?? 300);
}
