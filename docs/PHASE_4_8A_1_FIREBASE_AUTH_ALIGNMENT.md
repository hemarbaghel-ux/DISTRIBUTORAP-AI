# PHASE 4.8A.1 — Firebase Authentication Alignment (`distributorap-ai`)

> **Zero Firebase Cloud Mutations Performed:** Existing Firebase projects and `firebase-applet-config.json` were not altered on the cloud or in non-prod test defaults. Backend code now fails closed without implicit reliance on `chrome-index-0knl3` in production/staging.

---

## 1. Local Code Hardening Applied

| File | Previous Behavior | Corrected Behavior (Phase 4.8A.1) |
|---|---|---|
| [firebase-admin.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/firebase-admin.ts) | Unconditionally initialized `firebase-admin` with `firebaseConfig.projectId` (`chrome-index-0knl3`). | Resolves `(process.env.FIREBASE_PROJECT_ID ?? '').trim()` first; in `NODE_ENV === 'production'`, returns `undefined` if unset so it never silently binds to legacy config. Keeps non-prod fallback strictly for local dev/tests. |
| [auth.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/middleware/auth.ts) | `getExpectedFirebaseProjectId()` fell back to `firebaseConfig.projectId` in all environments; empty `expectedProjectId` skipped `iss`/`aud` comparison. | 1. In `NODE_ENV === 'production'`, `getExpectedFirebaseProjectId()` ignores `firebaseConfig.projectId` completely.<br>2. Added `assertProductionAuthConfiguration()`: fails closed (`AUTH_CONFIG_ERROR`) if `FIREBASE_PROJECT_ID` is missing, malformed, references disallowed projects (`chrome-index-0knl3`, `float-ai-82239`), or conflicts with `EXPECTED_GCP_PROJECT_ID`.<br>3. `assertFirebaseTokenClaims()` fails closed (`AUTH_CONFIG_ERROR`) in production if `expectedProjectId` is empty, otherwise strictly validates `iss`, `aud`, `exp`, and `uid`. |
| [createApp.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/createApp.ts) & [server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts) | Only checked storage config at startup. | Production startup calls `assertProductionRuntimeConfiguration()` enforcing GCS storage + `FIREBASE_PROJECT_ID` + Cloud SQL built-in auth + `distributorap-ai` project consistency before listening. |

**Unchanged Multi-Tenant Security Guarantees:**
- Client-supplied `organizationId` is never trusted for authorization (`assertOrgMembership(req.user!.uid, orgId)` verifies DB row in `organization_members` + RBAC permission + transaction-local `withOrgRlsContext` setting `app.current_org_id`).
- Production `isStrictRevocationRequired()` returns `true` -> rejects tokens when revocation check fails (`401 TOKEN_REVOCATION_UNAVAILABLE`).

---

## 2. Clean Staging Firebase Setup Steps (Deferred to Phase 4.8B Authorization)

`distributorap-ai` (`1040942213871`) already has `firebase.googleapis.com`, `identitytoolkit.googleapis.com`, `securetoken.googleapis.com`, `service-1040942213871@gcp-sa-firebase.iam.gserviceaccount.com`, and `firebase-adminsdk-fbsvc@distributorap-ai.iam.gserviceaccount.com`.

When authorized in Phase 4.8B:
1. Register a Firebase Web App inside `distributorap-ai` (`firebase apps:create WEB distributorap-staging-web --project=distributorap-ai`).
2. Enable Email/Password (or approved IdP) sign-in providers in Firebase Console for `distributorap-ai` (`roles/firebaseauth.admin` / Project Owner).
3. Export the public web config (`projectId: "distributorap-ai"`, `authDomain: "distributorap-ai.firebaseapp.com"`, `apiKey`, `appId`) into staging build configuration (or staging `firebase-applet-config.json` before `vite build`), leaving zero references to `chrome-index-0knl3`.
4. Set `FIREBASE_PROJECT_ID="distributorap-ai"` and `EXPECTED_GCP_PROJECT_ID="distributorap-ai"` on Cloud Run (`cloud-run-service.template.yaml`).
