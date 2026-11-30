# PHASE 4.8A — Final Staging Readiness & Cost Preflight Report

## A. Project identity findings

Read-only `gcloud.cmd` and repository inspection across the three referenced project IDs confirmed an active project split:
- **`distributorap-ai`** (`1040942213871`): Active project named `"DistributorAP AI"` (created `2026-11-25`), set in active `gcloud` CLI config (`[core] project = distributorap-ai`) and ADC `quota_project_id`, where operator `hemarbaghel@gmail.com` holds **`roles/owner`**. It currently has **`billingEnabled: false`**, zero Cloud SQL/Cloud Run/GCS resources (`0` buckets), and clean Firebase SDK/Management service agents.
- **`chrome-index-0knl3`** (`718357619953`): Active AI Studio managed project (`billingEnabled: true`) referenced throughout workspace Firebase and legacy setup files (`firebase-applet-config.json`, `.env`, `.env.example`, `CLOUD_SQL_SETUP.md`, `RECOVERY_RUNBOOK.md`, `setup-cloud-sql-windows.ps1`, `firebaseAuthValidation.test.ts`). **Crucially**, live inspection found an active Cloud Run service named **`float`** (`https://float-xwnfqqfeja-as.a.run.app`), two stopped `db-dev-small` Cloud SQL instances (`ai-studio-2283c702`, `ai-studio-3142ff09`), and GCS bucket `run-sources-718357619953-ift-asia-southeast1`. `roles/owner` belongs to `service-347526023249@gcp-sa-managedprojects`, limiting the operator to viewer/free-tier roles.
- **`float-ai-82239`** (`114963491696`): Status **`DELETE_REQUESTED`** (`billingEnabled: false`, `services.list` returns `RESOURCES_NOT_FOUND`). Must never be selected.

**Workstream A Outcome:** **`PROJECT IDENTITY CONFLICT — RESOLUTION REQUIRED`** — target staging project remains **UNCONFIRMED** pending explicit owner decision.

---

## B. Recommended staging project

**Recommended Primary Target:** **`distributorap-ai` (`1040942213871`)**, because it is uncontaminated by `float`, directly owned (`roles/owner`) by the operator, and free of AI Studio free-tier managed-project restrictions. **Blocking prerequisites before use:** explicit user confirmation, linking an active billing account, and confirming whether Firebase Authentication will move to `distributorap-ai` (recommended) or remain temporarily in `chrome-index-0knl3`.

---

## C. Staging architecture

Single-region **`asia-southeast1`** architecture using strictly existing application primitives (no Redis, Kubernetes, or extra clusters):
- **Compute:** Cloud Run v2 (`distributorap-staging-api`, `minScale=0`, `maxScale=3`, `1 vCPU / 1 GiB`) serving Vite `dist/` + Express API.
- **Database:** Cloud SQL PostgreSQL 18 (`distributorap-staging-pg18` / `distributorap_staging`).
- **Storage:** Private GCS bucket (`distributorap-staging-docs-<PROJECT_NUMBER>`).
- **Async Jobs:** Cloud Tasks queue (`distributorap-staging-jobs`) pushing to `POST /api/internal/jobs/:jobId/execute` + PostgreSQL atomic job leases.
- **Secrets & Observability:** Secret Manager (`secretKeyRef` mounts) + Cloud Logging/Monitoring + `operational_telemetry_events`.
- **Network Choice:** Minimal staging uses Cloud Run's built-in managed Cloud SQL Unix socket (IAM workload auth + mTLS); note explicitly that **Cloud SQL Auth Proxy provides authentication and transport encryption, NOT private VPC network isolation** (Private IP + VPC peering remains the production/compliance upgrade path).

See [PHASE_4_8A_STAGING_ARCHITECTURE.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_STAGING_ARCHITECTURE.md).

---

## D. Cloud SQL configuration

- **Engine:** `POSTGRES_18`, `deletion_protection = true`, `ENCRYPTED_ONLY`, automated backups (`30` retained), PITR enabled (`7` days WAL), `cloudsql.enable_pgaudit = on`.
- **Roles & Security:** Runtime `ai_studio_app_user` (`NOSUPERUSER`, `NOBYPASSRLS`, `0` owned tables, DML-only with `REVOKE DELETE` on shadow docs/onboarding and `REVOKE UPDATE, DELETE` on shadow audit logs) separate from migration admin `postgres`. All `28` tenant tables enforce RLS + `FORCE RLS`; all `58` timestamp columns are `TIMESTAMPTZ`; `-c timezone=UTC`, `SQL_POOL_MAX=10`, `SQL_STATEMENT_TIMEOUT_MS=30000`, `SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS=60000`.
- **Sizing Options:** Minimal (`db-f1-micro` / `db-g1-small`, `ZONAL`, 10–20 GiB SSD) vs Resilient Pilot Simulation (`db-custom-2-4096`, `20–50 GiB` SSD, SLA-eligible dedicated vCPU).
- **Migrations `0003`–`0007` Plan:** 9-step forward-only plan starting with on-demand backup, SHA-256 verification (`verify-cloud-sql-readiness.ts`), admin execution, `db:check`, smoke test, and isolated PITR clone verification.

