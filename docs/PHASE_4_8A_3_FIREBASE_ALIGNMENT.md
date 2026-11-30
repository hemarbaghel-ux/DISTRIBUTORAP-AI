# PHASE 4.8A.3 — Firebase Configuration Consistency & Auth Readiness (`distributorap-ai`)

> **Non-Mutation Notice:** No Firebase apps, Identity Platform configs, or service-account keys were created, copied, or modified in GCP or `firebase-applet-config.json`.

---

## 1. Live Firebase & Identity Platform Inspection (`--project=distributorap-ai`)

| Check | Endpoint / Method | Live Result |
|---|---|---|
| **Firebase Project Status** | `GET firebase.googleapis.com/v1beta1/projects/distributorap-ai` | `state: "ACTIVE"`, `projectId: "distributorap-ai"`, `projectNumber: "1040942213871"`, `hostingSite: "distributorap-ai"` |
| **Registered Web Apps** | `GET firebase.googleapis.com/v1beta1/projects/distributorap-ai/webApps` | **1 existing Web App:** `displayName: "DistributorAP AI"`, `appId: "1:1040942213871:web:690b20c915a5c4f24a491a"`, `state: "ACTIVE"` |
| **Identity Toolkit Auth Config** | `GET identitytoolkit.googleapis.com/admin/v2/projects/distributorap-ai/config` | **`HTTP 404 Not Found`** *(Firebase Auth / Identity Toolkit API is enabled, but Identity Toolkit Auth configuration has **NOT** yet been initialized on `distributorap-ai`!)* |
| **Supported IdP Configs** | `GET identitytoolkit.googleapis.com/v2/projects/distributorap-ai/defaultSupportedIdpConfigs` | **`HTTP 404 Not Found`** *(No Google/Email sign-in providers configured yet)* |
| **Admin SDK Service Account** | `gcloud iam service-accounts list --project=distributorap-ai` | `firebase-adminsdk-fbsvc@distributorap-ai.iam.gserviceaccount.com` exists with `roles/firebase.sdkAdminServiceAgent` and `roles/iam.serviceAccountTokenCreator` |
| **Operator Permissions** | `:testIamPermissions` on `distributorap-ai` | `firebase.projects.get`, `firebaseauth.configs.get/update`, `firebaseauth.users.get`, `firebase.clients.list/create` = **GRANTED** |

---

## 2. Local Code & Config Verification

1. **Explicit Staging `FIREBASE_PROJECT_ID` (`src/middleware/auth.ts` & `src/lib/firebase-admin.ts`):**
   - `firebase-admin.ts` resolves `process.env.FIREBASE_PROJECT_ID` first and returns `undefined` when `NODE_ENV === 'production'` if unset — **never** falling back to `firebase-applet-config.json`.
   - `assertProductionAuthConfiguration()` enforces `APPROVED_GCP_PROJECTS = new Set(['distributorap-ai'])`, rejects `OUT_OF_SCOPE_LEGACY_PROJECTS` (`chrome-index-0knl3`, `float-ai-82239`), and asserts equality with `EXPECTED_GCP_PROJECT_ID`.
2. **Claim & Revocation Verification (`src/middleware/auth.ts`):**
   - `assertFirebaseTokenClaims()` verifies `uid`, `exp`, `iss === https://securetoken.google.com/distributorap-ai`, and `aud === distributorap-ai`.
   - `isStrictRevocationRequired()` defaults to `true` in production (`adminAuth.verifyIdToken(token, true)` -> fails closed `401 TOKEN_REVOCATION_UNAVAILABLE`).
3. **Trusted Org Membership Isolation (`src/db/repository.ts` + RLS):**
   - `assertOrgMembership(req.user!.uid, orgId)` resolves membership exclusively from PostgreSQL `organization_members` and enforces transaction-local RLS (`app.current_org_id`), ignoring client-supplied org IDs.
4. **Local Development & Legacy `firebase-applet-config.json` Preservation:**
   - `firebase-applet-config.json` still contains the local dev applet (`chrome-index-0knl3`) used only in non-production dev (`NODE_ENV !== 'production'`). Production/staging builds must inject the `distributorap-ai` web app (`1:1040942213871:web:690b20c915a5c4f24a491a`) config and `FIREBASE_PROJECT_ID="distributorap-ai"`.
   - Unit tests in [firebaseAuthValidation.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/firebaseAuthValidation.test.ts) now use `TEST_PROJECT = 'distributorap-ai'`, and [phase48a3ConfigAlignment.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/phase48a3ConfigAlignment.test.ts) verifies fail-closed rejection of `chrome-index-0knl3`, `float-ai-82239`, missing `FIREBASE_PROJECT_ID`, and `iss`/`aud` mismatches.

---

## 3. Prerequisite for Phase 4.8B Provisioning

Before staging logins work against `distributorap-ai`, an authorized administrator (after Phase 4.8B authorization) must:
1. Initialize Firebase Authentication on `distributorap-ai` (Console → Firebase Authentication → Get Started, or Identity Toolkit initialization API) and enable approved sign-in providers (Email/Password and/or Google OAuth), plus add the Cloud Run staging URL to `authorizedDomains`.
2. Export the `distributorap-ai` web config for Web App `1:1040942213871:web:690b20c915a5c4f24a491a` for staging frontend builds (without copying keys/credentials from `chrome-index-0knl3`).
3. Grant the new `distributorap-staging-run@distributorap-ai.iam.gserviceaccount.com` runtime SA `roles/firebaseauth.viewer` on `distributorap-ai` so `verifyIdToken(token, true)` revocation checks succeed.
