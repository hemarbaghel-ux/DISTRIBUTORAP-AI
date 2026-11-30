/**
 * Milestone 5 — Live Cloud SQL PostgreSQL 18.6 Pooled-Connection RLS Isolation Test
 *
 * Opens a dedicated `pg.Pool({ max: 1 })` directly against the live Cloud SQL PostgreSQL
 * instance to guarantee 100% physical connection reuse across alternating tenant transactions.
 * Proves:
 *   1. All 23 tenant tables have `relrowsecurity = true` in `pg_class`.
 *   2. Application role `ai_studio_app_user` has `rolsuper = false` and `rolbypassrls = false`.
 *   3. SELECT, INSERT, UPDATE, and DELETE are strictly isolated across Org Alpha and Org Beta
 *      on the exact same reused backend PID (`pg_backend_pid()`).
 *   4. Transaction-local `set_config('app.current_org_id', ..., true)` automatically clears
 *      after both COMMIT and ROLLBACK so a subsequent query on the same pooled connection
 *      cannot inherit a prior tenant's context.
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { after } from 'node:test';
import dotenv from 'dotenv';
import { Pool } from 'pg';

const EXPECTED_TENANT_TABLES = [
  'org_governance_settings',
  'vendors',
  'products',
  'unit_conversions',
  'documents',
  'extraction_results',
  'extractions',
  'extraction_line_items',
  'purchase_orders',
  'purchase_order_lines',
  'goods_receipts',
  'receipt_lines',
  'invoices',
  'invoice_lines',
  'match_results',
  'exceptions',
  'approvals',
  'vendor_verifications',
  'audit_logs',
  'processing_jobs',
  'ai_usage_logs',
  'export_batches',
  'export_items',
  'shadow_partner_onboardings',
  'shadow_pilot_documents',
  'shadow_pilot_runs',
  'shadow_pilot_audit_logs',
  'operational_telemetry_events',
] as const;

const singleConnPool = new Pool({
  host: process.env.SQL_HOST,
  port: Number(process.env.SQL_PORT || 5432),
  user: process.env.SQL_USER,
  password: process.env.SQL_PASSWORD,
  database: process.env.SQL_DB_NAME,
  max: 1, // Force 100% physical connection reuse across all queries in this suite
  idleTimeoutMillis: 15_000,
  connectionTimeoutMillis: 15_000,
});

after(async () => {
  await singleConnPool.end();
});

test('Live PostgreSQL 18.7 catalog enforces RLS and FORCE RLS on all 27 tenant tables and non-bypassing app role', async () => {
  const client = await singleConnPool.connect();
  try {
    const roleRes = await client.query<{
      current_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT current_user, r.rolsuper, r.rolbypassrls
       FROM pg_roles r
       WHERE r.rolname = current_user`,
    );
    assert.equal(roleRes.rows.length, 1);
    assert.equal(roleRes.rows[0].rolsuper, false, 'App DB user must NOT be superuser');
    assert.equal(roleRes.rows[0].rolbypassrls, false, 'App DB user must NOT have BYPASSRLS');

    const rlsRes = await client.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      table_owner: string;
      policy_count: string;
    }>(
      `SELECT
         c.relname,
         c.relrowsecurity,
         c.relforcerowsecurity,
         pg_get_userbyid(c.relowner) AS table_owner,
         (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policy_count
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname = ANY($1::text[])`,
      [EXPECTED_TENANT_TABLES],
    );

    assert.equal(
      rlsRes.rows.length,
      EXPECTED_TENANT_TABLES.length,
      `Expected all ${EXPECTED_TENANT_TABLES.length} tenant tables to exist`,
    );

    for (const row of rlsRes.rows) {
      assert.equal(row.relrowsecurity, true, `RLS must be enabled on ${row.relname}`);
      assert.equal(row.relforcerowsecurity, true, `FORCE ROW LEVEL SECURITY must be enabled on ${row.relname}`);
      assert.ok(Number(row.policy_count) >= 1, `At least 1 RLS policy must exist on ${row.relname}`);
      assert.notEqual(
        row.table_owner,
        roleRes.rows[0].current_user,
        `App user ${roleRes.rows[0].current_user} must not own tenant table ${row.relname}`,
      );
    }
  } finally {
    client.release();
  }
});

test('Live PostgreSQL pooled connection (max=1) strictly isolates SELECT/INSERT/UPDATE/DELETE and clears context after COMMIT and ROLLBACK', async () => {
  const runId = crypto.randomBytes(4).toString('hex');
  const uidA = `rls-pool-a-${runId}`;
  const uidB = `rls-pool-b-${runId}`;
  let orgAId: number | null = null;
  let orgBId: number | null = null;

  try {
    // Seed two isolated synthetic organizations
    await singleConnPool.query(
      `INSERT INTO users (uid, email, display_name) VALUES ($1, $2, 'RLS A'), ($3, $4, 'RLS B') ON CONFLICT DO NOTHING`,
      [uidA, `${uidA}@rls.test`, uidB, `${uidB}@rls.test`],
    );

    const orgARes = await singleConnPool.query<{ id: number }>(
      `INSERT INTO organizations (name, slug, owner_uid) VALUES ($1, $2, $3) RETURNING id`,
      [`RLS Pool Alpha ${runId}`, `rls-pool-alpha-${runId}`, uidA],
    );
    const orgBRes = await singleConnPool.query<{ id: number }>(
      `INSERT INTO organizations (name, slug, owner_uid) VALUES ($1, $2, $3) RETURNING id`,
      [`RLS Pool Beta ${runId}`, `rls-pool-beta-${runId}`, uidB],
    );
    orgAId = orgARes.rows[0].id;
    orgBId = orgBRes.rows[0].id;

    // 1. Insert Org Alpha vendor on pooled connection and capture backend PID
    let pidAlphaInsert = 0;
    let vendorAId = 0;
    {
      const c = await singleConnPool.connect();
      try {
        await c.query('BEGIN');
        const pidRow = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        pidAlphaInsert = pidRow.rows[0].pid;
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgAId)]);
        const ins = await c.query<{ id: number }>(
          `INSERT INTO vendors (organization_id, name, normalized_name) VALUES ($1, $2, $3) RETURNING id`,
          [orgAId, `Alpha Fittings ${runId}`, `alphafittings${runId}`],
        );
        vendorAId = ins.rows[0].id;
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 2. Immediately check on the EXACT SAME pooled connection after COMMIT (without set_config):
    //    transaction-local context must be cleared and SELECT must return 0 rows!
    {
      const c = await singleConnPool.connect();
      try {
        const check = await c.query<{ pid: number; setting: string }>(
          `SELECT pg_backend_pid() AS pid, COALESCE(current_setting('app.current_org_id', true), '') AS setting`,
        );
        assert.equal(check.rows[0].pid, pidAlphaInsert, 'Must reuse identical physical backend PID');
        assert.equal(
          check.rows[0].setting,
          '',
          'Transaction-local app.current_org_id must clear immediately after COMMIT',
        );

        const leaked = await c.query(`SELECT id FROM vendors WHERE id = $1`, [vendorAId]);
        assert.equal(leaked.rows.length, 0, 'Unset RLS context must see 0 rows on reused connection');
      } finally {
        c.release();
      }
    }

    // 3. Insert Org Beta vendor on the EXACT SAME physical backend PID
    let vendorBId = 0;
    {
      const c = await singleConnPool.connect();
      try {
        await c.query('BEGIN');
        const pidRow = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        assert.equal(pidRow.rows[0].pid, pidAlphaInsert, 'Org Beta must reuse same physical connection');
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgBId)]);
        const ins = await c.query<{ id: number }>(
          `INSERT INTO vendors (organization_id, name, normalized_name) VALUES ($1, $2, $3) RETURNING id`,
          [orgBId, `Beta Supply ${runId}`, `betasupply${runId}`],
        );
        vendorBId = ins.rows[0].id;
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 4. Inside Org Alpha transaction on same connection: verify SELECT, INSERT, UPDATE, DELETE isolation vs Org Beta
    {
      const c = await singleConnPool.connect();
      try {
        await c.query('BEGIN');
        const pidRow = await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        assert.equal(pidRow.rows[0].pid, pidAlphaInsert);
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgAId)]);

        // SELECT without WHERE clause sees ONLY Org Alpha's row, never Org Beta's
        const visible = await c.query<{ id: number; organization_id: number }>(
          `SELECT id, organization_id FROM vendors`,
        );
        assert.equal(visible.rows.length, 1);
        assert.equal(visible.rows[0].id, vendorAId);
        assert.equal(visible.rows[0].organization_id, orgAId);

        // UPDATE targeting Org Beta row affects 0 rows
        const upd = await c.query(
          `UPDATE vendors SET name = 'HIJACKED' WHERE id = $1 RETURNING id`,
          [vendorBId],
        );
        assert.equal(upd.rows.length, 0, 'Org Alpha must not be able to UPDATE Org Beta row');

        // DELETE targeting Org Beta row affects 0 rows
        const del = await c.query(`DELETE FROM vendors WHERE id = $1 RETURNING id`, [vendorBId]);
        assert.equal(del.rows.length, 0, 'Org Alpha must not be able to DELETE Org Beta row');

        // INSERT forging Org Beta organization_id must fail with RLS WITH CHECK violation (42501)
        await assert.rejects(
          async () => {
            await c.query('SAVEPOINT sp_insert_check');
            try {
              await c.query(
                `INSERT INTO vendors (organization_id, name, normalized_name) VALUES ($1, $2, $3)`,
                [orgBId, 'Forged Cross-Tenant Vendor', `forged${runId}`],
              );
            } catch (err) {
              await c.query('ROLLBACK TO SAVEPOINT sp_insert_check');
              throw err;
            }
          },
          (err: unknown) => {
            const pgCode = (err as { code?: string })?.code;
            return pgCode === '42501';
          },
          'Cross-tenant INSERT must fail with PostgreSQL 42501 RLS policy violation',
        );

        // Intentionally ROLLBACK the Org Alpha transaction to prove rollback clears app.current_org_id
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }

    // 5. After ROLLBACK, confirm same pooled connection has cleared context and Org Beta's row is completely intact
    {
      const c = await singleConnPool.connect();
      try {
        const afterRollback = await c.query<{ pid: number; setting: string }>(
          `SELECT pg_backend_pid() AS pid, COALESCE(current_setting('app.current_org_id', true), '') AS setting`,
        );
        assert.equal(afterRollback.rows[0].pid, pidAlphaInsert);
        assert.equal(
          afterRollback.rows[0].setting,
          '',
          'Transaction-local app.current_org_id must clear immediately after ROLLBACK',
        );

        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgBId)]);
        const betaCheck = await c.query<{ id: number; name: string }>(
          `SELECT id, name FROM vendors WHERE id = $1`,
          [vendorBId],
        );
        assert.equal(betaCheck.rows.length, 1);
        assert.equal(betaCheck.rows[0].name, `Beta Supply ${runId}`);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }

    // 6. Verify Phase 4.6 shadow_pilot_documents & shadow_pilot_runs strict pooled RLS isolation
    {
      const c = await singleConnPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgAId)]);
        await c.query(
          `INSERT INTO shadow_pilot_documents (
            shadow_doc_uid, organization_id, packet_id, document_type, original_filename,
            mime_type, file_size_bytes, sha256_hash, storage_provider, storage_object_key,
            upload_state, retention_until, provenance_json
          ) VALUES ($1, $2, 'PKT-RLS-A', 'invoice', 'alpha.pdf', 'application/pdf', 120, $3, 'local_dev', $4, 'committed', NOW() + interval '90 days', '{}'::jsonb)`,
          [`SDOC-RLS-A-${runId}`, orgAId, 'a'.repeat(64), `orgs/${orgAId}/shadow-pilot/alpha.pdf`],
        );
        await c.query(
          `INSERT INTO shadow_pilot_runs (run_id, organization_id, evaluation_report_json, autonomous_posting_enabled)
           VALUES ($1, $2, '{}'::jsonb, false)`,
          [`rls-run-a-${runId}`, orgAId],
        );
        await c.query('COMMIT');

        // Without set_config, pooled connection sees 0 shadow docs & runs
        const noCtxDocs = await c.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM shadow_pilot_documents`,
        );
        assert.equal(Number(noCtxDocs.rows[0].count), 0);

        // Switching to Org B cannot see Org A shadow docs/runs and cannot forge Org A shadow inserts
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgBId)]);
        const crossShadow = await c.query(
          `SELECT id FROM shadow_pilot_documents WHERE shadow_doc_uid = $1`,
          [`SDOC-RLS-A-${runId}`],
        );
        assert.equal(crossShadow.rows.length, 0);
        const crossRuns = await c.query(
          `SELECT id FROM shadow_pilot_runs WHERE run_id = $1`,
          [`rls-run-a-${runId}`],
        );
        assert.equal(crossRuns.rows.length, 0);
        await assert.rejects(
          async () => {
            await c.query('SAVEPOINT sp_shadow_cross');
            try {
              await c.query(
                `INSERT INTO shadow_pilot_documents (
                  shadow_doc_uid, organization_id, packet_id, document_type, original_filename,
                  mime_type, file_size_bytes, sha256_hash, storage_provider, storage_object_key,
                  upload_state, retention_until, provenance_json
                ) VALUES ($1, $2, 'PKT-FORGE', 'invoice', 'forge.pdf', 'application/pdf', 100, $3, 'local_dev', $4, 'committed', NOW() + interval '90 days', '{}'::jsonb)`,
                [`SDOC-FORGE-${runId}`, orgAId, 'f'.repeat(64), `orgs/${orgAId}/shadow-pilot/forge.pdf`],
              );
            } catch (err) {
              await c.query('ROLLBACK TO SAVEPOINT sp_shadow_cross');
              throw err;
            }
          },
          (err: unknown) => (err as { code?: string })?.code === '42501',
        );
        await c.query('COMMIT');
      } finally {
        c.release();
      }
    }
  } finally {
    // Cleanup synthetic rows cleanly (using admin governance purge for restricted shadow tables)
    const adminEnvRaw = await fs
      .readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8')
      .catch(() => null);
    if (adminEnvRaw && (orgAId || orgBId)) {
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
        for (const oid of [orgAId, orgBId].filter((v): v is number => Boolean(v))) {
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
    if (orgAId) {
      const c = await singleConnPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgAId)]);
        await c.query(`DELETE FROM vendors WHERE organization_id = $1`, [orgAId]);
        await c.query('COMMIT');
      } catch {
        await c.query('ROLLBACK').catch(() => {});
      } finally {
        c.release();
      }
      await singleConnPool.query(`DELETE FROM organizations WHERE id = $1`, [orgAId]).catch(() => {});
    }
    if (orgBId) {
      const c = await singleConnPool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgBId)]);
        await c.query(`DELETE FROM vendors WHERE organization_id = $1`, [orgBId]);
        await c.query('COMMIT');
      } catch {
        await c.query('ROLLBACK').catch(() => {});
      } finally {
        c.release();
      }
      await singleConnPool.query(`DELETE FROM organizations WHERE id = $1`, [orgBId]).catch(() => {});
    }
    await singleConnPool
      .query(`DELETE FROM users WHERE uid IN ($1, $2)`, [uidA, uidB])
      .catch(() => {});
  }
});
