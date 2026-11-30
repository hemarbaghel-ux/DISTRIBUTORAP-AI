# PHASE 4.8A — GCP Project Identity Audit

> **Workstream A Outcome:** **`PROJECT IDENTITY CONFLICT — RESOLUTION REQUIRED`**  
> **Target Staging Project Status:** **UNCONFIRMED** (awaiting explicit user decision and billing authorization before Phase 4.8B).  
> **Non-Mutation Notice:** All GCP facts below were gathered strictly via read-only `gcloud.cmd` queries (`CLOUDSDK_CORE_DISABLE_PROMPTS=1`, `--quiet`) and local repository inspection. No cloud resources, APIs, billing settings, or Firebase configurations were altered.

---

## 1. Active Local Identity & CLI Metadata

- **Active `gcloud` Account:** `hemarbaghel@gmail.com` (`[default]` configuration)
- **Active `gcloud` CLI Project:** `distributorap-ai`
- **ADC Status (`%APPDATA%\gcloud\application_default_credentials.json`):** Present, `type = "authorized_user"`, `quota_project_id = "distributorap-ai"` (credential secrets/tokens redacted and unprinted)
- **Repository Deployment References:**
  - `.env`, `.env.example`, [firebase-applet-config.json](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/firebase-applet-config.json), [CLOUD_SQL_SETUP.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/CLOUD_SQL_SETUP.md), [RECOVERY_RUNBOOK.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/RECOVERY_RUNBOOK.md), [setup-cloud-sql-windows.ps1](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/scripts/setup-cloud-sql-windows.ps1), [firebaseAuthValidation.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/firebaseAuthValidation.test.ts) reference `chrome-index-0knl3` (Project Number `718357619953`).

---

## 2. Project Identity Matrix (All Evidence Read-Only Verified)

| Attribute | `distributorap-ai` | `chrome-index-0knl3` | `float-ai-82239` |
|---|---|---|---|
| **Project ID** | `distributorap-ai` | `chrome-index-0knl3` | `float-ai-82239` |
| **Project number** | `1040942213871` | `718357619953` | `114963491696` |
| **Display Name & State** | `"DistributorAP AI"`, `ACTIVE` (created `2026-11-25`) | `chrome-index-0knl3`, `ACTIVE` (created `2026-08-19`) | `"DistributorAP AI"`, **`DELETE_REQUESTED`** (created `2026-09-05`) |
| **Active billing state** | `billingEnabled: false` | `billingEnabled: true` | `billingEnabled: false` |
| **Firebase configuration** | Firebase APIs enabled (`firebase`, `identitytoolkit`, `securetoken`) + `firebase-adminsdk-fbsvc@distributorap-ai.iam.gserviceaccount.com` present; no web config in repo yet | Bound in `firebase-applet-config.json` (`appId: 1:718357619953:web:...`), `.env` (`FIREBASE_PROJECT_ID`), `firebase.googleapis.com` enabled | Unknown (`services.list` returns `RESOURCES_NOT_FOUND` / permission denied) |
| **Cloud SQL resources** | None (`sqladmin.googleapis.com` not enabled; `sql-component.googleapis.com` enabled) | **2 stopped instances** (`ai-studio-2283c702`, `ai-studio-3142ff09`, both `POSTGRES_18`, `db-dev-small`, `asia-southeast1`, `STOPPED`) | None / inaccessible (`DELETE_REQUESTED`) |
| **GCS resources** | **0 buckets** (`storage.googleapis.com` enabled, list returned `[]`) | **1 bucket**: `run-sources-718357619953-ift-asia-southeast1` (`ASIA-SOUTHEAST1`, `public_access_prevention: inherited`) | None / inaccessible |
| **Cloud Run resources** | None (`run.googleapis.com` not enabled) | **1 active/deployed service**: `float` (`https://float-xwnfqqfeja-as.a.run.app`, `asia-southeast1`, label `managed-by: google-ai-studio`) | None / inaccessible |
| **IAM readiness** | Operator `hemarbaghel@gmail.com` holds **`roles/owner`** (full control to create least-privilege SAs & IAM bindings once billing enabled) | AI Studio free-tier managed project: **`service-347526023249@gcp-sa-managedprojects` holds `roles/owner`**; operator holds only `cloudSqlUserFreeTier`, `firebaseUserFreeTier`, `runSaasUserFreeTier`, viewer/upgrader roles | Permission denied / pending deletion |
| **Repository references** | Active `gcloud` default project + ADC `quota_project_id` | Referenced across `firebase-applet-config.json`, `.env`, `.env.example`, docs, scripts, tests | **0 references** in repository |
| **Intended ownership** | Dedicated DistributorAP AI project owned directly by operator | Shared AI Studio applet project currently hosting **`float`** | Pending deletion / legacy artifact; NOT eligible |
| **DistributorAP suitability** | **Primary Recommended Candidate** (clean boundary, owner IAM control, uncontaminated) once billing + Firebase choice approved | **Poor fit for backend infra** (contaminated by `float` Cloud Run service, free-tier org constraints, AI Studio owner SAs) | **Unusable / Disqualified** (`DELETE_REQUESTED`) |

