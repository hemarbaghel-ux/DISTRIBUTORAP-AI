# DistributorAP AI — Phase 4.8A.5 Local Remediation Report

**Phase:** 4.8A.5 — Firebase Identity Isolation, IAM/IaC Corrections & Cloud Tasks Verification  
**Target GCP Project:** `distributorap-ai` (Project Number: `1040942213871`, Region: `asia-southeast1`)  
**Out-of-Scope Projects Excluded:** `chrome-index-0knl3`, `float-ai-82239`  
**Execution Scope:** Strictly local application, TypeScript test alignment, and Terraform/Cloud Run IaC remediation (**zero GCP mutations executed**)  
**Base Git Commit:** `77e212e` (`main` merged cleanly from `origin/main` without history rewrite)

---

## 1. Executive Summary

Phase 4.8A.5 resolved the local code, authentication isolation, Terraform IAM, and Cloud Tasks dispatch defects identified in Phase 4.8A.4, alongside resolving the TypeScript diagnostics in the upstream `origin/main` merge (`77e212e`, adding `src/tests/geminiHttpPipeline.test.ts`):

1. **Workstream 1 — Legacy `firebase-applet-config.json` Removal & Client/Server Isolation:** Eliminated all runtime, server, build, and verification script imports/copies of legacy `firebase-applet-config.json`. Client Firebase configuration now resolves strictly from `VITE_FIREBASE_*` environment variables via `resolveFirebaseClientConfig` and `getFirebaseClientAuth`, enforcing the `distributorap-ai` allowlist and cross-checking client/server alignment.
2. **Workstream 2 — Terraform Runtime IAM Remediation (`infra/staging/main.tf`):** Added missing runtime bindings on `distributorap-ai`: `roles/firebaseauth.viewer`, bucket-level `roles/storage.bucketViewer`, `roles/iam.serviceAccountTokenCreator` scoped to `google_service_account.runtime`, `roles/iam.serviceAccountUser` self-binding, and `roles/run.invoker`. Note: Terraform CLI binary validation was not executed locally in this pass (deferred to Phase 4.8A.6 bootstrap audit).
3. **Workstream 3 — Staging Configuration Variables & Templates:** Added `cloud_tasks_handler_url` (validated empty or `https://...`) in `infra/staging/variables.tf`, wired `CLOUD_TASKS_HANDLER_URL` and `CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL` into `infra/staging/main.tf`, `infra/staging/cloud-run-service.template.yaml`, `.env.example`, and `src/server/runtimeConfigValidation.ts`.
4. **Workstream 4 — Cloud Tasks REST API v2 Dispatcher Repair (`src/server/jobWorker.ts`):** Replaced the direct HTTP worker bypass in `CloudTasksHttpJobDispatcher` with real Cloud Tasks REST API v2 enqueue calls (`POST https://cloudtasks.googleapis.com/v2/${queuePath}/tasks`), authenticated with `applicationDefault().getAccessToken()` (or injected `accessTokenProvider`), base64-encoded JSON body, `X-Worker-Secret`, `oidcToken`, and optional `scheduleTime`. `createConfiguredJobDispatcher()` fails closed on partial or non-HTTPS configuration.
5. **Workstream 5 — `geminiHttpPipeline.test.ts` TypeScript Alignment:** Aligned `src/tests/geminiHttpPipeline.test.ts`, exported `sanitizeMetadata` in `src/server/logger.ts`, and added optional `generateContentFn` and `baseDelayMs` test-injection parameters on `extractStructuredDocument` / `runSingleModelExtraction` in `src/server/geminiService.ts`.

---

## 2. Git Merge & Clean Workspace Alignment

- Fast-forward merged `origin/main` (`77e212e`, *"test: add integration test for Gemini extraction pipeline"*) onto `main` cleanly (`git merge --no-edit origin/main`, `e593511..77e212e`) without rebasing or rewriting history.
- Reverted timestamp-only `generatedAt` modifications in `benchmarks/datasets/v1.0.0/manifest.json`, `benchmarks/datasets/v2.0.0-heldout/manifest.json`, and `benchmarks/datasets/v2.0.0-heldout/stratified-plan-100.json` caused by `documentIntelligenceBenchmark.test.ts`.
- Preserved `.env`, `.env.admin`, database migrations `0003`–`0007`, and `distributorap_dev` without unauthorized changes.

---

## 3. Workstream 1 — Firebase Identity Isolation & Legacy Applet Removal

### Modified Files & Symbols
- `src/lib/firebase.ts`:
  - Removed `firebase-applet-config.json` import.
  - Added `FirebaseClientConfig`, `FirebaseClientConfigError`, `resolveFirebaseClientConfig()`, and lazy `getFirebaseClientAuth()`.
  - Enforces `APPROVED_FIREBASE_CLIENT_PROJECTS` (`distributorap-ai`), rejects `DISALLOWED_LEGACY_PROJECTS` (`chrome-index-0knl3`, `float-ai-82239`), rejects legacy `authDomain` / `storageBucket` references, and rejects mismatches with `VITE_EXPECTED_GCP_PROJECT_ID`, `EXPECTED_GCP_PROJECT_ID`, and `FIREBASE_PROJECT_ID`.
