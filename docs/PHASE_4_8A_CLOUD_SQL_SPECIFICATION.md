# PHASE 4.8A — Cloud SQL Staging Specification

> **Status:** Design & Preparation Specification Only (No Cloud SQL instance created or started). Matches verified PostgreSQL 18.7 schema (`31` tables, `58/58` `TIMESTAMPTZ`, `28` RLS + `FORCE RLS` tables).

---

## 1. Instance & PostgreSQL Security Configuration

| Parameter | Staging Specification | Rationale & Verification Alignment |
|---|---|---|
| **Engine Version** | `POSTGRES_18` (18.7) | Matches verified local PostgreSQL 18.7 target |
| **Instance Name** | `distributorap-staging-pg18` | Dedicated isolated staging instance (`asia-southeast1`) |
| **Database Name** | `distributorap_staging` | Separate from local `distributorap_dev` & future `distributorap_prod` |
| **Runtime Role** | `ai_studio_app_user` (`NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`) | DML-only (`REVOKE DELETE` on `shadow_pilot_documents`, `shadow_partner_onboardings`, `REVOKE UPDATE, DELETE` on `shadow_pilot_audit_logs`); owns `0` tables |
| **Migration Admin Role** | `postgres` (or dedicated admin role never present in Cloud Run runtime env) | Owns tables/triggers/functions; triggers remain `SECURITY INVOKER` (`prosecdef = false`) |
| **RLS Enforcement** | `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` on all 28 tenant tables | Transaction-local `set_config('app.current_org_id', ..., true)` via `withOrgRlsContext()` |
| **SSL / TLS** | `ENCRYPTED_ONLY` on instance + Unix socket via Cloud SQL Auth Proxy (Cloud Run) OR `SQL_SSL_MODE=verify-full` + `SQL_SSL_CA_PATH` over TCP/Private IP | Prevents plaintext DB traffic under all deployment paths |
| **Connection Pool (`pg.Pool`)** | `SQL_POOL_MAX=10` per Cloud Run container (`max_instances=3` -> `30` app connections max, comfortably below `db-g1-small` ~100 max connections leaving ~70 connections for admin/migrations/Cloud SQL agents) | Ensures Cloud Run autoscaling cannot exhaust Cloud SQL `max_connections` |
| **Session Timeouts & Timezone** | `-c timezone=UTC`, `SQL_STATEMENT_TIMEOUT_MS=30000`, `SQL_QUERY_TIMEOUT_MS=30000`, `SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS=60000` | Prevents runaway queries, abandoned RLS transactions, and non-UTC session skew ([index.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts#L24-L48)) |
| **Automated Backups & PITR** | Enabled: daily backup window `02:00` UTC, `retained_backups = 30`, **Point-in-Time Recovery (PITR)** with `7` days transaction log retention, `deletion_protection = true` | Enables <= 5 minute RPO transaction-log cloning (`archive_mode = on`) |
| **Maintenance Policy** | `maintenance_window` Sunday `03:00` UTC (`allow_update_track = stable`) | Off-peak low-traffic window |
| **Audit Flags & Monitoring** | `cloudsql.enable_pgaudit=on`, `log_connections=on`, `log_disconnections=on` | Feeds Cloud Logging audit trail and `DB_POOL_EXHAUSTION` monitoring |

---

## 2. Database Sizing Options & Trade-Offs (Workstream C1)

Current architecture runs **Gemini extraction and GCS streaming outside PostgreSQL transactions**, opening short-lived transactions (`withOrgRlsContext`) only for job state claims, metadata writes, deterministic matching, approvals, and distributed telemetry.

| Option | Machine Tier | Specs | Trade-Off Analysis | Best For |
|---|---|---|---|---|
| **Option 1: Minimal-Cost Staging** | `db-f1-micro` *(or `db-g1-small`)* (`ZONAL`, 10–20 GiB `PD_SSD`) | `db-f1-micro`: shared vCPU, 0.6 GiB RAM (~100 `max_connections` default; tight buffer cache)<br>`db-g1-small`: shared vCPU, 1.7 GiB RAM | Lowest fixed cost (~$10–$30/mo), Enterprise edition shared core; **no Google Cloud SLA**, higher latency variance under concurrent multi-instance tests if worker pushes burst. Sufficient for `max-instances=2`, `SQL_POOL_MAX=10`. | Minimal dev staging & manual QA checks |
| **Option 2: More Resilient Staging (Recommended for Pilot Simulation)** | `db-custom-2-4096` (`ZONAL` or `REGIONAL` HA optional) (`20–50 GiB PD_SSD`) | 2 dedicated vCPUs, 4.0 GiB RAM (~200+ connections cleanly, dedicated shared buffers, Google SLA eligible when non-shared-core) | Eliminates CPU-burst throttling during parallel 5–10 worker background tests and load/recovery clones; adds ~$90–$120/mo fixed cost (optional `REGIONAL` HA doubles compute + storage). | Multi-instance stress testing, restore drills, pre-pilot customer simulation |

**Recommendation:** Start Phase 4.8B staging with **`db-g1-small` (or `db-f1-micro` if strictly budget-minimal)** (`ZONAL`, `20 GiB` SSD, `deletion_protection=true`, PITR ON) capped at `Cloud Run max-instances=3` (`SQL_POOL_MAX=10`), and upgrade tier cleanly to `db-custom-2-4096` before high-concurrency load simulations.

---

## 3. Staging Migration Execution Plan (`0003`–`0007`, Workstream C2)

Do **not** execute against cloud yet. When authorized in Phase 4.8B, execute strictly in this forward-only order under migration administrator credentials (`postgres`, via Cloud SQL Auth Proxy):

1. **On-Demand Pre-Migration Backup:**
   ```bash
   gcloud sql backups create --instance=distributorap-staging-pg18 --project=<PROJECT_ID> --description="pre-migration-baseline"
   ```
2. **Migration Checksum Verification (Local Script Read-Only):**
   ```bash
   npx tsx scripts/verify-cloud-sql-readiness.ts
   ```
   Verify SHA-256 checksums for:
   - `0003_rls_policies.sql`
   - `0004_shadow_pilot_rls.sql`
   - `0005_phase_4_7_production_readiness.sql`
   - `0006_phase_4_7_1_hardening.sql`
   - `0007_phase_4_7_2_timestamptz_completion.sql`
3. **Pre-Migration Schema & Timezone Inspection:**
   Confirm `SELECT current_user;` is `postgres`, `SHOW TimeZone;` is `UTC` (default on Cloud SQL), base tables match Drizzle schema (`drizzle-kit push` / schema DDL cleanly applied under admin role), and `ai_studio_app_user` exists with `NOSUPERUSER NOBYPASSRLS`.
4. **Sequential Admin Migration Execution:**
   ```bash
   npx tsx scripts/apply-migration.ts src/db/migrations/0003_rls_policies.sql
   npx tsx scripts/apply-migration.ts src/db/migrations/0004_shadow_pilot_rls.sql
   npx tsx scripts/apply-migration.ts src/db/migrations/0005_phase_4_7_production_readiness.sql
   npx tsx scripts/apply-migration.ts src/db/migrations/0006_phase_4_7_1_hardening.sql
   npx tsx scripts/apply-migration.ts src/db/migrations/0007_phase_4_7_2_timestamptz_completion.sql
   ```
   *(Note: If base schema wasn't pushed yet on empty staging DB, run `npx drizzle-kit push` under `SQL_ADMIN_USER` first, then `0003`–`0007`.)*
5. **RLS & Column Verification:**
   Run `npm run db:check` under `ai_studio_app_user` (`31/31` tables, `28/28` RLS + `FORCE RLS`, `61` FKs, `53` indexes, `transactionLocalContextVerified: true`).
6. **Runtime Privilege & Readiness Verification:**
   Run `npx tsx scripts/verify-cloud-sql-readiness.ts` (`status: "COMPATIBLE"`, `runtimeOwnedTables: 0`, `rlsIssues: []`, `58/58` `TIMESTAMPTZ` verified).
7. **Application Smoke Test (Synthetic Only):**
   Hit `/api/health`, `/api/health/ready`, run `npm run shadow:smoke` in isolated staging workspace org, confirm GCS upload + signed URL + `readImmutableDocument` SHA-256 parity.
8. **Non-Destructive PITR Clone & Backup Restore Test:**
   Clone `distributorap-staging-pg18` to temporary clone `distributorap-staging-restore-verify` via `gcloud sql instances clone ... --point-in-time=...`, verify 31-table catalog & runtime RLS, record `SHADOW_BACKUP_VERIFIED_AT`, then delete the temporary clone.
9. **Roll-Forward Recovery Policy:**
   Never run destructive `DROP TABLE` / `DROP COLUMN` or rewrite applied migrations (`0003`–`0007`). If a bad revision deploys post-migration, roll back the Cloud Run traffic revision immediately while keeping the database forward-compatible and authoring an additive `0008_*.sql` fix.
