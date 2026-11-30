# PHASE 4.8A — Staging Architecture Specification

> **Status:** Design & Preparation Only (No GCP resources provisioned). All infrastructure stays strictly aligned with existing DistributorAP AI architecture — no Redis, Kubernetes, or extraneous queues introduced.

---

## 1. Component Architecture Evaluation

All resources colocate in **`asia-southeast1` (Singapore)** unless globally scoped (Firebase Auth tokens), minimizing intra-region latency and avoiding cross-region storage egress fees.

| Layer | Service | Role in Staging | Existing Code Integration |
|---|---|---|---|
| **Authentication** | **Firebase Authentication** | User sign-in, RS256 ID tokens, session revocation enforcement | [auth.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/middleware/auth.ts), [firebase.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/firebase.ts) |
| **Compute & API** | **Cloud Run (v2)** | Serves built SPA (`dist/`) + Express REST API + `/api/health` & `/api/health/ready` + internal worker handler | [server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts), [createApp.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/createApp.ts) |
| **Transactional DB** | **Cloud SQL PostgreSQL 18** | Persists all 31 tables (3 global + 28 tenant RLS/FORCE RLS), job lease locks, audit logs, telemetry | [index.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts), `0003`–`0007` |
| **Binary Archive** | **Private Google Cloud Storage** | Immutable tenant-prefixed source documents (`orgs/<orgId>/documents/...`), SHA-256 metadata, V4 signed URLs | [storageService.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/storageService.ts) |
| **Secrets** | **Google Secret Manager** | Stores `SQL_PASSWORD`, `GEMINI_API_KEY`, `WORKER_SHARED_SECRET` (optional `QBO_CLIENT_SECRET`); mounted as Cloud Run runtime env secrets | `cloud-run-service.template.yaml` |
| **Async Execution** | **Cloud Tasks (`asia-southeast1`)** *(or PG `processing_jobs` fallback)* | Dispatches HTTP pushes to `POST /api/internal/jobs/:jobId/execute` with `X-Worker-Secret`; DB lease locks guarantee single execution across multiple Cloud Run instances | [jobWorker.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/jobWorker.ts) |
| **AI Extraction** | **Gemini API (`@google/genai`)** | Primary (`gemini-4-hydrogen`) + fallback (`gemini-3.1-flash-lite`), executed strictly outside DB transactions with 35s/75s timeouts | [geminiService.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/geminiService.ts) |
| **Observability** | **Cloud Logging & Cloud Monitoring** | Structured JSON logs on `stdout`/`stderr` (with secret/URL-signature scrubbing) + log-based alerts | [logger.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/logger.ts), [PHASE_4_7_MONITORING_AND_ALERTS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_7_MONITORING_AND_ALERTS.md) |

**Why Redis / Kubernetes are omitted:** PostgreSQL `processing_jobs` already provides transactional atomic lease claiming (`lease_expires_at`, `worker_instance_id`, `attempt_count`), `operational_telemetry_events` provides cross-instance distributed metrics, and Cloud Tasks replaces in-process background queues natively without operating clusters or Redis servers.

---

## 2. Logical Three-Environment Separation Matrix

| Dimension | Local Development | Staging (Proposed) | Production (Future Target) |
|---|---|---|---|
| **GCP Project** | None required | Dedicated confirmed staging project (Candidate: `distributorap-ai`) | Separate dedicated production project (recommended post-staging) |
| **Firebase Auth Project** | Dev config / mocked tokens in unit tests | Dedicated staging Firebase app (or explicitly aligned auth project) | Dedicated production Firebase project (`REQUIRE_STRICT_FIREBASE_REVOCATION=true`) |
| **Backend Compute** | Local `tsx server.ts` (`NODE_ENV=development`) | Cloud Run `distributorap-staging-api` (`min=0, max=3`) | Cloud Run `distributorap-prod-api` (`min=1, max=10`) |
| **PostgreSQL Database** | Local PostgreSQL 18.7 `distributorap_dev` | Dedicated Cloud SQL `distributorap-staging-pg18` / `distributorap_staging` | Dedicated HA Cloud SQL `distributorap-prod-pg18` / `distributorap_prod` |
| **Storage Backend** | `LocalDevStorageBackend` (`workspace/storage`) | Private GCS `distributorap-staging-docs-<PROJECT_NUMBER>` (`STORAGE_BACKEND=gcs`) | Private GCS `distributorap-prod-docs-<PROJECT_NUMBER>` (`ALLOW_LOCAL_STORAGE_FALLBACK=false`) |
| **Secrets** | Local `.env` (gitignored, dev-only) | Secret Manager secrets (`distributorap-staging-*`) | Separate Secret Manager secrets (`distributorap-prod-*`, CMEK/rotation optional) |
| **Service Identity** | Local user / none | Dedicated `distributorap-staging-run@...` & `...-migrator@...` | Dedicated `distributorap-prod-run@...` (zero cross-env IAM bindings) |
| **AI Provider / Budget** | Local quota (`ORG_DAILY_INGEST_LIMIT=200`) | Synthetic docs only; strict daily quota (`ORG_DAILY_INGEST_LIMIT` capped, API key budget) | Dedicated production Gemini key + per-org quotas |
| **Monitoring & Alerts** | Console JSON logs + PG telemetry | Cloud Logging + Monitoring alert policies (`SHADOW_MONITORING_CONFIGURED=true`) | Full paging + 365d/compliance audit retention |
| **Customer Intake & Posting** | Synthetic fixtures only; posting OFF | **Synthetic documents ONLY (`external intake = disabled`, `autonomous posting = false`)** | Controlled partner rollout (`APPROVED_CLOUD_SQL_BACKEND=true`, human approval required) |