- `src/App.tsx`:
  - Replaced eager `{ auth, googleAuthProvider }` static import with lazy `getFirebaseClientAuth()` inside `useEffect`, `handleSignIn`, and `handleSignOut`.
- `src/lib/firebase-admin.ts`:
  - Removed `firebase-applet-config.json` fallback in `resolveInitialFirebaseProjectId()`. Only initializes Firebase Admin `projectId` from `process.env.FIREBASE_PROJECT_ID` when non-empty and not in `DISALLOWED_LEGACY_PROJECTS`.
- `src/middleware/auth.ts`:
  - Removed `firebase-applet-config.json` fallback from `getExpectedFirebaseProjectId()` (now returns `(process.env.FIREBASE_PROJECT_ID ?? '').trim()`).
  - Updated `assertProductionAuthConfiguration()` to also reject divergence between `VITE_FIREBASE_PROJECT_ID` and `FIREBASE_PROJECT_ID`.
- `Dockerfile`:
  - Removed `firebase-applet-config.json` from both the builder stage and runtime stage `COPY` instructions.
- `scripts/verify-external-integrations.ts` & `.env.example`:
  - Updated `scripts/verify-external-integrations.ts` and documented public `VITE_FIREBASE_*` build/client variables in `.env.example` (`VITE_FIREBASE_PROJECT_ID`, `VITE_EXPECTED_GCP_PROJECT_ID`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`).

---

## 4. Workstream 2 & 3 — Terraform IAM, Variables & Staging Runtime Config

### `infra/staging/main.tf` IAM Additions
| Terraform Resource | Principal | Role | Scope / Purpose |
|---|---|---|---|
| `google_project_iam_member.runtime_firebase_auth_viewer` | `distributorap-staging-run` | `roles/firebaseauth.viewer` | Firebase Admin token/revocation inspection (`getUser` / token checks) |
| `google_storage_bucket_iam_member.runtime_bucket_metadata` | `distributorap-staging-run` | `roles/storage.bucketViewer` | `bucket.exists()` & `bucket.getMetadata()` health checks |
| `google_service_account_iam_member.runtime_signed_url_signer` | `distributorap-staging-run` | `roles/iam.serviceAccountTokenCreator` | V4 Signed URL `signBlob` scoped to `google_service_account.runtime.name` |
| `google_service_account_iam_member.runtime_tasks_oidc_act_as` | `distributorap-staging-run` | `roles/iam.serviceAccountUser` | `iam.serviceAccounts.actAs` to attach OIDC token on Cloud Tasks |
| `google_cloud_run_v2_service_iam_member.runtime_tasks_invoker` | `distributorap-staging-run` | `roles/run.invoker` | Invoke Cloud Run HTTP push handler via Cloud Tasks OIDC |

### Configuration Templates & Startup Validation
- `infra/staging/variables.tf`: added `cloud_tasks_handler_url` (default `""`, validated empty or starting with `https://`).
- `infra/staging/main.tf`: wired `CLOUD_TASKS_HANDLER_URL` and `CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL` (`google_service_account.runtime.email`) into the Cloud Run v2 container env block.
- `infra/staging/cloud-run-service.template.yaml`: added `CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL` (`distributorap-staging-run@distributorap-ai.iam.gserviceaccount.com`).
- `src/server/runtimeConfigValidation.ts`: updated `assertStagingProjectConfiguration()` to require `CLOUD_TASKS_HANDLER_URL` (if set) to match `^https://[^/\s]+` and `CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL` (if set) to follow `*.iam.gserviceaccount.com` targeting only `distributorap-ai`.

---

## 5. Workstream 4 — Cloud Tasks REST API v2 Dispatcher (`src/server/jobWorker.ts`)

- Replaced direct self-POST execution in `CloudTasksHttpJobDispatcher.dispatch()` with Cloud Tasks REST v2 task creation:
  - Target endpoint: `https://cloudtasks.googleapis.com/v2/${queuePath}/tasks`
  - OAuth token acquisition via `applicationDefault().getAccessToken()` (or injected `accessTokenProvider` for tests)
  - `task.httpRequest.httpMethod = 'POST'` targeting `${handlerUrl}/api/internal/jobs/${job.jobId}/execute`
  - `task.httpRequest.body` base64-encoded JSON (`{ organizationId, actorUid, actorEmail, isDuplicateHash }`)
  - Headers include `Content-Type: application/json` and `X-Worker-Secret`
  - `oidcToken` included when `oidcServiceAccountEmail` is configured (`{ serviceAccountEmail, audience }`)
  - Optional `scheduleTime` when `delayMs > 0`
  - Fails closed (throws explicit error on missing token or non-2xx HTTP response)
- `createConfiguredJobDispatcher()` returns `InProcessJobDispatcher` only when all Cloud Tasks vars (`CLOUD_TASKS_QUEUE_PATH`, `CLOUD_TASKS_HANDLER_URL`, `WORKER_SHARED_SECRET`) are empty; partial configuration or non-HTTPS URLs throw immediately rather than falling back silently.

---

## 6. Workstream 5 — `geminiHttpPipeline.test.ts` TypeScript Alignment

Commit `77e212e` introduced `src/tests/geminiHttpPipeline.test.ts` with references mismatched against actual server signatures:
- `src/server/logger.ts`: exported `sanitizeMetadata`.
- `src/server/geminiService.ts`: added optional `generateContentFn?: GeminiGenerateContentFn` and `baseDelayMs?: number` to `extractStructuredDocument` and `runSingleModelExtraction`.
- `src/tests/geminiHttpPipeline.test.ts`: aligned imports (`redactSecretsInText`, `sanitizeMetadata`), options (`totalTimeoutMs`), error field names (`errorCategory`), expected HTTP statuses (`502` on upstream invalid credentials / invalid model output), and stateless concurrent upload assertions (`upstreamCalls === 2`, identical `sha256Hash`).

---

## 7. Verification Evidence

### Build, Typecheck & Targeted Remediation Tests
| Command | Result |
|---|---|
| `npm.cmd run lint` (`tsc --noEmit`) | **Exit 0** (`0` errors) |
| `npm.cmd run build` (`vite build`) | **Exit 0** (`dist/` built in `3.14s`) |
| `npx.cmd tsx --test src/tests/geminiHttpPipeline.test.ts src/tests/phase48a5Remediation.test.ts` | **19/19 passed** (observed prior to full suite, included in full suite below) |

### Database, Schema & Backup Verification (`distributorap_dev` on local PostgreSQL `18.7`)
| Command | Result | Key Metrics |
|---|---|---|
| `npm.cmd run db:check` | **Exit 0** (`VERIFIED`) | `31/31` tables, `61` FKs, `53` indexes, `28/28` RLS & FORCE RLS, `ai_studio_app_user` non-super / non-bypassrls |
| `npx.cmd tsx scripts/verify-cloud-sql-readiness.ts` | **Exit 0** (`COMPATIBLE`) | PostgreSQL `18.7`, `0` runtime-owned tables, `0` RLS issues |
| `npx.cmd tsx scripts/backup-restore-verify.ts` | **Exit 0** (`VERIFIED`) | Org `507`, `objectContinuityVerified: true`, `restoredTotalAmount: "1350.0000"` |

### Preserved Migration SHA-256 Checksums
| Migration File | SHA-256 |
|---|---|
| `src/db/migrations/0003_rls_policies.sql` | `ce07f0cff0e7345cbf0c0114ba653b36184bfe003069458871e5c12f6bc977e8` |
| `src/db/migrations/0004_shadow_pilot_rls.sql` | `0514304cd5ab8b123f7d8ff30e7c985897a205cc07930608a31faee59a7f84fe` |
| `src/db/migrations/0005_phase_4_7_production_readiness.sql` | `18ff5c0fb145738d7481e0e95d827dea0b59076727aa557d069d7b392c285e72` |
| `src/db/migrations/0006_phase_4_7_1_hardening.sql` | `8f31e75c9035669a523d8f51c4ac9492c33c49b0bf86810e8ade27d85d0e4ec1` |
| `src/db/migrations/0007_phase_4_7_2_timestamptz_completion.sql` | `edebd51abfe44f19786307336b0df2f7afb0a02ef15f4f269ed05f754ec9565c` |

### Complete Test Suite (`npx.cmd tsx --test --test-concurrency=2 src/lib/*.test.ts src/tests/*.test.ts`)
- **26 test files** across `src/lib/` and `src/tests/`
- **Total:** `127` tests (`127` pass, `0` fail, `0` skipped, `0` cancelled, duration `114574.26ms`, exit `0`)

### Read-Only Dependency Audit (`npm.cmd audit --json`)
- Observed `9` advisories total (`0` critical, `5` high, `4` moderate, `0` low):
  - `firebase` (`high`, direct) via `@firebase/firestore`, `@firebase/firestore-compat`, `@grpc/grpc-js` (dev/client SDK transitive)
  - `websocket-driver` (`high`, transitive)
  - `drizzle-kit` (`moderate`, direct) via `@esbuild-kit/esm-loader`, `@esbuild-kit/core-utils`, `esbuild`
- Deferred full security triage and upgrade/acceptance plan to Phase 4.8A.6.

---

## 8. Non-Mutation & Git Hygiene Confirmation

- Zero GCP API calls or cloud mutations were executed.
- `.env`, `.env.admin`, `migrations` (`0003`–`0007`), and `distributorap_dev` data/schema remain untouched.
- No secrets, private keys, or database dumps are staged for commit.
