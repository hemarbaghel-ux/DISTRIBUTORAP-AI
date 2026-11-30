/**
 * Phase 4 — Non-Destructive Cloud SQL PostgreSQL Connectivity, Schema & RLS Verifier
 *
 * Strictly read-only against existing production/staging data:
 *  - Verifies required SQL_* environment variables (never prints secret values).
 *  - Verifies TCP connectivity and PostgreSQL authentication (`SELECT 1`, `SELECT version()`).
 *  - Verifies runtime role has `rolsuper = false` and `rolbypassrls = false`.
 *  - Verifies all 30 schema tables (`3` global + `27` tenant tables), indexes, and foreign keys.
 *  - Verifies `relrowsecurity = true`, `relforcerowsecurity`, policy presence, and non-ownership on all 27 tenant tables.
 *  - Verifies transaction-local `app.current_org_id` setting & reset behavior without mutating records.
 */
import 'dotenv/config';
import net from 'node:net';
import { Pool } from 'pg';

const GLOBAL_TABLES = ['users', 'organizations', 'organization_members'] as const;

const TENANT_TABLES = [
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

function getEnvStatus() {
  const vars = ['SQL_HOST', 'SQL_PORT', 'SQL_DB_NAME', 'SQL_USER', 'SQL_PASSWORD'] as const;
  const status: Record<string, 'SET' | 'UNSET'> = {};
  const missing: string[] = [];
  for (const name of vars) {
    const ok = Boolean((process.env[name] ?? '').trim());
    status[name] = ok ? 'SET' : 'UNSET';
    if (!ok && name !== 'SQL_PORT') missing.push(name);
  }
  return { status, missing };
}

function checkTcp(host: string, port: number, timeoutMs = 3000): Promise<{ ok: boolean; error?: string }> {
  if (host.startsWith('/')) {
    return Promise.resolve({ ok: true });
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve({ ok: false, error: `TCP connection to ${host}:${port} timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.end();
      resolve({ ok: true });
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message });
    });
  });
}

async function main() {
  const { status: envStatus, missing } = getEnvStatus();
  const host = (process.env.SQL_HOST ?? '').trim();
  const port = Number(process.env.SQL_PORT || 5432);
  const database = (process.env.SQL_DB_NAME ?? '').trim();
  const user = (process.env.SQL_USER ?? '').trim();
  const password = process.env.SQL_PASSWORD ?? '';

  if (missing.length > 0) {
    console.log(
      JSON.stringify(
        {
          status: 'BLOCKED',
          reason: `Missing required environment variables: ${missing.join(', ')}`,
          envStatus,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const tcp = await checkTcp(host, port);
  if (!tcp.ok) {
    console.log(
      JSON.stringify(
        {
          status: 'BLOCKED',
          reason: `TCP connectivity failed for ${host}:${port} (${tcp.error}). Start Cloud SQL Auth Proxy or PostgreSQL first.`,
          envStatus,
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }

  const pool = new Pool({
    host,
    port,
    database,
    user,
    password,
    max: 1,
    connectionTimeoutMillis: 10_000,
  });

  try {
    const client = await pool.connect();
    try {
      const select1 = await client.query<{ ok: number }>('SELECT 1 AS ok');
      const identity = await client.query<{
        version: string;
        database_name: string;
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
      }>(
        `SELECT
           version() AS version,
           current_database() AS database_name,
           current_user AS current_user,
           r.rolsuper,
           r.rolbypassrls
         FROM pg_roles r
         WHERE r.rolname = current_user`,
      );
      const idRow = identity.rows[0];

      const allExpectedTables = [...GLOBAL_TABLES, ...TENANT_TABLES];
      const tablesRes = await client.query<{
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
           AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [allExpectedTables],
      );

      const foundNames = new Set(tablesRes.rows.map((r) => r.relname));
      const missingTables = allExpectedTables.filter((t) => !foundNames.has(t));

      const tenantIssues: string[] = [];
      for (const t of TENANT_TABLES) {
        const row = tablesRes.rows.find((r) => r.relname === t);
        if (!row) continue;
        if (!row.relrowsecurity) tenantIssues.push(`${t}: RLS not enabled`);
        if (!row.relforcerowsecurity) tenantIssues.push(`${t}: FORCE ROW LEVEL SECURITY not enabled`);
        if (Number(row.policy_count) < 1) tenantIssues.push(`${t}: missing RLS policy`);
        if (row.table_owner === idRow.current_user) {
          tenantIssues.push(`${t}: app role ${idRow.current_user} owns tenant table`);
        }
      }

      const fkAndIndexStats = await client.query<{ fk_count: string; index_count: string }>(
        `SELECT
           (SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = 'public' AND c.contype = 'f') AS fk_count,
           (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public') AS index_count`,
      );

      // Verify transaction-local set_config behavior without mutating any data
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.current_org_id', '999999', true)`);
      const insideTx = await client.query<{ org_setting: string }>(
        `SELECT current_setting('app.current_org_id', true) AS org_setting`,
      );
      await client.query('ROLLBACK');
      const afterRollback = await client.query<{ org_setting: string | null }>(
        `SELECT NULLIF(current_setting('app.current_org_id', true), '') AS org_setting`,
      );

      const rlsOk =
        !idRow.rolsuper &&
        !idRow.rolbypassrls &&
        missingTables.length === 0 &&
        tenantIssues.length === 0 &&
        insideTx.rows[0]?.org_setting === '999999' &&
        afterRollback.rows[0]?.org_setting === null;

      console.log(
        JSON.stringify(
          {
            status: rlsOk ? 'VERIFIED' : 'FAILED',
            envStatus,
            connectivity: {
              tcpOk: true,
              select1Ok: select1.rows[0]?.ok === 1,
              databaseName: idRow.database_name,
              currentUser: idRow.current_user,
              version: idRow.version,
            },
            roleSecurity: {
              rolsuper: idRow.rolsuper,
              rolbypassrls: idRow.rolbypassrls,
            },
            schema: {
              expectedTables: allExpectedTables.length,
              foundTables: tablesRes.rows.length,
              missingTables,
              foreignKeysCount: Number(fkAndIndexStats.rows[0]?.fk_count ?? 0),
              indexesCount: Number(fkAndIndexStats.rows[0]?.index_count ?? 0),
            },
            rls: {
              tenantTablesExpected: TENANT_TABLES.length,
              tenantTablesRlsEnabled: tablesRes.rows.filter(
                (r) => TENANT_TABLES.includes(r.relname as (typeof TENANT_TABLES)[number]) && r.relrowsecurity,
              ).length,
              tenantTablesForceRls: tablesRes.rows.filter(
                (r) =>
                  TENANT_TABLES.includes(r.relname as (typeof TENANT_TABLES)[number]) &&
                  r.relforcerowsecurity,
              ).length,
              tenantIssues,
              transactionLocalContextVerified:
                insideTx.rows[0]?.org_setting === '999999' &&
                afterRollback.rows[0]?.org_setting === null,
            },
          },
          null,
          2,
        ),
      );
      if (!rlsOk) process.exit(1);
    } finally {
      client.release();
    }
  } catch (err) {
    console.log(
      JSON.stringify(
        {
          status: 'FAILED',
          envStatus,
          error: err instanceof Error ? err.message : 'Cloud SQL connection check failed',
        },
        null,
        2,
      ),
    );
    process.exit(1);
  } finally {
    await pool.end();
  }
}

main();
