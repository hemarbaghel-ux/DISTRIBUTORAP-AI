# PHASE 4.8A.2 — Firebase Authentication Feasibility (`chrome-index-0knl3`)

> **Non-Mutation Notice:** Zero Firebase apps, auth configs, Identity Platform providers, or users were created or altered. Public/client OAuth metadata is referenced cleanly; private secrets/keys are never created or displayed.

---

## 1. Existing Firebase & Identity Platform State (`chrome-index-0knl3`)

Verified via read-only REST calls (`firebase.googleapis.com/v1beta1/projects/chrome-index-0knl3`, `.../webApps`, `identitytoolkit.googleapis.com/admin/v2/projects/chrome-index-0knl3/config`, `.../defaultSupportedIdpConfigs`):

1. **Firebase Association:** **Yes** — `chrome-index-0knl3` (`718357619953`) is an active Firebase project (`state: ACTIVE`, `firebase: enabled`, `hostingSite: chrome-index-0knl3`).
2. **Registered Web Apps (`2` existing):**
   - `ai-studio-applet-webapp` (`1:718357619953:web:0567e47a5f460aa3443550`)
   - `ais-applet-3142ff09-0dbd-4d3e-bd05-5d0c4c178c26` (`1:718357619953:web:d3631c8238191c78443550` — currently referenced in local `firebase-applet-config.json`)
3. **Identity Toolkit (`IDENTITY_PLATFORM`) Configuration:**
   - **Google Sign-In Provider:** Enabled (`clientId: 718357619953-tjvuus817dq44tn44vgder8qarfg33ra.apps.googleusercontent.com`).
   - **`authorizedDomains` Shared Across Unrelated AI Studio Applets (`20` domains):** Includes `chrome-index-0knl3.firebaseapp.com`, `chrome-index-0knl3.web.app`, **`float-718357619953.asia-southeast1.run.app`**, **`float-studio.ai.studio`**, **`pypilot-718357619953.asia-southeast1.run.app`**, **`pypilot.ai.studio`**, plus 14 AI Studio `ais-*` preview origins.
4. **Firebase IAM & Operator Access:**
   - `hemarbaghel@gmail.com` holds `firebaseUserFreeTier` and `roles/firebase.viewer` -> `firebase.projects.get`, `firebaseauth.configs.get/update`, `firebaseauth.users.get/create/update`, and `firebase.clients.list/create` all returned **GRANTED**.
   - **Security Caution on Existing Identities:** `roles/iam.serviceAccountTokenCreator` is held project-wide by `firebase-adminsdk-fbsvc@chrome-index-0knl3.iam.gserviceaccount.com` AND external Google AI Studio principals (`alkali-makersuite@prod.google.com`, `alkali-makersuite-applet-async@prod.google.com`, `cloud-boq-clientapi-fax@prod.google.com`). Runtime backend workloads must **never** run as `firebase-adminsdk-fbsvc` or `718357619953-compute@developer.gserviceaccount.com`.

---

## 2. Backend Token Verification & Phase 4.8A.1 Fail-Closed Alignment

| Requirement | Current Code / Env Behavior | Feasibility in `chrome-index-0knl3` |
|---|---|---|
| **1. No silent Firebase project fallback** | [firebase-admin.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/firebase-admin.ts) & [auth.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/middleware/auth.ts) omit `firebase-applet-config.json` fallback when `NODE_ENV=production` | **Preserved** (`FIREBASE_PROJECT_ID` must be injected explicitly) |
| **2. Explicit `FIREBASE_PROJECT_ID`** | `assertProductionAuthConfiguration()` blocks startup if unset or mismatched with `EXPECTED_GCP_PROJECT_ID` | **CONFLICT IN CODE:** `auth.ts:34` & `runtimeConfigValidation.ts:19` explicitly block `chrome-index-0knl3` in `OUT_OF_SCOPE_LEGACY_PROJECTS` / `DISALLOWED_GCP_PROJECTS` (from Phase 4.8A.1) |
| **3. Token `iss` & `aud` validation** | `assertFirebaseTokenClaims()` enforces `iss === https://securetoken.google.com/<project>` & `aud === <project>` | Supported cleanly if same-project staging deployment is ever authorized |
| **4. Revocation verification** | `verifyFirebaseIdToken()` enforces `adminAuth.verifyIdToken(token, true)` when `REQUIRE_STRICT_FIREBASE_REVOCATION=true` | Requires Identity Toolkit read access on runtime SA (`roles/firebaseauth.viewer` or Firebase Admin SDK user lookup permission — **operator currently lacks IAM admin to grant on a new dedicated SA**) |
| **5. UID-based org membership** | Backend resolves org membership strictly from PostgreSQL (`organization_memberships` by verified `req.user.uid`) | **Preserved** (application-enforced) |
| **6. No trusting client-supplied org IDs** | Membership and RLS (`app.current_org_id`) bind DB queries to authenticated membership | **Preserved** |
| **7. No cross-application auth assumptions** | Shared Identity Platform user pool across `chrome-index-0knl3` means any user authenticating in another `chrome-index-0knl3` applet (`float`, `pypilot`) obtains a Firebase JWT with `aud=chrome-index-0knl3`! Although PostgreSQL rejects users lacking `organization_memberships`, **registration/org-creation isolation requires disabling open user creation or isolating staging in a separate Identity Platform tenant / dedicated project** | **Material Isolation Concern:** Shared user pool + shared `authorizedDomains` (`float-studio`, `pypilot`) + non-zero `ais-applet` reuse |

---

## 3. Staging Firebase App Feasibility Conclusion

- Technically, Firebase Authentication & Identity Toolkit **are active** on `chrome-index-0knl3`, and `hemarbaghel@gmail.com` holds `firebase.clients.create` and `firebaseauth.configs.update` permissions (`firebaseUserFreeTier`).
- **However**, using `chrome-index-0knl3`'s Firebase Auth pool for DistributorAP AI introduces **three material security & readiness obstacles**:
  1. **Shared Identity Pool & Domains:** Tokens minted by `pypilot` or `float-studio` apps in the same Firebase project carry the same `iss`/`aud` (`chrome-index-0knl3`), forcing reliance on strict PostgreSQL invite-only org membership and multi-tenant isolation rather than clean Auth-project isolation.
  2. **Dedicated Runtime SA IAM Blocked:** DistributorAP's least-privilege `distributorap-staging-run` SA cannot be created or granted `roles/firebaseauth.viewer` (to perform strict `checkRevoked=true` lookups cleanly) because `iam.serviceAccounts.create` and `resourcemanager.projects.setIamPolicy` are **DENIED**.
  3. **Phase 4.8A.1 Hard-Block in Application Code:** `auth.ts` (`OUT_OF_SCOPE_LEGACY_PROJECTS`) intentionally rejects `FIREBASE_PROJECT_ID="chrome-index-0knl3"` in `NODE_ENV=production`; changing this violates Phase 4.8A.2's restriction against silently altering application behavior without separate authorization.