See [PHASE_4_8A_CLOUD_SQL_SPECIFICATION.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_CLOUD_SQL_SPECIFICATION.md).

---

## E. GCS configuration

- **Bucket:** `distributorap-staging-docs-<PROJECT_NUMBER>` (`asia-southeast1`, `STANDARD`), `uniform_bucket_level_access = true`, `public_access_prevention = "enforced"`, `versioning = enabled`.
- **Application Guarantees:** Production fails closed if `ALLOW_LOCAL_STORAGE_FALLBACK` is non-false or `STORAGE_BACKEND=local` or `GCS_BUCKET_NAME` is missing/malformed; tenant-scoped keys (`orgs/<orgId>/documents/...`), `ifGenerationMatch: 0`, magic-byte validation, `15 MB` cap, SHA-256 verification (`INTEGRITY_MISMATCH`), 300s V4 signed URLs, retention + `legal_hold` locks, and non-destructive DB/GCS recovery reconciliation (`reconcileShadowUploadStates`).

See [PHASE_4_8A_GCS_SECURITY_SPECIFICATION.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_GCS_SECURITY_SPECIFICATION.md).

---

## F. Firebase authentication alignment

- `src/middleware/auth.ts` enforces strict Bearer parsing, RS256 verification, `iss`/`aud`/`exp` claim checks, fail-closed strict revocation (`checkRevoked=true`, `401 TOKEN_REVOCATION_UNAVAILABLE`), and server-derived `uid -> organization_members -> app.current_org_id` isolation (never trusting client `organizationId`).
- **Critical Alignment Finding:** [firebase-admin.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/firebase-admin.ts#L6-L8) currently passes `firebaseConfig.projectId` (`chrome-index-0knl3`) instead of `process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId`. Keeping Firebase in `chrome-index-0knl3` while running Cloud Run in `distributorap-ai` would also require cross-project `roles/firebaseauth.viewer` IAM on `chrome-index-0knl3`, which is constrained by AI Studio managed-project ownership.

See [PHASE_4_8A_FIREBASE_AUTH_ALIGNMENT.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_FIREBASE_AUTH_ALIGNMENT.md).

---

## G. IAM and security model

- Distinct service accounts for runtime (`distributorap-staging-run`), migrations (`distributorap-staging-migrator`), and telemetry (`distributorap-staging-obs`), with zero `roles/editor`/`owner` on workloads.
- Secret Manager mounts (`SQL_PASSWORD`, `GEMINI_API_KEY`, `WORKER_SHARED_SECRET`) replacing env literals, 90-day rotation plan, Cloud Storage Data Access + Cloud SQL `pgaudit` logging, and strict secret/URL-signature scrubbing in `logger.ts`.

See [PHASE_4_8A_IAM_AND_SECURITY_MATRIX.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_IAM_AND_SECURITY_MATRIX.md).

---

## H. Cost estimates

| Scenario | Profile | Monthly Estimate (USD) | Primary Cost Drivers |
|---|---|---:|---|
| **1. Minimal Dev Staging** | `db-f1-micro` / paused `db-g1-small`, `min=0`, ~200 synthetic docs | **~$13 – $15 / mo** | Fixed DB compute + SSD/backups; Cloud Run & Tasks within Free Tier |
| **2. Moderate Testing** | `db-g1-small` 24/7, `min=0, max=3`, ~2,500 docs | **~$46 – $53 / mo** | Cloud SQL (~$31) + Gemini tokens (~$12–$15 *fallback/assumed primary*) |
| **3. Higher-Volume Pilot Sim** | `db-custom-2-4096` (*assumed ~$105*), `min=1, max=5`, ~15,000 docs | **~$263 – $301 / mo** | Dedicated DB (~$120) + always-warm Cloud Run (~$60–$75) + Gemini tokens (~$74–$90) |

- **Billing Budgets vs Hard Caps:** Billing budget alerts (`50%`, `80%`, `100%`) notify only; actual spend containment comes from `ORG_DAILY_INGEST_LIMIT`, `ORG_DAILY_TOKEN_BUDGET`, `max_instance_count=3`, `SQL_POOL_MAX=10`, `max_attempts=5`, `15 MB` upload cap, and stopping/deleting staging Cloud SQL clones after drills.

See [PHASE_4_8A_COST_ESTIMATE.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_COST_ESTIMATE.md).

---

## I. Deployment preparation

- Created container & deployment artifacts without deploying: [Dockerfile](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/Dockerfile), [.dockerignore](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/.dockerignore), [cloud-run-service.template.yaml](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/infra/staging/cloud-run-service.template.yaml), plan-only Terraform files under `infra/staging/`, and graceful `SIGTERM`/`SIGINT` HTTP/DB drain in [server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts).
- Local verification re-run cleanly after edits: `npm run lint` (`0` errors), `npm run build` (`4.75s`), `npm run db:check` (`VERIFIED`), `verify-cloud-sql-readiness.ts` (`COMPATIBLE`), and `17/17` auth & production storage fallback tests passing.

See [PHASE_4_8A_DEPLOYMENT_PREPARATION.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_DEPLOYMENT_PREPARATION.md).

---

## J. Staging acceptance tests

Defined an **18-point** staging acceptance matrix covering Firebase auth, org RBAC, cross-tenant isolation, 15 MB PDF uploads, GCS SHA-256 integrity, V4 signed URLs, Gemini extraction, 3-way matching, dual approval, Cloud Tasks, multi-instance leasing, retention locks, legal holds, audit immutability, backup, PITR restore cloning, monitoring alerts, and failure recovery — **strictly on synthetic documents with external customer intake disabled and autonomous financial posting disabled**.

See [PHASE_4_8A_STAGING_ACCEPTANCE_TEST_PLAN.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_STAGING_ACCEPTANCE_TEST_PLAN.md).

---

## K. Risks and unresolved decisions

1. **Unresolved Staging Project Decision (`distributorap-ai` vs `chrome-index-0knl3`):** `distributorap-ai` has `billingEnabled: false` while legacy Firebase & setup docs bind `chrome-index-0knl3` (which currently hosts `float` and uses AI Studio managed IAM).
2. **Firebase Cross-Project Alignment vs Migration:** Keeping Firebase in `chrome-index-0knl3` needs cross-project `roles/firebaseauth.viewer` IAM (may be blocked by managed-project permissions); consolidating into `distributorap-ai` requires updating `firebase-applet-config.json` & `firebase-admin.ts` under Phase 4.8B authorization.
3. **Model Rate-Card Uncertainty:** Exact Gemini 4 Hydrogen billing tariff is an internal estimate (`$0.30/$2.50 per 1M`); fallback `gemini-3.1-flash-lite` published rate (`$0.25/$1.50`) is higher than the legacy `0.075/0.30` default currently coded in `src/lib/aiCostModel.ts`.

---

## L. Cloud operations requiring authorization

The following operations were **NOT executed** and require explicit user sign-off before Phase 4.8B:
1. **Confirm Target Staging GCP Project ID** (recommended: `distributorap-ai` / `1040942213871`) and decide Firebase Auth location (`distributorap-ai` vs `chrome-index-0knl3`).
2. **Link Billing Account & Set Budget Alert** (`$50/mo` notification threshold on confirmed project).
3. **Enable Required GCP APIs** (`sqladmin`, `run`, `secretmanager`, `cloudtasks`, `artifactregistry`, `iam`, `cloudresourcemanager`, `storage`).
4. **Create Least-Privilege Service Accounts & IAM Bindings** (`distributorap-staging-run`, `distributorap-staging-migrator`, `distributorap-staging-obs`).
5. **Create Artifact Registry Repo & Build Container Image** (`asia-southeast1-docker.pkg.dev/<PROJECT_ID>/distributorap-staging/api`).
6. **Provision Cloud SQL PostgreSQL 18 Instance** (`distributorap-staging-pg18`, DB `distributorap_staging`, PITR + automated backups + `ai_studio_app_user`).
7. **Provision Private GCS Bucket** (`distributorap-staging-docs-<PROJECT_NUMBER>`, UBLA, PAP enforced, versioning ON).
8. **Create Secret Manager Secrets & Populate Values Out-of-Band** (`sql-password`, `gemini-api-key`, `worker-secret`).
9. **Create Cloud Tasks Queue** (`distributorap-staging-jobs`).
10. **Execute Schema Migrations `0003`–`0007` & Deploy Cloud Run Revision** (`distributorap-staging-api`, external intake disabled, autonomous posting disabled).

---

## Final Status

**`CONDITIONAL PASS — PROJECT IDENTITY OR COST QUESTIONS REMAIN`**
