# PHASE 4.8A — Deployment Preparation & Environment Reference

> **Status:** Local Artifacts Prepared — Zero Deployments Executed. No secrets are embedded in `Dockerfile`, `.dockerignore`, Cloud Run YAML, or Terraform templates.

---

## 1. Repository Deployment Artifacts

| Artifact | Purpose | Safety Guardrail |
|---|---|---|
| [Dockerfile](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/Dockerfile) | Multi-stage Node 22 Slim build: compiles Vite SPA (`dist/`), installs prod deps + `tsx`, runs as non-root `USER node` on port `8080`. | `.dockerignore` excludes `.env*`, `workspace/`, `benchmarks/`, `*.dump`, `src/tests/`. Zero `ENV`/`ARG` secrets. |
| [.dockerignore](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/.dockerignore) | Prevents leaking local database dumps, test blobs, credentials, or test files into container layers. | Blocks `.env`, `.env.admin`, `workspace/`, `infra/`. |
| [server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts) | Validates `getStorageBackend()` fail-closed BEFORE binding HTTP port, enforces HTTP timeouts (`120s` / `65s` / `61s`), and drains connections + `closeDatabasePool()` cleanly on `SIGTERM`/`SIGINT` (`10s` deadline). | Production boot exits `1` immediately if local storage fallback or invalid GCS config is set. |
| [cloud-run-service.template.yaml](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/cloud-run-service.template.yaml) | Parameterized Cloud Run v2 Knative template with startup/liveness probes (`/api/health`), Cloud SQL socket annotation, Secret Manager `secretKeyRef`, `minScale=0`, `maxScale=3`. | Uses `<PROJECT_ID>` placeholders only — refuses silent project selection. |
| [infra/staging/main.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/main.tf), [variables.tf](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/variables.tf), [terraform.tfvars.example](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/terraform.tfvars.example), [README.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/README.md) | Safe plan-only Terraform blueprint with `prevent_destroy = true` on DB/bucket/secrets and required explicit `var.gcp_project_id` (no default). | No auto-apply scripts; `.gitignore` ignores `.terraform/`, `*.tfstate*`, `terraform.tfvars`. |

---

## 2. Complete Environment Variable Inventory (All 46 Code-Referenced Variables)

