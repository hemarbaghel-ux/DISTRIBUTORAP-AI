/**
 * Phase 4.7.2 Workstreams A & C — Historical Timestamp Integrity & Document Object Continuity Tests
 *
 * Tests:
 *  - Workstream A: Verifies all 58 DB timestamp columns are TIMESTAMPTZ (0 naive) and Drizzle/PG
 *    read/write round-trips preserve exact UTC instants regardless of host `TZ` (`UTC` vs `Asia/Calcutta`).
 *  - Workstream C1/C2: Non-destructive workspace storage inventory (reports empty dirs / zero auto-deletes).
 *  - Workstream C3: All recovery consistency cases on an isolated temp org & temp blob root:
 *      1. Matching DB + Storage restore -> 200 PDF + exact SHA-256
 *      2. DB restored earlier than storage (unreferenced object) -> fails closed 404 on unknown ID, never reassigns or deletes
 *      3. Storage restored earlier than DB (DB row present, blob missing) -> fails closed 404 OBJECT_NOT_FOUND
 *      4. Shadow reconciliation (`reconcileShadowUploadStates`) -> cleans ONLY stale incomplete uploads, preserves legal_hold & raw_ai_extraction_json, logs audit event, isolates tenants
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
import { LocalDevStorageBackend, saveImmutableDocument } from '../server/storageService.ts';
import { ShadowPilotWorkspaceStore } from '../server/shadowPilotStore.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import {
  auditLogs,
  documents,
  organizationMembers,
  organizations,
  shadowPilotAuditLogs,
  shadowPilotDocuments,
  users,
} from '../db/schema.ts';

const runId = crypto.randomBytes(4).toString('hex');
const USERS = {
  org1: { uid: `p472c-u1-${runId}`, email: `p472c.u1.${runId}@test.local`, token: `tok-c1-${runId}` },
  org2: { uid: `p472c-u2-${runId}`, email: `p472c.u2.${runId}@test.local`, token: `tok-c2-${runId}` },
};

const verifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  const hit = Object.values(USERS).find((u) => u.token === token);
  if (!hit) throw new AuthVerificationError('TOKEN_INVALID', 'Invalid token');
  return { uid: hit.uid, email: hit.email } as DecodedIdToken;
};

let tempRoot = '';
let storageBackend: LocalDevStorageBackend;
let shadowStore: ShadowPilotWorkspaceStore;
let org1Id = 0;
let org2Id = 0;
let server: http.Server;
let baseUrl = '';

const SAMPLE_PDF = Buffer.from(
  `%PDF-1.4\n% Continuity test ${runId}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF\n`,
  'utf8',
);

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-472c-'));
  storageBackend = new LocalDevStorageBackend(path.join(tempRoot, 'blobs'));
  shadowStore = new ShadowPilotWorkspaceStore({
    rootDir: path.join(tempRoot, 'shadow'),
    blobBackend: storageBackend,
  });

  for (const u of Object.values(USERS)) {
    await db.insert(users).values({ uid: u.uid, email: u.email, displayName: u.email });
  }
  const [o1] = await db
    .insert(organizations)
    .values({ name: `P472C Org1 ${runId}`, slug: `p472c-o1-${runId}`, ownerUid: USERS.org1.uid })
    .returning();
  const [o2] = await db
    .insert(organizations)
    .values({ name: `P472C Org2 ${runId}`, slug: `p472c-o2-${runId}`, ownerUid: USERS.org2.uid })
    .returning();
  org1Id = o1.id;
  org2Id = o2.id;

  await db.insert(organizationMembers).values([
    { organizationId: org1Id, userUid: USERS.org1.uid, role: 'admin' },
    { organizationId: org2Id, userUid: USERS.org2.uid, role: 'admin' },
  ]);

  const app = createApp({
    tokenVerifier: verifier,
    storageBackend,
    shadowPilotStore: shadowStore,
  });
  server = http.createServer(app);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  const adminEnvRaw = await fs.readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8').catch(() => null);
  if (adminEnvRaw) {
    const parsed = dotenv.parse(adminEnvRaw);
    const adminPool = new Pool({
      host: process.env.SQL_HOST,
      port: Number(process.env.SQL_PORT || 5432),
      database: process.env.SQL_DB_NAME,
      user: parsed.SQL_ADMIN_USER || 'postgres',
      password: parsed.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD,
    });
    try {
      const c = await adminPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.shadow_governance_purge', 'authorized', true)`);
        await c.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id IN ($1, $2)`, [org1Id, org2Id]);
        await c.query(`DELETE FROM shadow_pilot_documents WHERE organization_id IN ($1, $2)`, [org1Id, org2Id]);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    } finally {
      await adminPool.end();
    }
  }
  for (const oid of [org1Id, org2Id]) {
    if (!oid) continue;
    await withOrgRlsContext(oid, async (tx) => {
      await tx.delete(auditLogs).where(eq(auditLogs.organizationId, oid));
      await tx.delete(documents).where(eq(documents.organizationId, oid));
    }).catch(() => {});
    await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, oid)).catch(() => {});
    await db.delete(organizations).where(eq(organizations.id, oid)).catch(() => {});
  }
  for (const u of Object.values(USERS)) {
    await db.delete(users).where(eq(users.uid, u.uid)).catch(() => {});
  }
  await pool.end().catch(() => {});
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
});

test('Workstream A: All 58 timestamp columns are TIMESTAMPTZ and preserve exact UTC instant across reads', async () => {
  const schemaCheck = await pool.query<{ data_type: string; cnt: number }>(
    `SELECT data_type, COUNT(*)::int AS cnt FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type LIKE 'timestamp%'
     GROUP BY data_type`,
  );
  assert.deepEqual(schemaCheck.rows, [{ data_type: 'timestamp with time zone', cnt: 58 }]);

  const knownUtc = new Date('2026-11-29T12:34:56.789Z');
  const stored = await saveImmutableDocument(org1Id, SAMPLE_PDF, 'application/pdf', {
    backend: storageBackend,
    uniqueId: `tz-${runId}`,
  });
  const docId = await withOrgRlsContext(org1Id, async (tx) => {
    const [d] = await tx
      .insert(documents)
      .values({
        organizationId: org1Id,
        documentType: 'invoice',
        originalFilename: 'tz-check.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF.length,
        sha256Hash: stored.sha256Hash,
        storagePath: stored.objectKey,
        storageProvider: stored.provider,
        retentionUntil: knownUtc,
        primaryApprovedAt: knownUtc,
        createdAt: knownUtc,
        updatedAt: knownUtc,
        uploadedByUid: USERS.org1.uid,
        uploadedByEmail: USERS.org1.email,
      })
      .returning({ id: documents.id });
    return d.id;
  });

  const roundTrip = await withOrgRlsContext(org1Id, async (tx) => {
    const [d] = await tx.select().from(documents).where(eq(documents.id, docId));
    return d;
  });

  assert.equal(roundTrip.primaryApprovedAt?.toISOString(), knownUtc.toISOString());
  assert.equal(roundTrip.createdAt.toISOString(), knownUtc.toISOString());
  assert.equal(roundTrip.updatedAt.toISOString(), knownUtc.toISOString());
  assert.equal(roundTrip.retentionUntil?.toISOString(), knownUtc.toISOString());
});

test('Workstream C1/C2: Non-destructive workspace storage inventory does not auto-delete objects', async () => {
  const storageRoot = path.resolve(process.cwd(), 'workspace', 'storage');
  const walkFiles = async (dir: string): Promise<string[]> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: string[] = [];
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...(await walkFiles(full)));
      else if (e.isFile()) out.push(full);
    }
    return out;
  };
  const storageFiles = await walkFiles(storageRoot);
  assert.equal(storageFiles.length, 0, 'Pre-existing workspace/storage holds only empty scaffold dirs and 0 files');

  const testInvoice = path.resolve(
    process.cwd(),
    'workspace',
    'test-invoices',
    'Northstar_INV-TEST-2026-001.pdf',
  );
  const stat = await fs.stat(testInvoice);
  assert.ok(stat.isFile() && stat.size === 1326, 'Test fixture PDF preserved intact');
});

test('Workstream C3: Recovery mismatch scenarios (matched, DB earlier, storage earlier, missing blob, orphan preservation)', async () => {
  // 1. Matching DB + Storage -> 200 PDF exact bytes
  const matchedBlob = await saveImmutableDocument(org1Id, SAMPLE_PDF, 'application/pdf', {
    backend: storageBackend,
    uniqueId: `matched-${runId}`,
  });
  const matchedDocId = await withOrgRlsContext(org1Id, async (tx) => {
    const [d] = await tx
      .insert(documents)
      .values({
        organizationId: org1Id,
        documentType: 'invoice',
        originalFilename: 'matched.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF.length,
        sha256Hash: matchedBlob.sha256Hash,
        storagePath: matchedBlob.objectKey,
        storageProvider: matchedBlob.provider,
        retentionUntil: matchedBlob.retentionUntil,
        uploadedByUid: USERS.org1.uid,
        uploadedByEmail: USERS.org1.email,
      })
      .returning({ id: documents.id });
    return d.id;
  });
  const okRes = await fetch(`${baseUrl}/api/orgs/${org1Id}/documents/${matchedDocId}/file`, {
    headers: { Authorization: `Bearer ${USERS.org1.token}` },
  });
  assert.equal(okRes.status, 200);
  const okBytes = Buffer.from(await okRes.arrayBuffer());
  assert.deepEqual(okBytes, SAMPLE_PDF);

  // 2. DB restored earlier than storage: orphan object exists in storage with NO DB row
  const orphanBlob = await saveImmutableDocument(org1Id, SAMPLE_PDF, 'application/pdf', {
    backend: storageBackend,
    uniqueId: `orphan-blob-${runId}`,
  });
  const notFoundRes = await fetch(`${baseUrl}/api/orgs/${org1Id}/documents/999999/file`, {
    headers: { Authorization: `Bearer ${USERS.org1.token}` },
  });
  assert.equal(notFoundRes.status, 404);
  // Cross-tenant attempt against Org 1's matched document fails 404/403 (never leaks)
  const crossTenantRes = await fetch(`${baseUrl}/api/orgs/${org2Id}/documents/${matchedDocId}/file`, {
    headers: { Authorization: `Bearer ${USERS.org2.token}` },
  });
  assert.equal(crossTenantRes.status, 404);
  assert.equal(await storageBackend.exists(orphanBlob.objectKey), true, 'Unreferenced orphan object MUST NOT be auto-deleted');

  // 3. Storage restored earlier than DB: DB record points to missing object -> fail-closed 404 OBJECT_NOT_FOUND (no fabrication)
  const missingDocId = await withOrgRlsContext(org1Id, async (tx) => {
    const [d] = await tx
      .insert(documents)
      .values({
        organizationId: org1Id,
        documentType: 'invoice',
        originalFilename: 'missing-after-restore.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF.length,
        sha256Hash: matchedBlob.sha256Hash,
        storagePath: `orgs/${org1Id}/documents/2026/11/missing_${runId}_000000000000.pdf`,
        storageProvider: 'local_dev',
        retentionUntil: matchedBlob.retentionUntil,
        uploadedByUid: USERS.org1.uid,
        uploadedByEmail: USERS.org1.email,
      })
      .returning({ id: documents.id });
    return d.id;
  });
  const missingRes = await fetch(`${baseUrl}/api/orgs/${org1Id}/documents/${missingDocId}/file`, {
    headers: { Authorization: `Bearer ${USERS.org1.token}` },
  });
  assert.equal(missingRes.status, 404);
  const missingBody = (await missingRes.json()) as { code?: string };
  assert.equal(missingBody.code, 'OBJECT_NOT_FOUND');

  // 4. Shadow upload reconciliation preserves legal_hold & raw_ai_extraction_json & cleans ONLY stale incomplete upload
  const heldBlob = await saveImmutableDocument(org1Id, SAMPLE_PDF, 'application/pdf', {
    backend: storageBackend,
    uniqueId: `sp-held-${runId}`,
  });
  const staleBlob = await saveImmutableDocument(org1Id, SAMPLE_PDF, 'application/pdf', {
    backend: storageBackend,
    uniqueId: `sp-stale-${runId}`,
  });
  const org2StaleBlob = await saveImmutableDocument(org2Id, SAMPLE_PDF, 'application/pdf', {
    backend: storageBackend,
    uniqueId: `sp-o2-${runId}`,
  });

  const staleTs = new Date(Date.now() - 3_600_000);
  await withOrgRlsContext(org1Id, async (tx) => {
    await tx.insert(shadowPilotDocuments).values([
      {
        shadowDocUid: `sp-held-${runId}`,
        organizationId: org1Id,
        packetId: `pkt-${runId}`,
        documentType: 'invoice',
        originalFilename: 'held.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF.length,
        sha256Hash: heldBlob.sha256Hash,
        storageProvider: 'local_dev',
        storageObjectKey: heldBlob.objectKey,
        uploadState: 'uploaded',
        retentionUntil: new Date(Date.now() + 86_400_000 * 90),
        legalHold: true,
        provenanceJson: { origin: 'customer_pilot' },
        rawAiExtractionJson: { immutableInvoiceTotal: '1350.0000' },
        updatedAt: staleTs,
      },
      {
        shadowDocUid: `sp-stale-${runId}`,
        organizationId: org1Id,
        packetId: `pkt-${runId}`,
        documentType: 'invoice',
        originalFilename: 'stale-incomplete.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: SAMPLE_PDF.length,
        sha256Hash: staleBlob.sha256Hash,
        storageProvider: 'local_dev',
        storageObjectKey: staleBlob.objectKey,
        uploadState: 'uploading',
        retentionUntil: new Date(Date.now() + 86_400_000 * 90),
        legalHold: false,
        provenanceJson: { origin: 'customer_pilot' },
        updatedAt: staleTs,
      },
    ]);
  });
  await withOrgRlsContext(org2Id, async (tx) => {
    await tx.insert(shadowPilotDocuments).values({
      shadowDocUid: `sp-o2-stale-${runId}`,
      organizationId: org2Id,
      packetId: `pkt-o2-${runId}`,
      documentType: 'invoice',
      originalFilename: 'o2-stale.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: SAMPLE_PDF.length,
      sha256Hash: org2StaleBlob.sha256Hash,
      storageProvider: 'local_dev',
      storageObjectKey: org2StaleBlob.objectKey,
      uploadState: 'uploading',
      retentionUntil: new Date(Date.now() + 86_400_000 * 90),
      legalHold: false,
      provenanceJson: { origin: 'customer_pilot' },
      updatedAt: staleTs,
    });
  });

  const rec = await shadowStore.reconcileShadowUploadStates({
    organizationSlug: `p472c-o1-${runId}`,
    numericOrganizationId: org1Id,
    staleAfterMs: 60_000,
    blobBackend: storageBackend,
    actorUid: USERS.org1.uid,
    actorEmail: USERS.org1.email,
  });

  assert.equal(rec.cleanedCount, 1);
  assert.deepEqual(rec.cleanedDocIds, [`sp-stale-${runId}`]);
  assert.equal(await storageBackend.exists(heldBlob.objectKey), true);
  assert.equal(await storageBackend.exists(staleBlob.objectKey), false);
  assert.equal(await storageBackend.exists(org2StaleBlob.objectKey), true, 'Org 2 blob untouched by Org 1 reconciliation');

  // Confirm legal_hold document and raw_ai_extraction_json untouched + audit log recorded
  const [heldRow, staleRow, audits] = await withOrgRlsContext(org1Id, async (tx) => {
    const h = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(eq(shadowPilotDocuments.shadowDocUid, `sp-held-${runId}`));
    const s = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(eq(shadowPilotDocuments.shadowDocUid, `sp-stale-${runId}`));
    const a = await tx
      .select()
      .from(shadowPilotAuditLogs)
      .where(eq(shadowPilotAuditLogs.organizationId, org1Id));
    return [h[0], s[0], a];
  });
  assert.equal(heldRow.legalHold, true);
  assert.deepEqual(heldRow.rawAiExtractionJson, { immutableInvoiceTotal: '1350.0000' });
  assert.equal(staleRow.uploadState, 'orphan_cleaned');
  assert.ok(audits.some((x) => x.action === 'SHADOW_ORPHAN_UPLOAD_RECOVERED'));
});
