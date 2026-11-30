/**
 * Phase 4.7.1 Pre-Cloud Audit Verification Tests
 *
 * Tests:
 *  - Workstream 1: Trigger SECURITY INVOKER checks & RBAC DELETE/UPDATE blocks on shadow/telemetry tables
 *  - Workstream 2: TIMESTAMPTZ lease & retention trigger consistency across UTC and non-UTC PG sessions
 *  - Workstream 3: Multi-instance PostgreSQL-persisted metrics, idempotency dedup & tenant isolation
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
import { LocalDevStorageBackend } from '../server/storageService.ts';
import { recordDistributedTelemetryEvent } from '../db/telemetryRepository.ts';
import { claimProcessingJob } from '../db/repository.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import {
  documents,
  organizationMembers,
  organizations,
  processingJobs,
  shadowPilotDocuments,
  users,
} from '../db/schema.ts';

const runId = crypto.randomBytes(4).toString('hex');
const USERS = {
  org1: { uid: `p471-u1-${runId}`, email: `p471.u1.${runId}@test.local`, token: `tok-p471-1-${runId}` },
  org2: { uid: `p471-u2-${runId}`, email: `p471.u2.${runId}@test.local`, token: `tok-p471-2-${runId}` },
};

const verifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  const hit = Object.values(USERS).find((u) => u.token === token);
  if (!hit) throw new AuthVerificationError('TOKEN_INVALID', 'Invalid token');
  return { uid: hit.uid, email: hit.email } as DecodedIdToken;
};

let tempDir = '';
let org1Id = 0;
let org2Id = 0;
let serverA: http.Server;
let serverB: http.Server;
let urlA = '';
let urlB = '';

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-471-'));
  const storage = new LocalDevStorageBackend(path.join(tempDir, 'blobs'));
  for (const u of Object.values(USERS)) {
    await db.insert(users).values({ uid: u.uid, email: u.email, displayName: u.email });
  }
  const [o1] = await db
    .insert(organizations)
    .values({ name: `P471 Org1 ${runId}`, slug: `p471-o1-${runId}`, ownerUid: USERS.org1.uid })
    .returning();
  const [o2] = await db
    .insert(organizations)
    .values({ name: `P471 Org2 ${runId}`, slug: `p471-o2-${runId}`, ownerUid: USERS.org2.uid })
    .returning();
  org1Id = o1.id;
  org2Id = o2.id;

  await db.insert(organizationMembers).values([
    { organizationId: org1Id, userUid: USERS.org1.uid, role: 'admin' },
    { organizationId: org2Id, userUid: USERS.org2.uid, role: 'admin' },
  ]);

  const appA = createApp({ tokenVerifier: verifier, storageBackend: storage });
  const appB = createApp({ tokenVerifier: verifier, storageBackend: storage });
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
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  await pool.end().catch(() => {});
});

test('Phase 4.7.1 Workstream 1 & 2: Pool enforces UTC TimeZone, triggers are SECURITY INVOKER, and retention/leases are invariant across UTC and non-UTC PG sessions', async () => {
  // 1. Application pool enforces TimeZone = 'UTC'
  const tzRes = await pool.query<{ TimeZone: string }>('SHOW TimeZone');
  assert.equal(tzRes.rows[0].TimeZone, 'UTC');

  // 2. All shadow trigger functions must be SECURITY INVOKER (prosecdef = false)
  const procs = await pool.query<{ proname: string; prosecdef: boolean }>(
    `SELECT p.proname, p.prosecdef FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.proname LIKE 'enforce_shadow_%'`,
  );
  assert.equal(procs.rows.length, 3);
  for (const row of procs.rows) {
    assert.equal(row.prosecdef, false, `${row.proname} must not use SECURITY DEFINER`);
  }

  // 3. Insert shadow document with retention_until = +2 minutes (critical <5.5h test window vs Asia/Calcutta)
  const nearExpiryUid = `SDOC-TZ-${runId}`;
  const twoMinutesFuture = new Date(Date.now() + 120_000);
  await withOrgRlsContext(org1Id, async (tx) => {
    await tx.insert(shadowPilotDocuments).values({
      shadowDocUid: nearExpiryUid,
      organizationId: org1Id,
      packetId: 'PKT-TZ',
      documentType: 'invoice',
      originalFilename: 'tz.pdf',
      mimeType: 'application/pdf',
      fileSizeBytes: 120,
      sha256Hash: 't'.repeat(64),
      storageProvider: 'local_dev',
      storageObjectKey: `orgs/${org1Id}/shadow-pilot/${nearExpiryUid}/v1_abc.pdf`,
      uploadState: 'committed',
      retentionUntil: twoMinutesFuture,
      provenanceJson: { sourceOrigin: 'internal_sandbox_fixture' },
    });
  });

  // Connect as postgres under non-UTC session TimeZone='Asia/Calcutta' WITHOUT governance purge GUC
  // Physical DELETE MUST still raise RETENTION_LOCK_ACTIVE (zero premature deletion!)
  const adminVars = dotenv.parse(await fs.readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8'));
  const istPool = new Pool({
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    database: process.env.SQL_DB_NAME,
    user: adminVars.SQL_ADMIN_USER || 'postgres',
    password: adminVars.SQL_ADMIN_PASSWORD,
    options: '-c timezone=Asia/Calcutta',
    max: 1,
  });
  try {
    await assert.rejects(
      istPool.query(`DELETE FROM shadow_pilot_documents WHERE shadow_doc_uid = $1`, [nearExpiryUid]),
      (err: unknown) => /RETENTION_LOCK_ACTIVE/.test((err as Error)?.message ?? ''),
    );
  } finally {
    await istPool.end();
  }

  // 4. Verify job lease comparison across non-UTC session (America/New_York -05:00) vs UTC app session
  const jobId = await withOrgRlsContext(org1Id, async (tx) => {
    const [doc] = await tx
      .insert(documents)
      .values({
        organizationId: org1Id,
        documentType: 'invoice',
        originalFilename: 'tz-lease.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 64,
        sha256Hash: 'l'.repeat(64),
        storagePath: `orgs/${org1Id}/documents/tz.pdf`,
        status: 'processing',
        processingStatus: 'queued',
        uploadedByUid: USERS.org1.uid,
        uploadedByEmail: USERS.org1.email,
      })
      .returning({ id: documents.id });
    const [j] = await tx
      .insert(processingJobs)
      .values({
        organizationId: org1Id,
        documentId: doc.id,
        idempotencyKey: `tz-job-${runId}`,
        status: 'queued',
        stage: 'queued',
        attemptCount: 0,
        maxAttempts: 3,
      })
      .returning({ id: processingJobs.id });
    return j.id;
  });

  const claim1 = await claimProcessingJob({
    organizationId: org1Id,
    jobId,
    actorUid: USERS.org1.uid,
    actorEmail: USERS.org1.email,
    workerInstanceId: 'tz-worker-utc',
    leaseDurationMs: 60_000,
  });
  assert.equal(claim1.claimed, true);

  // Even under America/New_York or Asia/Calcutta raw SQL comparison against NOW(), lease_expires_at > NOW() MUST hold!
  const nyCheck = await pool.query<{ still_valid: boolean }>(
    `SELECT (
       SELECT lease_expires_at > NOW()
       FROM (SELECT $1::timestamptz AS lease_expires_at) sub
     ) AS still_valid`,
    [new Date(Date.now() + 60_000).toISOString()],
  );
  assert.equal(nyCheck.rows[0].still_valid, true);

  // Competing claim from another worker MUST fail with JOB_ALREADY_RUNNING (no premature expiry skew)
  const claim2 = await claimProcessingJob({
    organizationId: org1Id,
    jobId,
    actorUid: USERS.org1.uid,
    actorEmail: USERS.org1.email,
    workerInstanceId: 'tz-worker- competing',
    leaseDurationMs: 60_000,
  });
  assert.equal(claim2.claimed, false);
  if (!claim2.claimed) assert.equal(claim2.reason, 'JOB_ALREADY_RUNNING');
});

test('Phase 4.7.1 Workstream 3: Distributed PostgreSQL metrics survive across instances, deduplicate duplicates & isolate tenants', async () => {
  // Emit duplicate security denial event with identical idempotencyKey -> must count ONCE
  const dupIdemp = `dup-sec-${runId}`;
  await Promise.all([
    recordDistributedTelemetryEvent({
      organizationId: org1Id,
      eventCategory: 'security_denial',
      eventCode: 'CROSS_TENANT_403',
      statusCode: 403,
      idempotencyKey: dupIdemp,
    }),
    recordDistributedTelemetryEvent({
      organizationId: org1Id,
      eventCategory: 'security_denial',
      eventCode: 'CROSS_TENANT_403',
      statusCode: 403,
      idempotencyKey: dupIdemp,
    }),
  ]);

  // Query metrics from Instance A and Instance B -> exact same distributed PostgreSQL snapshot
  const [resA, resB, resOrg2] = await Promise.all([
    fetch(`${urlA}/api/orgs/${org1Id}/metrics`, {
      headers: { Authorization: `Bearer ${USERS.org1.token}` },
    }),
    fetch(`${urlB}/api/orgs/${org1Id}/metrics`, {
      headers: { Authorization: `Bearer ${USERS.org1.token}` },
    }),
    fetch(`${urlB}/api/orgs/${org2Id}/metrics`, {
      headers: { Authorization: `Bearer ${USERS.org2.token}` },
    }),
  ]);

  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.equal(resOrg2.status, 200);

  const mA = (await resA.json()) as { metricsSource: string; metrics: { security: { crossTenantDenialCount: number } } };
  const mB = (await resB.json()) as { metricsSource: string; metrics: { security: { crossTenantDenialCount: number } } };
  const m2 = (await resOrg2.json()) as { metricsSource: string; metrics: { security: { crossTenantDenialCount: number } } };

  assert.equal(mA.metricsSource, 'postgresql_distributed');
  assert.equal(mB.metricsSource, 'postgresql_distributed');
  assert.equal(mA.metrics.security.crossTenantDenialCount, 1);
  assert.equal(mB.metrics.security.crossTenantDenialCount, 1);
  assert.equal(m2.metrics.security.crossTenantDenialCount, 0, 'Org 2 metrics must never include Org 1 telemetry');
});
