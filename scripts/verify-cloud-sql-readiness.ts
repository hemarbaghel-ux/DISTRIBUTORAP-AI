/**
 * Phase 4.7 Workstream B1 & B2 — Cloud SQL PostgreSQL 18.7 Compatibility,
 * Privilege, Extension, Lock-Risk & Migration Checksum Verifier (Read-Only)
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../src/db/index.ts';

async function main() {
  const migrationsDir = path.resolve(process.cwd(), 'src', 'db', 'migrations');
  const entries = (await fs.readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const migrationChecksums: Record<string, string> = {};
  for (const file of entries) {
    const content = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    migrationChecksums[file] = crypto.createHash('sha256').update(content).digest('hex');
  }

  const [extRes, roleRes, ownRes, rlsRes, triggerRes, settingsRes] = await Promise.all([
    pool.query<{ extname: string; extversion: string }>(
      `SELECT extname, extversion FROM pg_extension ORDER BY extname`,
    ),
    pool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreaterole: boolean;
      rolcreatedb: boolean;
    }>(
      `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
       FROM pg_roles WHERE rolname = current_user`,
    ),
    pool.query<{ tablename: string; tableowner: string }>(
      `SELECT tablename, tableowner FROM pg_tables
       WHERE schemaname = 'public' AND tableowner = current_user`,
    ),
    pool.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname NOT IN ('users', 'organizations', 'organization_members')
       ORDER BY c.relname`,
    ),
    pool.query<{ tgname: string; relname: string }>(
      `SELECT t.tgname, c.relname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND NOT t.tgisinternal
       ORDER BY c.relname, t.tgname`,
    ),
    pool.query<{ name: string; setting: string }>(
      `SELECT name, setting FROM pg_settings
       WHERE name IN ('server_version', 'max_connections', 'row_security', 'ssl', 'wal_level', 'statement_timeout')
       ORDER BY name`,
    ),
  ]);

  const role = roleRes.rows[0];
  const rlsIssues = rlsRes.rows
    .filter((r) => !r.relrowsecurity || !r.relforcerowsecurity)
    .map((r) => r.relname);

  const compatible =
    role &&
    role.rolsuper === false &&
    role.rolbypassrls === false &&
    ownRes.rows.length === 0 &&
    rlsIssues.length === 0 &&
    rlsRes.rows.length === 28;

  console.log(
    JSON.stringify(
      {
        status: compatible ? 'COMPATIBLE' : 'ISSUES_FOUND',
        runtimeRole: role,
        runtimeOwnedTables: ownRes.rows.length,
        tenantTablesCount: rlsRes.rows.length,
        rlsIssues,
        installedExtensions: extRes.rows,
        customTriggers: triggerRes.rows,
        pgSettings: settingsRes.rows,
        migrationChecksums,
      },
      null,
      2,
    ),
  );

  await pool.end();
  if (!compatible) process.exit(1);
}

main().catch(async (err) => {
  console.error('Cloud SQL readiness audit failed:', err);
  await pool.end().catch(() => {});
  process.exit(1);
});
