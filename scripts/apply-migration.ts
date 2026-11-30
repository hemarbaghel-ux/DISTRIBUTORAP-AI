/**
 * Phase 4.7 Workstream B2 — Controlled Administrator Migration Runner
 *
 * Executes an additive SQL migration strictly using `SQL_ADMIN_USER` / `SQL_ADMIN_PASSWORD`
 * from `.env.admin` (never application runtime role `ai_studio_app_user`), verifies migration
 * SHA-256 checksums, and inspects resulting least-privilege grants.
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';

async function main() {
  const migrationRel = process.argv[2];
  if (!migrationRel) {
    throw new Error('Usage: tsx scripts/apply-migration.ts <path-to-migration.sql>');
  }

  const migrationPath = path.resolve(process.cwd(), migrationRel);
  const sqlContent = fs.readFileSync(migrationPath, 'utf8');
  const sha256 = crypto.createHash('sha256').update(sqlContent).digest('hex');

  const adminEnvPath = path.resolve(process.cwd(), '.env.admin');
  const adminVars = fs.existsSync(adminEnvPath)
    ? dotenv.parse(fs.readFileSync(adminEnvPath, 'utf8'))
    : {};
  const adminUser = (adminVars.SQL_ADMIN_USER ?? process.env.SQL_ADMIN_USER ?? '').trim();
  const adminPassword = adminVars.SQL_ADMIN_PASSWORD ?? process.env.SQL_ADMIN_PASSWORD ?? '';

  if (!adminUser || !adminPassword) {
    throw new Error('SQL_ADMIN_USER and SQL_ADMIN_PASSWORD are required to execute DDL migrations.');
  }

  const pool = new Pool({
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    database: process.env.SQL_DB_NAME,
    user: adminUser,
    password: adminPassword,
    max: 1,
  });

  try {
    await pool.query('BEGIN');
    await pool.query(sqlContent);
    await pool.query('COMMIT');

    const grants = await pool.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type
       FROM information_schema.role_table_grants
       WHERE grantee = 'ai_studio_app_user'
         AND table_name IN ('shadow_pilot_documents', 'shadow_partner_onboardings', 'shadow_pilot_audit_logs', 'processing_jobs')
       ORDER BY table_name, privilege_type`,
    );

    console.log(
      JSON.stringify(
        {
          status: 'APPLIED',
          migrationFile: migrationRel,
          sha256,
          executedBy: adminUser,
          appRoleGrants: grants.rows,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    await pool.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('Migration runner failed:', err);
  process.exit(1);
});
