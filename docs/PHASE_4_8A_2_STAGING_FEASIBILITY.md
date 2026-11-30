# PHASE 4.8A.2 — Staging Architecture Feasibility (`chrome-index-0knl3`)

> **Baseline Architecture Preserved:** Evaluated the approved Phase 4.8A.1 staging architecture (Cloud Run v2, Cloud SQL `POSTGRES_18` `ENTERPRISE` with Option A built-in auth, Auth Proxy encrypted transport, Private GCS, Secret Manager, Cloud Tasks, Firebase Auth, Gemini extraction, Cloud Logging/Monitoring, `asia-southeast1`) against `chrome-index-0knl3`'s live IAM permissions, org policies, and quotas.

---

## 1. Component-by-Component Feasibility Against Live Permissions & Policies

| Architecture Component | Local Baseline Requirement | `chrome-index-0knl3` Feasibility | Exact Blocker / Evidence |
|---|---|---|---|
| **Cloud Run v2 (`distributorap-staging-api`)** | Dedicated runtime SA (`distributorap-staging-run`), `min=0, max=3`, `asia-southeast1` | **PARTIAL / BLOCKED** | Operator has `run.services.create/update/setIamPolicy` and `1/2` remaining regional service slot (`float` holds `1/2`, `max_regions=1`, shared `6 vCPU` pool). **Blocked** because dedicated SA creation (`iam.serviceAccounts.create`) and `artifactregistry.*` (image push) are **DENIED** |
| **Artifact Registry (`distributorap-staging`)** | Docker image repo in `asia-southeast1` | **BLOCKED** | `artifactregistry.googleapis.com` is allowed by org policy, **not enabled**, and `serviceusage.services.enable` + `artifactregistry.repositories.create/uploadArtifacts` are **DENIED** |
| **Cloud SQL (`distributorap-staging-pg18`, PG 18 `ENTERPRISE`)** | `POSTGRES_18`, `edition=ENTERPRISE`, `db-g1-small`, PITR + 30 backups + deletion protection + `pgaudit` + built-in Option A auth | **BLOCKED** | `cloudsql.instances.create` / `databases.create` / `users.create` are granted, **but** `cloudsql.instances.update` and `cloudsql.instances.setIamPolicy` are **DENIED** (cannot patch PITR/flags/deletion protection); `DEVELOPER` quota is `2/2` exhausted; custom role `cloudSqlUserFreeTier` likely restricts Enterprise provisioning (`iam.roles.get` denied); cannot bind `roles/cloudsql.client` to new SAs |
| **Private GCS Bucket (`distributorap-staging-docs-718357619953`)** | Dedicated regional bucket (`asia-southeast1`), UBLA, `public_access_prevention = enforced`, versioning, bucket-scoped `objectUser` on runtime SA | **BLOCKED** | `storage.buckets.create`, `storage.buckets.update`, and `storage.buckets.setIamPolicy` are ALL **DENIED** |
| **Secret Manager (`sql-password`, `gemini-api-key`, `worker-secret`)** | Out-of-band Secret Manager secrets mounted into Cloud Run | **HARD-BLOCKED (ORG POLICY)** | `secretmanager.googleapis.com` is **disallowed by Org Policy `constraints/gcp.restrictServiceUsage`** (`RESOURCE_USAGE_RESTRICTION_VIOLATED`), AND all `secretmanager.*` permissions are **DENIED** |
| **Cloud Tasks (`distributorap-staging-jobs`)** | Multi-instance background extraction queue (required only when multi-instance queue desired; in-process async worker exists locally as fallback) | **HARD-BLOCKED (ORG POLICY)** | `cloudtasks.googleapis.com` is **disallowed by Org Policy `constraints/gcp.restrictServiceUsage`**, AND all `cloudtasks.*` permissions are **DENIED** |
| **Firebase Authentication** | Fail-closed explicit `FIREBASE_PROJECT_ID`, `iss`/`aud` check, `checkRevoked=true`, UID org lookup | **PARTIAL / CONFLICT** | APIs & operator permissions granted, but shared user pool with `float`/`pypilot`, runtime SA IAM (`roles/firebaseauth.viewer`) cannot be assigned, and `auth.ts` blocks `chrome-index-0knl3` |
| **Gemini Extraction (`gemini-4-hydrogen` / `3.1-flash-lite`)** | Paid-tier API key injected via Secret Manager | **BLOCKED (KEY STORAGE)** | Key injection via Secret Manager blocked by org policy; storing keys inline in Cloud Run env (like `float`) violates DistributorAP security baseline |
| **Cloud Logging & Monitoring** | Structured logs + `monitoring.alertPolicies.create`, `logging.sinks.create` | **BLOCKED** | Only `*.list` viewer permissions granted; `alertPolicies.create`, `dashboards.create`, `timeSeries.create`, `logEntries.create`, `sinks.create` ALL **DENIED** |
| **Database Integrity Controls** | `31` tables, `28` RLS + `FORCE RLS`, `58/58` `TIMESTAMPTZ`, migrations `0003`–`0007`, autonomous posting disabled, synthetic docs only | **PRESERVED LOCALLY** | Local DB verified (`VERIFIED` / `COMPATIBLE`); cloud migration cannot proceed until Cloud SQL Enterprise + dedicated `migrator` SA are authorized |

---

## 2. Feasibility Verdict

Under its current AI Studio managed-project state (`organizations/71994629047`, `constraints/gcp.restrictServiceUsage`, free-tier IAM roles, and active `float` co-tenancy), **`chrome-index-0knl3` CANNOT host the approved Phase 4.8A.1 staging architecture** without violating core security invariants (keyless least-privilege SAs, Secret Manager secret isolation, private dedicated GCS bucket, PITR-protected Cloud SQL Enterprise, and unshared authentication/billing boundaries).

*(Note: Should `cloudtasks.googleapis.com` remain unavailable in another context, Phase 4.7 includes an explicit in-process async fallback when `CLOUD_TASKS_QUEUE_PATH` is unset on single-instance dev, whereas **Secret Manager, dedicated IAM Service Accounts, private GCS bucket creation, and Cloud SQL Enterprise admin control** are non-negotiable security prerequisites for staging.)*
