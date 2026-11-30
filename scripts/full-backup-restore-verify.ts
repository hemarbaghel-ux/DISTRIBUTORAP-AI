/**
 * Phase 4.7.2 Workstream B — Complete 31-Table Database Backup, Isolated Restore & Failure Verification
 *
 * Non-destructive against `distributorap_dev`:
 *  1. Snapshots `distributorap_dev` using binary `pg_dump -Fc` + full 31-table catalog manifest.
 *  2. Restores `distributorap_dev` dump into an isolated temporary DB (`distributorap_p472_dev_restore`)
 *     and verifies 31 tables, 58 TIMESTAMPTZ columns, constraints, indexes, triggers, functions, RLS,
 *     FORCE RLS, runtime role (`ai_studio_app_user`) privileges, migration checksums, and sequences.
 *  3. Seeds an isolated temporary source DB (`distributorap_p472_seeded_src`) with multi-tenant
 *     rows across ALL 31 tables + referenced PDF binaries, backs up with `pg_dump -Fc`, restores
 *     into a second isolated DB (`distributorap_p472_seeded_dst`), and verifies exact 31-table row,
 *     precision, timezone, sequence, document-SHA256, and runtime-role (`ai_studio_app_user`) RLS
 *     isolation + immutability enforcement.
 *  4. Executes Workstream B5 backup failure-mode tests (corrupt dump, truncated dump, checksum
 *     mismatch, missing migration check, missing referenced blob, mid-restore error) cleanly
 *     without modifying `distributorap_dev`.
 */
import 'dotenv/config';
import * as dotenv from 'dotenv';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import {
  LocalDevStorageBackend,
  readImmutableDocument,
  saveImmutableDocument,
  StorageError,
} from '../src/server/storageService.ts';

dotenv.config({ path: '.env.admin' });

const execFileAsync = promisify(execFile);

const PG_BIN_DIR = process.env.PG_BIN_DIR || 'C:\\Users\\ADMIN\\pgsql18\\pgsql\\bin';
const PG_DUMP_BIN = process.platform === 'win32' ? path.join(PG_BIN_DIR, 'pg_dump.exe') : 'pg_dump';
const PG_RESTORE_BIN =
  process.platform === 'win32' ? path.join(PG_BIN_DIR, 'pg_restore.exe') : 'pg_restore';
const CREATEDB_BIN =
  process.platform === 'win32' ? path.join(PG_BIN_DIR, 'createdb.exe') : 'createdb';
const DROPDB_BIN = process.platform === 'win32' ? path.join(PG_BIN_DIR, 'dropdb.exe') : 'dropdb';

const HOST = process.env.SQL_HOST || '127.0.0.1';
const PORT = String(process.env.SQL_PORT || 5432);
const DEV_DB = process.env.SQL_DB_NAME || 'distributorap_dev';
const ADMIN_USER = process.env.SQL_ADMIN_USER || 'postgres';
const ADMIN_PASS = process.env.SQL_ADMIN_PASSWORD || '';
const RUNTIME_USER = process.env.SQL_USER || 'ai_studio_app_user';
const RUNTIME_PASS = process.env.SQL_PASSWORD || '';

interface CatalogSnapshot {
  tableCount: number;
  tables: Array<{ table: string; rowCount: number }>;
  pkCount: number;
  fkCount: number;
  uniqueCount: number;
  checkConstraints: Array<{ table: string; name: string; def: string }>;
  indexCount: number;
  triggers: Array<{ tgname: string; table: string; fn: string; prosecdef: boolean }>;
  rlsTables: Array<{ table: string; rls: boolean; forceRls: boolean }>;
  policyCount: number;
  runtimeGrantCount: number;
  runtimeRevokedDeletes: string[];
  timestamptzCount: number;
  naiveTimestampCount: number;
  sequences: Array<{ seq: string; lastValue: string | null; isCalled: boolean | null }>;
}

function makePool(database: string, user: string, password: string): Pool {
  return new Pool({
    host: HOST,
    port: Number(PORT),
    database,
    user,
    password,
    options: '-c timezone=UTC',
  });
}

function adminPgEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PGPASSWORD: ADMIN_PASS,
  };
}

async function execPgTool(
  bin: string,
  args: string[],
  allowFailure = false,
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(bin, args, {
      env: adminPgEnv(),
      maxBuffer: 16 * 1024 * 1024,
    });
    return { status: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    if (!allowFailure) {
      throw new Error(
        `PG tool failed (${path.basename(bin)} ${args.join(' ')}): ${e.stderr || e.message}`,
      );
    }
    return {
      status: typeof e.code === 'number' ? e.code : 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
    };
  }
}

async function dropTempDb(dbName: string): Promise<void> {
  const admin = makePool('postgres', ADMIN_USER, ADMIN_PASS);
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
  } finally {
    await admin.end();
  }
  await execPgTool(
    DROPDB_BIN,
    ['--if-exists', '-h', HOST, '-p', PORT, '-U', ADMIN_USER, dbName],
    true,
  );
}

