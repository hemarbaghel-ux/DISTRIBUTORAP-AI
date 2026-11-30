import 'dotenv/config';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { checkDatabaseHealth, db, pool, withOrgRlsContext } from '../db/index.ts';
import { auditLogs, documents, organizationMembers, organizations, users } from '../db/schema.ts';
import { Pool } from 'pg';

after(async () => {
  await pool.end().catch(() => {});
});

test('withOrgRlsContext rejects invalid organization IDs before opening DB transactions', async () => {
  await assert.rejects(
    withOrgRlsContext(0, async () => 'unreachable'),
    /Invalid organization ID for RLS context/,
  );
  await assert.rejects(
    withOrgRlsContext(-5, async () => 'unreachable'),
    /Invalid organization ID for RLS context/,
  );
  await assert.rejects(
    withOrgRlsContext(1.5, async () => 'unreachable'),
    /Invalid organization ID for RLS context/,
  );
});

test('database failure handling never leaks SQL_PASSWORD on unreachable host or invalid password', async () => {
  const prevPass = process.env.SQL_PASSWORD;
  const sentinelSecret = 'SuperSecretTestDbPass9988!';
  process.env.SQL_PASSWORD = sentinelSecret;

  const badPool = new Pool({
    host: '127.0.0.1',
    port: 59999, // unreachable local port
    user: 'ai_studio_app_user',
    password: sentinelSecret,
    database: 'nonexistent_db',
    connectionTimeoutMillis: 500,
  });

  try {
    let errMessage = '';
    try {
      await badPool.query('SELECT 1');
    } catch (err) {
      errMessage = err instanceof Error ? err.message : String(err);
    }
    assert.ok(errMessage.length > 0, 'Expected connection failure error');
    assert.equal(errMessage.includes(sentinelSecret), false, 'Error message must never contain SQL_PASSWORD');

    const health = await checkDatabaseHealth();
    if (!health.ok) {
      assert.equal(
        (health.error ?? '').includes(sentinelSecret),
        false,
        'Health check error must never leak SQL_PASSWORD',
      );
    }
  } finally {
    await badPool.end();
    if (prevPass === undefined) delete process.env.SQL_PASSWORD;
    else process.env.SQL_PASSWORD = prevPass;
  }
});

test('PostgreSQL transaction rollback atomically reverts document and audit writes on failure', async () => {
  const runId = crypto.randomBytes(4).toString('hex');
  const uid = `rollback-user-${runId}`;
  let orgId: number | null = null;

  await db
    .insert(users)
    .values({ uid, email: `${uid}@test.local`, displayName: 'Rollback Tester' })
    .onConflictDoNothing();

  const [org] = await db
    .insert(organizations)
    .values({ name: `Rollback Org ${runId}`, slug: `rollback-${runId}`, ownerUid: uid })
    .returning();
  orgId = org.id;

  await db.insert(organizationMembers).values({
    organizationId: orgId,
    userUid: uid,
    role: 'admin',
  });

  try {
    await assert.rejects(
      withOrgRlsContext(orgId, async (tx) => {
        await tx.insert(documents).values({
          organizationId: orgId!,
          documentType: 'invoice',
          originalFilename: 'rollback-test.pdf',
          mimeType: 'application/pdf',
          fileSizeBytes: 120,
          sha256Hash: crypto.createHash('sha256').update(`rb-${runId}`).digest('hex'),
          storagePath: `orgs/${orgId}/documents/2026/11/rb-${runId}.pdf`,
          storageProvider: 'local_dev',
          status: 'needs_review',
          processingStatus: 'completed',
          uploadedByUid: uid,
          uploadedByEmail: `${uid}@test.local`,
        });

        await tx.insert(auditLogs).values({
          organizationId: orgId!,
          actorUid: uid,
          actorEmail: `${uid}@test.local`,
          entityType: 'document',
          entityId: 'rollback-doc',
          action: 'SHOULD_ROLLBACK',
          reason: 'Simulated mid-transaction failure',
        });

        throw new Error('SIMULATED_TX_ABORT');
      }),
      /SIMULATED_TX_ABORT/,
    );

    const remaining = await withOrgRlsContext(orgId, async (tx) => {
      const docs = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      const logs = await tx.select().from(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      return { docs: docs.length, logs: logs.length };
    });

    assert.deepEqual(remaining, { docs: 0, logs: 0 });
  } finally {
    if (orgId !== null) {
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => {});
    }
    await db.delete(users).where(eq(users.uid, uid)).catch(() => {});
  }
});
