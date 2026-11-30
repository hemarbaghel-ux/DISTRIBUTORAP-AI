# PHASE 4.8A.1 — Cloud SQL Architecture & Authentication Corrections (`distributorap-ai`)

> **Target Spec:** `distributorap-ai` / `asia-southeast1` (Singapore) / PostgreSQL 18 (`POSTGRES_18`) / Staging

---

## 1. Resolution of Phase 4.8A Cloud SQL Edition & Machine-Type Ambiguity

Official Cloud SQL documentation verification confirmed the critical omission from Phase 4.8A:
1. **Edition Support in `asia-southeast1`:** Both **Cloud SQL Enterprise** (`ENTERPRISE`) and **Cloud SQL Enterprise Plus** (`ENTERPRISE_PLUS`) support PostgreSQL 18 (`POSTGRES_18`) in `asia-southeast1`.
2. **PostgreSQL 18 Default Trap:** Creating a `POSTGRES_18` instance without explicitly specifying `edition = "ENTERPRISE"` defaults to **`ENTERPRISE_PLUS`**, which **does NOT support** `db-f1-micro`, `db-g1-small`, or `db-custom-2-4096` — Enterprise Plus requires predefined `db-perf-optimized-N-*` series starting at `db-perf-optimized-N-2` (`2` vCPUs, `16 GiB` RAM, 1:8 ratio, higher rate + Data Cache).
3. **Correction Applied:** [infra/staging/main.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/main.tf) and [variables.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/variables.tf) now explicitly declare **`edition = var.sql_edition`** defaulting to **`"ENTERPRISE"`**, ensuring valid compatibility across `db-f1-micro`, `db-g1-small`, and `db-custom-2-4096`.

---

## 2. Corrected Staging Cloud SQL Specification

| Parameter | Corrected Setting | Notes |
|---|---|---|
| **Cloud SQL Edition** | **`ENTERPRISE`** | Supports low-cost shared-core & flexible `db-custom-*` for staging (`99.95%` SLA on HA dedicated) |
| **PostgreSQL Version** | `POSTGRES_18` (18.7 parity) | Matches `distributorap_dev` |
| **Machine Series & Tier** | Baseline: `db-g1-small` (or `db-f1-micro` for strict minimal)<br>Simulation upgrade: `db-custom-2-4096` (General Purpose) | Shared-core has no SLA & cannot use CUDs; upgrade to `db-custom-2-4096` for concurrency/pilot simulation |
| **Region & Zone Strategy** | `asia-southeast1`, `availability_type = "ZONAL"` | Colocated with Cloud Run & GCS; Regional HA deferred to production (`2x` compute/storage) |
| **Storage & Autoresize** | `PD_SSD`, `20 GiB`, `disk_autoresize = true` | Remember SSD allocations cannot shrink once expanded |
| **Backups & PITR** | Automated daily `02:00` UTC, `retained_backups = 30`, **PITR enabled** (`transaction_log_retention_days = 7`) | Enables `archive_mode = on` & `<= 5 min` RPO PITR clones |
| **Deletion Protection & Encryption** | `deletion_protection = true` + Google-managed encryption at rest + `ssl_mode = ENCRYPTED_ONLY` | Prevents accidental instance drops |
| **Database Flags** | `cloudsql.enable_pgaudit = on`, `log_connections = on`, `log_disconnections = on` | Full audit visibility |
| **Pool & Session Hardening** | `-c timezone=UTC`, `SQL_POOL_MAX=10`, `SQL_STATEMENT_TIMEOUT_MS=30000`, `SQL_QUERY_TIMEOUT_MS=30000`, `SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS=60000` | Enforced in [index.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts); capped below `max_connections` (~100) across `maxScale=3` |
| **Tenant & Role Preservation** | Runtime: `ai_studio_app_user` (`NOSUPERUSER NOBYPASSRLS`, `0` owned tables)<br>Admin: `postgres` (migrations only)<br>RLS: `28/28` tenant `FORCE ROW LEVEL SECURITY`<br>Migrations: `0003`–`0007` preserved verbatim | Verified `58/58` `TIMESTAMPTZ` columns |

---

## 3. Database Authentication Decision (Connection vs. Database Login)

Two completely separate authentication boundaries exist:
1. **Cloud SQL Connection Transport Layer (`roles/cloudsql.client`):** Grants the Cloud Run SA permission to establish the mTLS Cloud SQL Auth Proxy Unix socket (`/cloudsql/distributorap-ai:asia-southeast1:distributorap-staging-pg18`). **`roles/cloudsql.client` alone does NOT grant PostgreSQL database login.**
2. **PostgreSQL Database Authentication Layer:**

| Option | Mechanism | Staging Evaluation |
|---|---|---|
| **Option A — Built-In PostgreSQL Authentication (`SELECTED`)** | Runtime role `ai_studio_app_user` authenticates with strong password from Secret Manager (`distributorap-staging-sql-password` via `SQL_PASSWORD`), over Auth Proxy mTLS socket. Migration admin (`postgres`) remains separate & unset in Cloud Run. | **Selected for Staging.** Zero OAuth token expiry issues in idle `pg.Pool` pools, zero refactoring of `0003`–`0007` role grants (`ai_studio_app_user`), clean least-privilege DB isolation + fail-closed `assertProductionDatabaseConfiguration()`. |
| **Option B — Cloud SQL IAM Database Authentication** | Requires `cloudsql.iam_authentication = on`, granting runtime SA **`roles/cloudsql.instanceUser`** (`cloudsql.instances.login`), creating a `.iam` PostgreSQL role + duplicating all table/sequence `GRANT`s, plus runtime IAM token refresh before 1-hour expiry across `pg.Pool`. | Deferred — unnecessary operational complexity for early staging `pg.Pool` reuse; Option A already enforces IAM workload mTLS via Auth Proxy + Secret Manager + PostgreSQL password auth. |
