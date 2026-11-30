# PHASE 4.8A.1 — Deployment Preparation & Artifacts Summary (`distributorap-ai`)

> **Target Lock:** All deployment artifacts consistently specify `distributorap-ai` (`1040942213871`, `asia-southeast1`). Zero legacy project references (`chrome-index-0knl3`, `float-ai-82239`) exist except explicit validation deny-lists rejecting them.

---

## 1. Consistency Matrix Across Modified & Prepared Artifacts

| Artifact | Updated State | Target Consistency Verified |
|---|---|---|
| [Dockerfile](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/Dockerfile) | Multi-stage Node 22 Slim, non-root `USER node`, exposes `8080`, zero embedded secrets | Checked |
| [.dockerignore](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/.dockerignore) | Excludes `.env*`, `workspace/`, `benchmarks/`, `infra/`, `src/tests/`, `*.dump` | Checked |
| [cloud-run-service.template.yaml](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/cloud-run-service.template.yaml) | Uses `distributorap-ai` / `1040942213871`, `EXPECTED_GCP_PROJECT_ID="distributorap-ai"`, `FIREBASE_PROJECT_ID="distributorap-ai"`, `STORAGE_BACKEND="gcs"`, `ALLOW_LOCAL_STORAGE_FALLBACK="false"`, Option A `SQL_PASSWORD` Secret Manager ref, probes `/api/health` | Checked |
| [infra/staging/main.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/main.tf) | Explicitly sets `edition = var.sql_edition` (`"ENTERPRISE"`), adds `google_artifact_registry_repository.api`, preserves `prevent_destroy = true`, passes `EXPECTED_GCP_PROJECT_ID` | Checked |
| [infra/staging/variables.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/variables.tf) | Requires explicit `var.gcp_project_id` (no default), validates `sql_edition`, and blocks out-of-scope legacy IDs via `!contains(...)` | Checked |
| [infra/staging/terraform.tfvars.example](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/terraform.tfvars.example) | Uses `distributorap-ai`, `1040942213871`, `sql_edition = "ENTERPRISE"`, `sql_tier = "db-g1-small"` | Checked |
| [.env.example](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/.env.example) | Updated Cloud SQL & Firebase examples cleanly to `distributorap-ai` | Checked |
| [server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts) & [runtimeConfigValidation.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/runtimeConfigValidation.ts) | Startup calls `assertProductionRuntimeConfiguration()` fail-closed + traps `SIGTERM`/`SIGINT` closing HTTP server & PG pool cleanly | Tested |

---

## 2. Note on Toolchain & Readiness Checks

- **`terraform` CLI:** Not installed on the local Windows PATH (`Get-Command terraform` returned empty). Terraform syntax was verified manually against Google provider v6 schema (`google_sql_database_instance` `settings.edition`, `google_artifact_registry_repository`, `google_cloud_run_v2_service`, `google_cloud_tasks_queue`); run `terraform fmt -check` and `terraform validate` once Terraform CLI is installed prior to Phase 4.8B.
- **Health & Readiness Endpoints:** `/api/health` (liveness/startup), `/api/health/ready` (`checkDatabaseHealth()` + `resolveStorage().healthCheck()`).
- **Smoke & Migration Commands:** Preserved forward-only sequence (`0003`–`0007`) via `scripts/apply-migration.ts`, `npm run db:check`, `npx tsx scripts/verify-cloud-sql-readiness.ts`, `npx tsx scripts/full-backup-restore-verify.ts`, and `npm run shadow:smoke`.