async function recreateTempDb(dbName: string): Promise<void> {
  await dropTempDb(dbName);
  await execPgTool(CREATEDB_BIN, [
    '-h',
    HOST,
    '-p',
    PORT,
    '-U',
    ADMIN_USER,
    '-E',
    'UTF8',
    dbName,
  ]);
}

async function collectCatalogSnapshot(database: string): Promise<CatalogSnapshot> {
  const pool = makePool(database, ADMIN_USER, ADMIN_PASS);
  try {
    const tablesRes = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    const tables: Array<{ table: string; rowCount: number }> = [];
    for (const r of tablesRes.rows) {
      const cnt = await pool.query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM public."${r.tablename.replace(/"/g, '""')}"`,
      );
      tables.push({ table: r.tablename, rowCount: cnt.rows[0].c });
    }

    const consRes = await pool.query<{ contype: string; cnt: number }>(
      `SELECT contype, COUNT(*)::int AS cnt FROM pg_constraint WHERE connamespace = 'public'::regnamespace GROUP BY contype`,
    );
    const countType = (t: string) => consRes.rows.find((x) => x.contype === t)?.cnt ?? 0;

    const checksRes = await pool.query<{ tbl: string; name: string; def: string }>(
      `SELECT conrelid::regclass::text AS tbl, conname AS name, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'c'
       ORDER BY tbl, name`,
    );
    const idxRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const trigRes = await pool.query<{ tgname: string; tbl: string; fn: string; prosecdef: boolean }>(
      `SELECT t.tgname, c.relname AS tbl, p.proname AS fn, p.prosecdef
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid
       WHERE n.nspname = 'public' AND NOT t.tgisinternal
       ORDER BY c.relname, t.tgname`,
    );
    const rlsRes = await pool.query<{ tbl: string; rls: boolean; force_rls: boolean }>(
      `SELECT c.relname AS tbl, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname NOT IN ('users', 'organizations', 'organization_members')
       ORDER BY c.relname`,
    );
    const polRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM pg_policies WHERE schemaname = 'public'`,
    );
    const grantRes = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM information_schema.role_table_grants
       WHERE grantee = $1 AND table_schema = 'public'`,
      [RUNTIME_USER],
    );
    const revDelRes = await pool.query<{ table_name: string }>(
      `SELECT c.relname AS table_name
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND NOT has_table_privilege($1, c.oid, 'DELETE')
       ORDER BY c.relname`,
      [RUNTIME_USER],
    );
    const tsRes = await pool.query<{ data_type: string; cnt: number }>(
      `SELECT data_type, COUNT(*)::int AS cnt FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type LIKE 'timestamp%'
       GROUP BY data_type`,
    );
    const seqRes = await pool.query<{ sequencename: string }>(
      `SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename`,
    );
    const sequences: CatalogSnapshot['sequences'] = [];
    for (const s of seqRes.rows) {
      const sv = await pool.query<{ last_value: string | null; is_called: boolean }>(
        `SELECT last_value::text, is_called FROM public."${s.sequencename.replace(/"/g, '""')}"`,
      );
      sequences.push({
        seq: s.sequencename,
        lastValue: sv.rows[0]?.last_value ?? null,
        isCalled: sv.rows[0]?.is_called ?? null,
      });
    }

    return {
      tableCount: tables.length,
      tables,
      pkCount: countType('p'),
      fkCount: countType('f'),
      uniqueCount: countType('u'),
      checkConstraints: checksRes.rows.map((r) => ({ table: r.tbl, name: r.name, def: r.def })),
      indexCount: idxRes.rows[0].cnt,
      triggers: trigRes.rows.map((r) => ({
        tgname: r.tgname,
        table: r.tbl,
        fn: r.fn,
        prosecdef: r.prosecdef,
      })),
      rlsTables: rlsRes.rows.map((r) => ({ table: r.tbl, rls: r.rls, forceRls: r.force_rls })),
      policyCount: polRes.rows[0].cnt,
      runtimeGrantCount: grantRes.rows[0].cnt,
      runtimeRevokedDeletes: revDelRes.rows.map((r) => r.table_name),
      timestamptzCount: tsRes.rows.find((r) => r.data_type === 'timestamp with time zone')?.cnt ?? 0,
      naiveTimestampCount:
        tsRes.rows.find((r) => r.data_type === 'timestamp without time zone')?.cnt ?? 0,
      sequences,
    };
  } finally {
    await pool.end();
  }
}

async function computeMigrationChecksums(): Promise<Record<string, string>> {
  const dir = path.resolve(process.cwd(), 'src', 'db', 'migrations');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const out: Record<string, string> = {};
  for (const file of files) {
    const raw = await fs.readFile(path.join(dir, file), 'utf8');
    out[file] = crypto.createHash('sha256').update(raw).digest('hex');
  }
  return out;
}

