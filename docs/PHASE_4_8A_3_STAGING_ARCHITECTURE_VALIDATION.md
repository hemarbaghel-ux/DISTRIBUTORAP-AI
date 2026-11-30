# PHASE 4.8A.3 — Staging Architecture & Database Integrity Validation (`distributorap-ai`)

> **Target Region & Platform:** `asia-southeast1` | Cloud Run v2 | Cloud SQL PostgreSQL 18 (`ENTERPRISE`) | Built-In PostgreSQL Auth (Option A) | Private GCS Bucket | Secret Manager | Cloud Tasks | Firebase Auth | Gemini Extraction | Cloud Logging & Monitoring.

---

## 1. Proposed Staging Resource Names Verification (`distributorap-ai`)

Checked against live project metadata (`--project=distributorap-ai`, `0` buckets, `0` custom SAs, `sqladmin`/`run`/`artifactregistry`/`secretmanager`/`cloudtasks` disabled & clean):

| Resource | Approved Staging Name | Conflict Status in `distributorap-ai` | IaC & Template Alignment |
|---|---|---|---|
| Cloud Run v2 Service | `distributorap-staging-api` | Clean (`0` services) | [main.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/main.tf), [cloud-run-service.template.yaml](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/cloud-run-service.template.yaml) |
| Cloud SQL Instance | `distributorap-staging-pg18` | Clean (`0` instances) | `POSTGRES_18`, `edition = "ENTERPRISE"`, `db-g1-small`, PITR + 30 backups + deletion protection + `pgaudit` |
| PostgreSQL Database | `distributorap_staging` | Clean | Dedicated DB inside `distributorap-staging-pg18` |
| Private GCS Bucket | `distributorap-staging-docs-1040942213871` | Clean locally (`0` buckets in project) | `${local.prefix}-docs-${var.gcp_project_number}`, `public_access_prevention = "enforced"`, UBLA, versioning |
| Artifact Registry | `distributorap-staging` | Clean (`asia-southeast1`) | Docker repo in `infra/staging/main.tf` |
| Cloud Tasks Queue | `distributorap-staging-jobs` | Clean (`asia-southeast1`) | Retained for multi-instance async extraction (`max_concurrent_dispatches=5`); in-process fallback remains dev-only |
| Runtime SA | `distributorap-staging-run` | Clean (no naming clash with `firebase-adminsdk-fbsvc`) | Least-privilege: `cloudsql.client`, bucket-scoped `storage.objectUser`, secret-scoped `secretAccessor`, `cloudtasks.enqueuer`, `logging.logWriter` (+ `firebaseauth.viewer` for strict revocation lookup) |
| Migration SA | `distributorap-staging-migrator` | Clean | `cloudsql.client` only; DDL executes under separate admin `postgres` credential |
| Observability SA | `distributorap-staging-obs` | Clean | `logging.viewer`, `monitoring.viewer` only |

---

## 2. Database & Security Invariants Verification (Live Local PG 18.7)

Verified live via `npm.cmd run db:check` and `npx.cmd tsx scripts/verify-cloud-sql-readiness.ts` (zero schema or row changes):

- **31 / 31 database tables** present (`3` global identity tables + `28` tenant-scoped tables).
- **28 / 28 tenant tables** enforce `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` using `organization_id = NULLIF(current_setting('app.current_org_id', true), '')::integer` inside `withOrgRlsContext(organizationId, tx)`.
- **58 / 58 operational timestamp columns** verified `TIMESTAMPTZ`.
- **Migrations `0003`–`0007` SHA-256 checksums intact** and verified by `verify-cloud-sql-readiness.ts`.
- **Runtime Role Security:** `ai_studio_app_user` verified `rolsuper=false`, `rolbypassrls=false`, `rolcreaterole=false`, `rolcreatedb=false`, **`0` owned tables**. Separate migration admin (`postgres` / `SQL_ADMIN_USER`) preserved.
- **Immutability & Retention Triggers:** `trg_shadow_audit_immutable`, `trg_shadow_doc_immutable_raw_extraction`, `trg_shadow_doc_retention_delete` active.
- **Backup & Restore Integrity:** Verified end-to-end via `npx.cmd tsx scripts/backup-restore-verify.ts` (`objectContinuityVerified: true`).
- **Fail-Closed Storage & Runtime Guards:** `STORAGE_BACKEND=gcs` + `ALLOW_LOCAL_STORAGE_FALLBACK=false` enforced in production (`assertProductionRuntimeConfiguration()`), autonomous posting disabled, synthetic documents only for staging acceptance.