---

## 3. Deterministic Staging Resource Naming Conventions

> All names remain parameterized (`<PROJECT_ID>`, `<PROJECT_NUMBER>`) until the target GCP project is explicitly confirmed by the owner.

| Resource Type | Deterministic Staging Name Pattern | Example Pattern |
|---|---|---|
| **Cloud SQL Instance** | `distributorap-staging-pg18` | `<PROJECT_ID>:asia-southeast1:distributorap-staging-pg18` |
| **Cloud SQL Database** | `distributorap_staging` | `SQL_DB_NAME="distributorap_staging"` |
| **Private GCS Bucket** | `distributorap-staging-docs-<PROJECT_NUMBER>` | Project-number suffix avoids leaking project name aliases while guaranteeing global uniqueness |
| **Artifact Registry Repo** | `distributorap-staging` | `asia-southeast1-docker.pkg.dev/<PROJECT_ID>/distributorap-staging/api` |
| **Cloud Run Service** | `distributorap-staging-api` | Region `asia-southeast1` |
| **Runtime Service Account** | `distributorap-staging-run` | `distributorap-staging-run@<PROJECT_ID>.iam.gserviceaccount.com` |
| **Migrator Service Account** | `distributorap-staging-migrator` | `distributorap-staging-migrator@<PROJECT_ID>.iam.gserviceaccount.com` |
| **Telemetry / Monitoring SA** | `distributorap-staging-obs` | `distributorap-staging-obs@<PROJECT_ID>.iam.gserviceaccount.com` |
| **Secret Manager Secrets** | `distributorap-staging-sql-password`, `distributorap-staging-gemini-api-key`, `distributorap-staging-worker-secret` | Regional or automatic replication |
| **Cloud Tasks Queue** | `distributorap-staging-jobs` | `projects/<PROJECT_ID>/locations/asia-southeast1/queues/distributorap-staging-jobs` |
| **Monitoring Alerts & Budget** | `distributorap-staging-<alert_slug>`, `distributorap-staging-monthly-budget` | E.g. `distributorap-staging-rls-42501`, `distributorap-staging-high-5xx` |

---

## 4. Network Architecture & Security Boundary Comparison

| Mechanism | Authentication | Transport Encryption | Network Isolation | Authorization | Staging Verdict |
|---|---|---|---|---|---|
| **Cloud Run Managed Cloud SQL Unix Socket / Auth Proxy (`--add-cloudsql-instances`)** | Strong: IAM workload identity (`roles/cloudsql.client`) verifies Cloud Run SA + PostgreSQL verifies `SQL_USER`/`SQL_PASSWORD` | Strong: Automated ephemeral TLS 1.3 + Cloud SQL Admin API certs between proxy and Cloud SQL | **NO — Does NOT isolate traffic onto a private VPC.** Traffic traverses Google's public/frontend Cloud SQL control/data endpoint with mTLS authentication. | PostgreSQL role permissions (`ai_studio_app_user`) + RLS `app.current_org_id` | **Recommended Minimal Staging Baseline** (zero idle Serverless VPC Connector cost, mTLS + IAM auth, works out-of-the-box with Unix socket `SQL_HOST=/cloudsql/...`) |
| **Cloud SQL Node.js Connector** | Strong: IAM (`roles/cloudsql.client`) in-process | Strong: In-process mTLS | **NO** unless paired with Private IP | Same PostgreSQL RBAC + RLS | Alternative to managed socket; adds code dependency without gaining VPC isolation over Cloud Run's native Unix socket |
| **Private IP (`--network=default --no-assign-ip`) + Direct VPC Egress / VPC Connector** | PostgreSQL role auth + optional Auth Proxy | Optional (`ENCRYPTED_ONLY` / `verify-full` CA cert via `SQL_SSL_MODE`) | **YES** — keeps packets inside private VPC PSA peering without public IPv4 | PostgreSQL RBAC + RLS | **Recommended Defense-in-Depth Upgrade** for Production or strict staging compliance tests (adds VPC connector/egress setup) |

**Clear Distinction:** Cloud SQL Auth Proxy solves **cryptographic peer authentication and transport encryption**, NOT **private VPC network routing isolation**. In staging, pairing Cloud Run's managed Cloud SQL Unix socket (`/cloudsql/<CONN_NAME>`) with `ENCRYPTED_ONLY` (`trust-builtin` or Auth Proxy mTLS) and disabling direct unproxied public IP access (`--authorized-networks=""` — empty allowlist!) yields the smallest attack surface and zero unnecessary VPC connector cost while preventing unauthenticated public IP scans.