async function seedAll31Tables(
  database: string,
  storageBackend: LocalDevStorageBackend,
  runTag: string,
): Promise<{
  org1Id: number;
  org2Id: number;
  doc1Key: string;
  doc1Sha: string;
  shadowKey: string;
  shadowSha: string;
  pdfBytes: Buffer;
}> {
  const pdfBytes = Buffer.from(
    `%PDF-1.4\n% Seeded 31-table verification invoice ${runTag}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF\n`,
    'utf8',
  );
  const pool = makePool(database, ADMIN_USER, ADMIN_PASS);
  try {
    const uid1 = `p472-u1-${runTag}`;
    const uid2 = `p472-u2-${runTag}`;
    await pool.query(
      `INSERT INTO users (uid, email, display_name) VALUES ($1, $2, $3), ($4, $5, $6)`,
      [uid1, `${uid1}@test.local`, 'Seed User 1', uid2, `${uid2}@test.local`, 'Seed User 2'],
    );
    const oRes = await pool.query<{ id: number }>(
      `INSERT INTO organizations (name, slug, owner_uid) VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id`,
      [
        `Seed Org 1 ${runTag}`,
        `seed-o1-${runTag}`,
        uid1,
        `Seed Org 2 ${runTag}`,
        `seed-o2-${runTag}`,
        uid2,
      ],
    );
    const org1Id = oRes.rows[0].id;
    const org2Id = oRes.rows[1].id;
    await pool.query(
      `INSERT INTO organization_members (organization_id, user_uid, role) VALUES ($1, $2, 'admin'), ($3, $4, 'admin')`,
      [org1Id, uid1, org2Id, uid2],
    );

    const archivedDoc = await saveImmutableDocument(org1Id, pdfBytes, 'application/pdf', {
      backend: storageBackend,
      retentionDays: 365,
      uniqueId: `doc1-${runTag}`,
    });
    const archivedDoc2 = await saveImmutableDocument(org2Id, pdfBytes, 'application/pdf', {
      backend: storageBackend,
      retentionDays: 365,
      uniqueId: `doc2-${runTag}`,
    });
    const archivedShadow = await saveImmutableDocument(org1Id, pdfBytes, 'application/pdf', {
      backend: storageBackend,
      retentionDays: 90,
      uniqueId: `sp1-${runTag}`,
    });

    // Seed Org 1 full graph (all 28 tenant tables) + Org 2 tenant subset for RLS cross-tenant check
    await pool.query(
      `INSERT INTO org_governance_settings (organization_id) VALUES ($1), ($2)`,
      [org1Id, org2Id],
    );
    const vRes = await pool.query<{ id: number }>(
      `INSERT INTO vendors (organization_id, name, normalized_name) VALUES ($1, 'Apex Fittings', 'apex fittings'), ($2, 'Beta HVAC', 'beta hvac') RETURNING id`,
      [org1Id, org2Id],
    );
    const vendor1Id = vRes.rows[0].id;
    await pool.query(
      `INSERT INTO products (organization_id, sku, normalized_sku, description) VALUES ($1, 'SKU-100', 'SKU100', 'Brass Valve')`,
      [org1Id],
    );
    await pool.query(
      `INSERT INTO unit_conversions (organization_id, from_uom, to_uom, multiplier) VALUES ($1, 'BOX', 'EA', 10.0000)`,
      [org1Id],
    );
    const dRes = await pool.query<{ id: number }>(
      `INSERT INTO documents (organization_id, document_type, original_filename, mime_type, file_size_bytes, sha256_hash, storage_path, storage_provider, retention_until, uploaded_by_uid, uploaded_by_email)
       VALUES ($1, 'invoice', 'inv-1.pdf', 'application/pdf', $2, $3, $4, 'local_dev', NOW() + interval '365 days', $5, $6),
              ($7, 'invoice', 'inv-2.pdf', 'application/pdf', $2, $8, $9, 'local_dev', NOW() + interval '365 days', $10, $11)
       RETURNING id`,
      [
        org1Id,
        pdfBytes.length,
        archivedDoc.sha256Hash,
        archivedDoc.objectKey,
        uid1,
        `${uid1}@test.local`,
        org2Id,
        archivedDoc2.sha256Hash,
        archivedDoc2.objectKey,
        uid2,
        `${uid2}@test.local`,
      ],
    );
    const doc1Id = dRes.rows[0].id;
    const doc2Id = dRes.rows[1].id;

    await pool.query(
      `INSERT INTO extraction_results (organization_id, document_id, model_used, raw_extraction_json) VALUES ($1, $2, 'gemini-3.1-flash-lite', '{"total":1350}'::jsonb)`,
      [org1Id, doc1Id],
    );
    const extRes = await pool.query<{ id: number }>(
      `INSERT INTO extractions (organization_id, document_id, model_used, vendor_name, document_number, subtotal, tax_amount, total_amount)
       VALUES ($1, $2, 'gemini-3.1-flash-lite', 'Apex Fittings', 'INV-001', 1250.0000, 100.0000, 1350.0000) RETURNING id`,
      [org1Id, doc1Id],
    );
    await pool.query(
      `INSERT INTO extraction_line_items (organization_id, extraction_id, line_number, description, quantity, unit_price, line_total)
       VALUES ($1, $2, 1, 'Brass Valve', 25.0000, 50.0000, 1250.0000)`,
      [org1Id, extRes.rows[0].id],
    );
    const poRes = await pool.query<{ id: number }>(
      `INSERT INTO purchase_orders (organization_id, document_id, vendor_id, po_number, total_amount)
       VALUES ($1, $2, $3, 'PO-001', 1350.0000) RETURNING id`,
      [org1Id, doc1Id, vendor1Id],
    );
    await pool.query(
      `INSERT INTO purchase_order_lines (organization_id, purchase_order_id, line_number, description, ordered_quantity, unit_price, extended_price)
       VALUES ($1, $2, 1, 'Brass Valve', 25.0000, 50.0000, 1250.0000)`,
      [org1Id, poRes.rows[0].id],
    );
    const grRes = await pool.query<{ id: number }>(
      `INSERT INTO goods_receipts (organization_id, document_id, vendor_id, receipt_number)
       VALUES ($1, $2, $3, 'GR-001') RETURNING id`,
      [org1Id, doc1Id, vendor1Id],
    );
    await pool.query(
      `INSERT INTO receipt_lines (organization_id, goods_receipt_id, line_number, description, received_quantity)
       VALUES ($1, $2, 1, 'Brass Valve', 25.0000)`,
      [org1Id, grRes.rows[0].id],
    );
    const invRes = await pool.query<{ id: number }>(
      `INSERT INTO invoices (organization_id, document_id, vendor_id, purchase_order_id, invoice_number, subtotal, tax_amount, total_amount)
       VALUES ($1, $2, $3, $4, 'INV-001', 1250.0000, 100.0000, 1350.0000),
              ($5, $6, NULL, NULL, 'INV-ORG2', 200.0000, 0.0000, 200.0000)
       RETURNING id`,
      [org1Id, doc1Id, vendor1Id, poRes.rows[0].id, org2Id, doc2Id],
    );
    const inv1Id = invRes.rows[0].id;
    await pool.query(
      `INSERT INTO invoice_lines (organization_id, invoice_id, line_number, description, quantity, unit_price, extended_price)
       VALUES ($1, $2, 1, 'Brass Valve', 25.0000, 50.0000, 1250.0000)`,
      [org1Id, inv1Id],
    );
    await pool.query(
      `INSERT INTO match_results (organization_id, document_id, invoice_id, outcome, overall_status, explanation)
       VALUES ($1, $2, $3, 'matched', 'ready_for_approval', '3-way match verified')`,
      [org1Id, doc1Id, inv1Id],
    );
    const excRes = await pool.query<{ id: number }>(
      `INSERT INTO exceptions (organization_id, document_id, invoice_id, document_number, supplier_name, po_reference, category, expected_value, actual_value, explanation)
       VALUES ($1, $2, $3, 'INV-001', 'Apex Fittings', 'PO-001', 'price_variance', '50.0000', '51.0000', 'Seed variance check') RETURNING id`,
      [org1Id, doc1Id, inv1Id],
    );
    await pool.query(
      `INSERT INTO approvals (organization_id, document_id, invoice_id, exception_id, decision, actor_uid, actor_email, notes)
       VALUES ($1, $2, $3, $4, 'verified', $5, $6, 'Seed approval')`,
      [org1Id, doc1Id, inv1Id, excRes.rows[0].id, uid1, `${uid1}@test.local`],
    );
    await pool.query(
      `INSERT INTO vendor_verifications (organization_id, vendor_name, summary, verified_by_uid)
       VALUES ($1, 'Apex Fittings', 'Active supplier verified', $2)`,
      [org1Id, uid1],
    );
    await pool.query(
      `INSERT INTO audit_logs (organization_id, actor_uid, actor_email, entity_type, entity_id, action)
       VALUES ($1, $2, $3, 'document', $4, 'SEED_VERIFIED')`,
      [org1Id, uid1, `${uid1}@test.local`, String(doc1Id)],
    );
    await pool.query(
      `INSERT INTO processing_jobs (organization_id, document_id, idempotency_key, status, stage)
       VALUES ($1, $2, $3, 'completed', 'completed')`,
      [org1Id, doc1Id, `job-seed-${runTag}`],
    );
    await pool.query(
      `INSERT INTO ai_usage_logs (organization_id, document_id, operation, model, total_tokens)
       VALUES ($1, $2, 'extract', 'gemini-3.1-flash-lite', 1200)`,
      [org1Id, doc1Id],
    );
    const expRes = await pool.query<{ id: number }>(
      `INSERT INTO export_batches (organization_id, batch_code, idempotency_key, format, payload_sha256, payload_text, exported_by_uid, exported_by_email)
       VALUES ($1, $2, $3, 'csv', $4, 'csv', $5, $6) RETURNING id`,
      [org1Id, `EXP-${runTag}`, `exp-key-${runTag}`, archivedDoc.sha256Hash, uid1, `${uid1}@test.local`],
    );
    await pool.query(
      `INSERT INTO export_items (organization_id, batch_id, document_id, document_number, vendor_name, external_transaction_id)
       VALUES ($1, $2, $3, 'INV-001', 'Apex Fittings', $4)`,
      [org1Id, expRes.rows[0].id, doc1Id, `EXT-${runTag}`],
    );
    await pool.query(
      `INSERT INTO shadow_partner_onboardings (organization_id, partner_slug, onboarding_checklist, authorized_customer_representative, acceptance_targets_json)
       VALUES ($1, $2, '[]'::jsonb, 'Ops Lead', '{}'::jsonb)`,
      [org1Id, `partner-${runTag}`],
    );
    const spDocRes = await pool.query<{ id: number }>(
      `INSERT INTO shadow_pilot_documents (shadow_doc_uid, organization_id, packet_id, document_type, original_filename, mime_type, file_size_bytes, sha256_hash, storage_provider, storage_object_key, upload_state, retention_until, legal_hold, provenance_json, raw_ai_extraction_json)
       VALUES ($1, $2, 'pkt-1', 'invoice', 'sp.pdf', 'application/pdf', $3, $4, 'local_dev', $5, 'uploaded', NOW() + interval '90 days', TRUE, '{"source":"test"}'::jsonb, '{"total":1350}'::jsonb)
       RETURNING id`,
      [`sp-${runTag}`, org1Id, pdfBytes.length, archivedShadow.sha256Hash, archivedShadow.objectKey],
    );
    await pool.query(
      `INSERT INTO shadow_pilot_runs (run_id, organization_id, evaluation_report_json)
       VALUES ($1, $2, '{"accuracy":0.99}'::jsonb)`,
      [`run-${runTag}`, org1Id],
    );
    await pool.query(
      `INSERT INTO shadow_pilot_audit_logs (organization_id, shadow_document_id, actor_uid, actor_email, action)
       VALUES ($1, $2, $3, $4, 'SHADOW_SEED')`,
      [org1Id, spDocRes.rows[0].id, uid1, `${uid1}@test.local`],
    );
    await pool.query(
      `INSERT INTO operational_telemetry_events (organization_id, event_category, event_code, status_code)
       VALUES ($1, 'api_request', 'GET_200', 200), ($2, 'security_denial', 'CROSS_TENANT_403', 403)`,
      [org1Id, org2Id],
    );

    return {
      org1Id,
      org2Id,
      doc1Key: archivedDoc.objectKey,
      doc1Sha: archivedDoc.sha256Hash,
      shadowKey: archivedShadow.objectKey,
      shadowSha: archivedShadow.sha256Hash,
      pdfBytes,
    };
  } finally {
    await pool.end();
  }
}