| Category | Variable | Staging Value / Source | Fail-Closed / Secret Classification |
|---|---|---|---|
| **Runtime & Auth** | `NODE_ENV` | `"production"` | Controls strict TLS/storage/revocation checks |
| | `PORT` | `"8080"` | Cloud Run injected listener port |
| | `FIREBASE_PROJECT_ID` | Confirmed Firebase project ID | Claim `iss`/`aud` check (`src/middleware/auth.ts`) |
| | `REQUIRE_STRICT_FIREBASE_REVOCATION` | `"true"` | Enforces fail-closed `401 TOKEN_REVOCATION_UNAVAILABLE` |
| **Storage (GCS)** | `STORAGE_BACKEND` | `"gcs"` | `"local"` fails closed in `NODE_ENV=production` |
| | `ALLOW_LOCAL_STORAGE_FALLBACK` | `"false"` | Any non-`"false"` value fails closed in `NODE_ENV=production` |
| | `GCS_BUCKET_NAME` | `"distributorap-staging-docs-<PROJECT_NUMBER>"` | Must match `validateGcsBucketName()` |
| | `GCS_BUCKET_LOCATION` | `"asia-southeast1"` | Region check (`[a-z0-9-]+`) |
| | `GCS_PROJECT_ID` | Confirmed `<PROJECT_ID>` | Non-whitespace if set |
| | `DOCUMENT_RETENTION_DAYS` | `"2555"` | Retention floor (~7 yrs core, `90` shadow default) |
| **PostgreSQL** | `SQL_HOST` | `"/cloudsql/<CONN_NAME>"` | Unix socket (Cloud Run) or `127.0.0.1` (Auth Proxy) |
| | `SQL_PORT` | `"5432"` | Port for TCP/Auth Proxy |
| | `SQL_DB_NAME` | `"distributorap_staging"` | Staging DB name |
| | `SQL_USER` | `"ai_studio_app_user"` | Least-privilege runtime role |
| | `SQL_PASSWORD` | **Secret Manager:** `distributorap-staging-sql-password` | **SECRET** — never in templates/logs |
| | `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD` | **Unset in Cloud Run!** Operator migration window only | **SECRET (Admin-only)** |
| | `SQL_SSL_MODE`, `SQL_SSL_CA_PATH` | `"disable"` (Unix socket mTLS) or `"verify-full"` + CA cert (TCP) | TLS verification |
| | `SQL_POOL_MAX`, `SQL_IDLE_TIMEOUT_MS`, `SQL_CONNECTION_TIMEOUT_MS` | `"10"`, `"30000"`, `"15000"` | Pool bounds below Cloud SQL `max_connections` |
| | `SQL_STATEMENT_TIMEOUT_MS`, `SQL_QUERY_TIMEOUT_MS`, `SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `"30000"`, `"30000"`, `"60000"` | Prevents runaway SQL & held RLS locks |
| **AI & Cost** | `GEMINI_API_KEY` | **Secret Manager:** `distributorap-staging-gemini-api-key` | **SECRET** — scrubbed in logs |
| | `GEMINI_FALLBACK_MODEL` | `"gemini-3.1-flash-lite"` | Explicit fallback tracking (`fallbackUsed`) |
| | `GEMINI_TIMEOUT_MS`, `GEMINI_TOTAL_TIMEOUT_MS` | `"35000"`, `"75000"` | Below Cloud Run & HTTP server 120s timeout |
| | `GEMINI_4_HYDROGEN_{INPUT,CACHED,OUTPUT}_USD_1M`, `GEMINI_31_FLASH_LITE_{INPUT,CACHED,OUTPUT}_USD_1M` | Optional cost-schedule overrides | Benchmark analytics rates ([aiCostModel.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/aiCostModel.ts)) |
| **Worker & Quotas** | `CLOUD_TASKS_QUEUE_PATH` | `projects/<ID>/locations/asia-southeast1/queues/distributorap-staging-jobs` | Enables Cloud Tasks HTTP dispatcher |
| | `CLOUD_TASKS_HANDLER_URL` | Cloud Run staging HTTPS URL | Push callback base URL |
| | `WORKER_SHARED_SECRET` | **Secret Manager:** `distributorap-staging-worker-secret` | **SECRET** — `POST /api/internal/jobs/:jobId/execute` |
| | `JOB_PROCESSING_TIMEOUT_MS` | `"90000"` | Worker lock & timeout limit |
| | `ORG_DAILY_INGEST_LIMIT`, `ORG_DAILY_TOKEN_BUDGET` | `"200"`, `"500000"` | Hard per-org daily quota |
| **Pilot Gates** | `APPROVED_CLOUD_SQL_BACKEND` | `"true"` (after `db:check` & clone verify) | Readiness gate (`pilotActivation.ts`) |
| | `SHADOW_BACKUP_VERIFIED_AT` | Empty initially -> ISO timestamp after PITR clone test | Blocks live external intake until set |
| | `SHADOW_MONITORING_CONFIGURED` | `"false"` -> `"true"` after alert setup | Blocks live external intake until set |
| | `INCIDENT_RESPONSE_CONTACT` | On-call operator email | Blocks live external intake until set |
| **QBO / Test** | `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `QBO_REDIRECT_URI`, `QBO_ENVIRONMENT` | Unset (optional sandbox only) | `QBO_CLIENT_SECRET` = **SECRET** if later enabled |
| | `SUPPRESS_TEST_LOGS` | Unset in staging (test runner optimization only) | Dev/CI only |

---

## 3. Endpoints, Shutdown & Commands (Runbook Reference Only)

- **Health Liveness (`/api/health`):** Returns HTTP `200 { status: "ok", service: "distributor-ap-ai" }` for Cloud Run `startupProbe` / `livenessProbe`.
- **Deep Readiness (`/api/health/ready`):** Executes `checkDatabaseHealth()` + `resolveStorage().healthCheck()` (checks bucket existence + `publicAccessPrevention` + `uniformBucketLevelAccess`) -> HTTP `200` (`ready`) or HTTP `503` (`degraded`).
- **Graceful Shutdown ([server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts)):** Traps `SIGTERM`/`SIGINT`, stops accepting new connections via `server.close(...)`, calls `closeDatabasePool()`, and exits cleanly within 10 seconds.
- **Migration Sequence (via Auth Proxy once authorized):** `npm run db:check` (pre-check), `npx drizzle-kit push` (if empty schema), `npx tsx scripts/apply-migration.ts src/db/migrations/0003_*.sql` through `0007_*.sql`, then `npx tsx scripts/verify-cloud-sql-readiness.ts`.
- **Staging Smoke Verification Commands (Synthetic Only):** `curl -fsS https://<STAGING_URL>/api/health/ready`, `npm run db:check`, and synthetic E2E upload/extraction/matching/backup checks.