---

## 3. Project Alignment & Cross-Project Feasibility Analysis

Inspection uncovered **why this conflict matters operationally**:

1. **`chrome-index-0knl3` is NOT dedicated to DistributorAP AI:** It runs Cloud Run service `float` and uses AI Studio-managed IAM (`roles/owner` belongs to Google's managed-projects agent, restricting `hemarbaghel@gmail.com` to free-tier custom roles). Hosting DistributorAP AI staging financial/AP documents, Cloud SQL instances, and IAM roles inside `chrome-index-0knl3` would co-mingle sensitive financial SaaS infrastructure with `float` and hit managed-project IAM guardrails.
2. **Firebase Auth vs Backend Separation Options (Evaluate Explicitly):**
   - **Option A (Recommended Clean Boundary — Consolidated Dedicated Project `distributorap-ai`):** Once approved by the user, enable billing on `distributorap-ai`, use `distributorap-ai` for staging Cloud Run, Cloud SQL, GCS, Secret Manager, and Cloud Tasks, AND either register a staging Firebase Auth app inside `distributorap-ai` OR intentionally keep auth pointed at `chrome-index-0knl3` temporarily with explicit cross-project IAM review.
   - **Option B (Split Cross-Project: Auth in `chrome-index-0knl3`, Backend in `distributorap-ai`):** Technically feasible because `verifyIdToken()` verifies public RS256 Google certificates via `FIREBASE_PROJECT_ID=chrome-index-0knl3`. **However**, `verifyIdToken(token, true)` calls Firebase Admin Identity Toolkit (`accounts:lookup`) to check token revocation (`REQUIRE_STRICT_FIREBASE_REVOCATION=true`), which requires granting the `distributorap-ai` runtime service account **`roles/firebaseauth.viewer`** on `chrome-index-0knl3` AND updating [firebase-admin.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/firebase-admin.ts) so `projectId` reads `process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId` cleanly (currently `firebase-admin.ts` hardcodes `firebaseConfig.projectId`).
   - **Option C (Separate Environments via Dedicated Projects later):** For Production (post-staging), Google Cloud best practice is a dedicated `distributorap-ai-prod` project separate from staging (`distributorap-ai` or `distributorap-ai-staging`) so staging IAM/secrets can never reach production customer data.
3. **Never Select `float-ai-82239`:** `float-ai-82239` is in `DELETE_REQUESTED` state and inaccessible.

---

## 4. Required Reconciliation Outcome

**Status:** **`PROJECT IDENTITY CONFLICT — RESOLUTION REQUIRED`**

Target staging GCP project remains **UNCONFIRMED**. Before any Phase 4.8B provisioning:
1. User must explicitly approve `distributorap-ai` (`1040942213871`) as the staging infrastructure project (and link an active billing account).
2. User must decide between **Option A** (configure staging Firebase Auth cleanly under `distributorap-ai` / separate staging Firebase app) or **Option B** (retain `chrome-index-0knl3` for Firebase Auth temporarily while granting `distributorap-ai` runtime SA cross-project `roles/firebaseauth.viewer` — note operator currently lacks `roles/owner` on `chrome-index-0knl3` unless upgraded!).