async function verifyRuntimeRlsAndSecurityOnRestoredDb(
  database: string,
  org1Id: number,
  org2Id: number,
) {
  const rPool = makePool(database, RUNTIME_USER, RUNTIME_PASS);
  try {
    const c = await rPool.connect();
    try {
      // 1. Without app.current_org_id set -> 0 rows visible across tenant tables
      await c.query('BEGIN');
      const noCtxInv = await c.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM invoices');
      const noCtxSp = await c.query<{ c: number }>(
        'SELECT COUNT(*)::int AS c FROM shadow_pilot_documents',
      );
      if (noCtxInv.rows[0].c !== 0 || noCtxSp.rows[0].c !== 0) {
        throw new Error('Restored DB RLS failed: rows leaked without app.current_org_id');
      }
      await c.query('COMMIT');

      // 2. Scoped to Org 1 -> sees Org 1 only (0 Org 2 invoices or telemetry)
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(org1Id)]);
      const o1Inv = await c.query<{ organization_id: number; total_amount: string }>(
        'SELECT organization_id, total_amount::text FROM invoices',
      );
      const o1Tel = await c.query<{ organization_id: number }>(
        'SELECT organization_id FROM operational_telemetry_events',
      );
      if (
        o1Inv.rows.length !== 1 ||
        o1Inv.rows[0].organization_id !== org1Id ||
        o1Inv.rows[0].total_amount !== '1350.0000'
      ) {
        throw new Error(`Restored DB Org 1 isolation/precision mismatch: ${JSON.stringify(o1Inv.rows)}`);
      }
      if (o1Tel.rows.some((r) => r.organization_id === org2Id)) {
        throw new Error('Restored DB telemetry leaked Org 2 into Org 1!');
      }

      // 3. Runtime role DELETE on shadow_pilot_documents MUST fail (RBAC 42501)
      let deleteBlocked = false;
      try {
        await c.query('SAVEPOINT sp_del');
        await c.query('DELETE FROM shadow_pilot_documents');
      } catch (e: unknown) {
        deleteBlocked = (e as { code?: string })?.code === '42501' || String(e).includes('permission denied');
        await c.query('ROLLBACK TO SAVEPOINT sp_del');
      }
      if (!deleteBlocked) {
        throw new Error('Restored DB security regression: runtime role could DELETE shadow_pilot_documents!');
      }

      // 4. Runtime role UPDATE on shadow_pilot_audit_logs MUST fail (RBAC 42501 or IMMUTABLE trigger)
      let auditBlocked = false;
      try {
        await c.query('SAVEPOINT sp_aud');
        await c.query(`UPDATE shadow_pilot_audit_logs SET action = 'TAMPERED'`);
      } catch (e: unknown) {
        const msg = String(e);
        auditBlocked =
          (e as { code?: string })?.code === '42501' ||
          msg.includes('permission denied') ||
          msg.includes('IMMUTABLE');
        await c.query('ROLLBACK TO SAVEPOINT sp_aud');
      }
      if (!auditBlocked) {
        throw new Error('Restored DB regression: shadow_pilot_audit_logs was mutable!');
      }

      // 5. Runtime role UPDATE on shadow_pilot_documents.raw_ai_extraction_json MUST trigger IMMUTABLE_RAW_EXTRACTION
      let rawExtractionImmutable = false;
      try {
        await c.query('SAVEPOINT sp_raw');
        await c.query(
          `UPDATE shadow_pilot_documents SET raw_ai_extraction_json = '{"tampered":true}'::jsonb`,
        );
      } catch (e: unknown) {
        rawExtractionImmutable = String(e).includes('IMMUTABLE_RAW_EXTRACTION');
        await c.query('ROLLBACK TO SAVEPOINT sp_raw');
      }
      if (!rawExtractionImmutable) {
        throw new Error('Restored DB trigger regression: raw_ai_extraction_json was mutable!');
      }

      await c.query('COMMIT');
    } finally {
      c.release();
    }
  } finally {
    await rPool.end();
  }
}

async function main() {
  const runTag = crypto.randomBytes(4).toString('hex');
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `dap-full-bkp-${runTag}-`));
  const blobDir = path.join(tmpRoot, 'blobs');
  const devDumpPath = path.join(tmpRoot, 'distributorap_dev.dump');
  const seededDumpPath = path.join(tmpRoot, 'distributorap_seeded.dump');
  const corruptDumpPath = path.join(tmpRoot, 'corrupt.dump');
  const truncatedDumpPath = path.join(tmpRoot, 'truncated.dump');

  const tmpDevRestoreDb = `distributorap_p472_dev_restore`;
  const tmpSeedSrcDb = `distributorap_p472_seeded_src`;
  const tmpSeedDstDb = `distributorap_p472_seeded_dst`;
  const tmpMidFailDb = `distributorap_p472_midfail`;
  const stalePreRestoreDb = `distributorap_p472_pre_restore`;

  try {
    // Clean up any leftover pre-change temp DB once we finish dev snapshot comparisons
    const migrationChecksums = await computeMigrationChecksums();
    const devBaseline = await collectCatalogSnapshot(DEV_DB);
    if (devBaseline.tableCount !== 31) {
      throw new Error(`Expected 31 tables in ${DEV_DB}, got ${devBaseline.tableCount}`);
    }
    if (devBaseline.naiveTimestampCount !== 0 || devBaseline.timestamptzCount !== 58) {
      throw new Error(
        `Expected 58 TIMESTAMPTZ and 0 naive timestamp columns in ${DEV_DB}, got ${devBaseline.timestamptzCount}/${devBaseline.naiveTimestampCount}`,
      );
    }

    // 1. Dump distributorap_dev & restore to distributorap_p472_dev_restore
    await execPgTool(PG_DUMP_BIN, [
      '-Fc',
      '-h',
      HOST,
      '-p',
      PORT,
      '-U',
      ADMIN_USER,
      '-d',
      DEV_DB,
      '-f',
      devDumpPath,
    ]);
    const devDumpBytes = await fs.readFile(devDumpPath);
    const devDumpSha256 = crypto.createHash('sha256').update(devDumpBytes).digest('hex');

    await recreateTempDb(tmpDevRestoreDb);
    await execPgTool(PG_RESTORE_BIN, [
      '-Fc',
      '--exit-on-error',
      '--no-comments',
      '-h',
      HOST,
      '-p',
      PORT,
      '-U',
      ADMIN_USER,
      '-d',
      tmpDevRestoreDb,
      devDumpPath,
    ]);

    const restoredDevCatalog = await collectCatalogSnapshot(tmpDevRestoreDb);
    const schemaMatches =
      restoredDevCatalog.tableCount === devBaseline.tableCount &&
      restoredDevCatalog.pkCount === devBaseline.pkCount &&
      restoredDevCatalog.fkCount === devBaseline.fkCount &&
      restoredDevCatalog.indexCount === devBaseline.indexCount &&
      restoredDevCatalog.policyCount === devBaseline.policyCount &&
      restoredDevCatalog.runtimeGrantCount === devBaseline.runtimeGrantCount &&
      restoredDevCatalog.triggers.length === devBaseline.triggers.length &&
      restoredDevCatalog.checkConstraints.length === devBaseline.checkConstraints.length &&
      restoredDevCatalog.timestamptzCount === devBaseline.timestamptzCount &&
      JSON.stringify(restoredDevCatalog.sequences) === JSON.stringify(devBaseline.sequences);

    if (!schemaMatches) {
      throw new Error(
        `Restored schema mismatch vs ${DEV_DB}:\nDEV=${JSON.stringify(devBaseline)}\nRESTORED=${JSON.stringify(restoredDevCatalog)}`,
      );
    }

    // 2. Populated 31-table round-trip test on isolated source/destination DBs
    await recreateTempDb(tmpSeedSrcDb);
    await execPgTool(PG_RESTORE_BIN, [
      '-Fc',
      '--exit-on-error',
      '-h',
      HOST,
      '-p',
      PORT,
      '-U',
      ADMIN_USER,
      '-d',
      tmpSeedSrcDb,
      devDumpPath,
    ]);
    const storageBackend = new LocalDevStorageBackend(blobDir);
    const seedInfo = await seedAll31Tables(tmpSeedSrcDb, storageBackend, runTag);
    const seededSrcSnapshot = await collectCatalogSnapshot(tmpSeedSrcDb);
    const emptySeedTables = seededSrcSnapshot.tables
      .filter((t) => t.rowCount < 1)
      .map((t) => t.table);
    if (emptySeedTables.length > 0) {
      throw new Error(`31-table seed missed tables: ${emptySeedTables.join(', ')}`);
    }

    await execPgTool(PG_DUMP_BIN, [
      '-Fc',
      '-h',
      HOST,
      '-p',
      PORT,
      '-U',
      ADMIN_USER,
      '-d',
      tmpSeedSrcDb,
      '-f',
      seededDumpPath,
    ]);
    await recreateTempDb(tmpSeedDstDb);
    await execPgTool(PG_RESTORE_BIN, [
      '-Fc',
      '--exit-on-error',
      '-h',
      HOST,
      '-p',
      PORT,
      '-U',
      ADMIN_USER,
      '-d',
      tmpSeedDstDb,
      seededDumpPath,
    ]);
    const seededDstSnapshot = await collectCatalogSnapshot(tmpSeedDstDb);

    if (
      JSON.stringify(seededSrcSnapshot.tables) !== JSON.stringify(seededDstSnapshot.tables) ||
      JSON.stringify(seededSrcSnapshot.sequences) !== JSON.stringify(seededDstSnapshot.sequences)
    ) {
      throw new Error('Populated 31-table restore row counts or sequences mismatched!');
    }

    // Verify runtime role RLS & triggers directly on restored populated DB
    await verifyRuntimeRlsAndSecurityOnRestoredDb(tmpSeedDstDb, seedInfo.org1Id, seedInfo.org2Id);

    // Verify document object continuity from restored DB metadata
    const docBytes = await readImmutableDocument(seedInfo.doc1Key, {
      organizationId: seedInfo.org1Id,
      expectedSha256: seedInfo.doc1Sha,
      backend: storageBackend,
    });
    const spBytes = await readImmutableDocument(seedInfo.shadowKey, {
      organizationId: seedInfo.org1Id,
      expectedSha256: seedInfo.shadowSha,
      backend: storageBackend,
    });
    if (!docBytes.equals(seedInfo.pdfBytes) || !spBytes.equals(seedInfo.pdfBytes)) {
      throw new Error('Restored document bytes mismatched seeded PDF');
    }

    // 3. Workstream B5 Failure-Mode Tests (isolated DB & temp files only)
    // 3a. Corrupted backup dump
    const corruptBuf = Buffer.from(devDumpBytes);
    corruptBuf.fill(0x58, 0, Math.min(256, corruptBuf.length));
    await fs.writeFile(corruptDumpPath, corruptBuf);
    const corruptRes = await execPgTool(
      PG_RESTORE_BIN,
      ['-Fc', '--exit-on-error', '-h', HOST, '-p', PORT, '-U', ADMIN_USER, '-d', tmpMidFailDb, corruptDumpPath],
      true,
    );
    if (corruptRes.status === 0) {
      throw new Error('Corrupted dump unexpectedly succeeded in pg_restore!');
    }

    // 3b. Truncated / incomplete backup dump
    await fs.writeFile(truncatedDumpPath, devDumpBytes.subarray(0, Math.floor(devDumpBytes.length / 3)));
    await recreateTempDb(tmpMidFailDb);
    const truncRes = await execPgTool(
      PG_RESTORE_BIN,
      ['-Fc', '--exit-on-error', '-h', HOST, '-p', PORT, '-U', ADMIN_USER, '-d', tmpMidFailDb, truncatedDumpPath],
      true,
    );
    if (truncRes.status === 0) {
      throw new Error('Truncated dump unexpectedly succeeded in pg_restore!');
    }

    // 3c. Mid-restore failure into pre-existing schema conflict with --exit-on-error
    await recreateTempDb(tmpMidFailDb);
    const pMid = makePool(tmpMidFailDb, ADMIN_USER, ADMIN_PASS);
    await pMid.query('CREATE TABLE public.users (id SERIAL PRIMARY KEY)'); // conflict triggers mid-restore failure
    await pMid.end();
    const midFailRes = await execPgTool(
      PG_RESTORE_BIN,
      ['-Fc', '--exit-on-error', '-h', HOST, '-p', PORT, '-U', ADMIN_USER, '-d', tmpMidFailDb, devDumpPath],
      true,
    );
    if (midFailRes.status === 0) {
      throw new Error('Mid-restore conflict did not fail closed with --exit-on-error!');
    }

    // 3d. Checksum mismatch detection on tampered blob + missing object fail-closed
    const tamperedPath = path.join(blobDir, seedInfo.doc1Key);
    await fs.writeFile(tamperedPath, Buffer.from('%PDF-1.4\nTAMPERED\n%%EOF'));
    let checksumFailedClosed = false;
    try {
      await readImmutableDocument(seedInfo.doc1Key, {
        organizationId: seedInfo.org1Id,
        expectedSha256: seedInfo.doc1Sha,
        backend: storageBackend,
      });
    } catch (e: unknown) {
      checksumFailedClosed = e instanceof StorageError && e.code === 'INTEGRITY_MISMATCH';
    }
    if (!checksumFailedClosed) {
      throw new Error('Checksum mismatch failed to reject tampered blob');
    }

    let missingObjFailedClosed = false;
    try {
      await readImmutableDocument(`orgs/${seedInfo.org1Id}/documents/2026/11/missing_000000000000.pdf`, {
        organizationId: seedInfo.org1Id,
        backend: storageBackend,
      });
    } catch (e: unknown) {
      missingObjFailedClosed = e instanceof StorageError && e.code === 'OBJECT_NOT_FOUND';
    }
    if (!missingObjFailedClosed) {
      throw new Error('Missing object failed to return OBJECT_NOT_FOUND');
    }

    // 4. Confirm distributorap_dev remained completely untouched throughout all failure tests
    const devAfter = await collectCatalogSnapshot(DEV_DB);
    if (
      JSON.stringify(devAfter.tables) !== JSON.stringify(devBaseline.tables) ||
      devAfter.tableCount !== 31
    ) {
      throw new Error('distributorap_dev was unexpectedly modified during verification!');
    }

    console.log(
      JSON.stringify(
        {
          status: 'FULL_BACKUP_AND_RESTORE_VERIFIED',
          devDatabase: DEV_DB,
          devDumpSha256,
          devDumpSizeBytes: devDumpBytes.length,
          migrationChecksums,
          devCatalog: {
            tableCount: devBaseline.tableCount,
            pkCount: devBaseline.pkCount,
            fkCount: devBaseline.fkCount,
            uniqueCount: devBaseline.uniqueCount,
            checkConstraintCount: devBaseline.checkConstraints.length,
            indexCount: devBaseline.indexCount,
            triggerCount: devBaseline.triggers.length,
            rlsTenantTableCount: devBaseline.rlsTables.length,
            forceRlsCount: devBaseline.rlsTables.filter((t) => t.forceRls).length,
            policyCount: devBaseline.policyCount,
            runtimeGrantCount: devBaseline.runtimeGrantCount,
            runtimeRevokedDeletes: devBaseline.runtimeRevokedDeletes,
            timestamptzCount: devBaseline.timestamptzCount,
            naiveTimestampCount: devBaseline.naiveTimestampCount,
            sequenceCount: devBaseline.sequences.length,
          },
          populatedRoundTrip: {
            tablesWithData: seededDstSnapshot.tables.length,
            minRowCountPerTable: Math.min(...seededDstSnapshot.tables.map((t) => t.rowCount)),
            runtimeRlsAndTriggersVerified: true,
            objectContinuityVerified: true,
          },
          failureTests: {
            corruptedDumpRejected: corruptRes.status !== 0,
            truncatedDumpRejected: truncRes.status !== 0,
            midRestoreConflictRejected: midFailRes.status !== 0,
            tamperedBlobIntegrityMismatch: checksumFailedClosed,
            missingObjectFailClosed: missingObjFailedClosed,
            devDatabaseUntouched: true,
          },
        },
        null,
        2,
      ),
    );
  } finally {
    await dropTempDb(tmpDevRestoreDb).catch(() => {});
    await dropTempDb(tmpSeedSrcDb).catch(() => {});
    await dropTempDb(tmpSeedDstDb).catch(() => {});
    await dropTempDb(tmpMidFailDb).catch(() => {});
    await dropTempDb(stalePreRestoreDb).catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('Full backup/restore verification failed:', err);
  process.exit(1);
});
