# PHASE 4.8A.2 — Chrome-index Project Access, IAM & Deployment Feasibility Final Report

## Final Status

**`FAIL — CHROME-INDEX PROJECT NOT SAFE OR FEASIBLE FOR STAGING`**

*(Summary Verdict: `chrome-index-0knl3` is a Google AI Studio managed project inside external organization `organizations/71994629047` where `roles/owner` is held solely by Google's managed-projects service agent `service-347526023249@gcp-sa-managedprojects.iam.gserviceaccount.com`. Organization Policy `constraints/gcp.restrictServiceUsage` explicitly blocks `secretmanager.googleapis.com` and `cloudtasks.googleapis.com`; the active operator lacks IAM admin, Service Account creation, private GCS bucket creation/policy, Artifact Registry, Cloud SQL instance update/IAM, monitoring write, and Cloud Billing permissions; quotas are free-tier constrained and shared with the live `float` Cloud Run service and two Developer Cloud SQL instances; and existing Phase 4.8A.1 code/Terraform guards intentionally forbid `chrome-index-0knl3`.)*

---

## 1. Selected Target & Operator Identity

| Item | Verified Value |
|---|---|
| **GCP Project ID** | `chrome-index-0knl3` |
| **GCP Project Number** | `718357619953` |
| **Target Region** | `asia-southeast1` |
| **Lifecycle State** | `ACTIVE` (parent `folder/785001410739` → `organization/71994629047`) |
| **Authenticated Operator** | `hemarbaghel@gmail.com` (`gcloud` active account & ADC `authorized_user`, `quota_project_id = distributorap-ai`) |
| **Visible Human Owner / IAM Admin / Org Admin** | **None.** `hemarbaghel@gmail.com` is NOT a member/admin of `organizations/71994629047`; `folders describe` and `organizations describe` returned `PERMISSION_DENIED`; only `service-347526023249@gcp-sa-managedprojects.iam.gserviceaccount.com` holds `roles/owner`. |

---

## 2. Summary of IAM Permissions & Org Policy Blockers

*(Complete 50+ permission matrix recorded in [PHASE_4_8A_2_IAM_PERMISSION_MATRIX.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_IAM_PERMISSION_MATRIX.md); remediation request in [PHASE_4_8A_2_ADMIN_ACCESS_REQUIREMENTS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_ADMIN_ACCESS_REQUIREMENTS.md).)*

- **GRANTED (`chrome-index-0knl3` project level):** `resourcemanager.projects.get`, `getIamPolicy`, `serviceusage.services.list`, `orgpolicy.policy.get`, `iam.serviceAccounts.list`, `iam.serviceAccounts.actAs` *(existing SAs only)*, `run.services.{list,create,update,get,setIamPolicy}`, `cloudsql.{instances.list,instances.create,instances.get,databases.create,users.create}`, `storage.buckets.{list,get}`, `firebase.projects.get`, `firebaseauth.{configs.get,configs.update,users.get,users.create,users.update}`, `firebase.clients.{list,create}`, `monitoring.{alertPolicies,dashboards,timeSeries}.list`, `logging.{logs,logEntries,sinks}.list`.
- **DENIED (Blocking Staging Isolation & Deployment):**
  - `resourcemanager.projects.setIamPolicy`, `serviceusage.services.enable`
  - `iam.serviceAccounts.{create,get,setIamPolicy}`, `iam.serviceAccountKeys.{create,delete}` *(avoided)*
  - `cloudsql.instances.{update,setIamPolicy}`, `cloudsql.backupRuns.{list,create}`, `cloudsql.instances.restoreBackup`
  - `storage.buckets.{create,update,setIamPolicy}`
  - `artifactregistry.repositories.{list,create,get,uploadArtifacts}` *(API also disabled)*
  - `secretmanager.{secrets.list,secrets.create,secrets.get,versions.add,versions.access}` *(also blocked by org policy)*
  - `cloudtasks.queues.{list,create,update}` *(also blocked by org policy)*
  - `monitoring.{alertPolicies,dashboards,timeSeries}.create`, `logging.{logEntries,sinks}.create`
  - `billing.accounts.{get,getSpendingInformation,getIamPolicy}`, `billing.budgets.{get,create}` *(0/6 on attached billing account)*
- **NOT TESTABLE (Project API):** `billing.resourceAssociations.create` (HTTP 400 at project `testIamPermissions`; `DENIED` on billing account resource).
- **Org Policy Hard Block (`constraints/gcp.restrictServiceUsage`):** Enforced allowlist omits **`secretmanager.googleapis.com`** and **`cloudtasks.googleapis.com`** (`RESOURCE_USAGE_RESTRICTION_VIOLATED`).

### Escalation Path
No human administrator is exposed inside `organizations/71994629047`. Proceeding with `chrome-index-0knl3` would require either: (a) an authorized `organizations/71994629047` administrator exempting `secretmanager`/`cloudtasks`, enabling `artifactregistry`, and granting separated least-privilege roles (never `Owner`/`Editor` shortcuts), or (b) executing an authorized `managedprojects` upgrade/detachment (`hemarbaghel@gmail.com` holds `roles/managedprojects.upgrader`, behavior untested in this read-only phase) into an operator-controlled organization/billing account.

---

## 3. Billing, Existing Resources & Isolation Findings

- **Billing Status ([PHASE_4_8A_2_BILLING_STATUS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_BILLING_STATUS.md)):** `billingEnabled: true` via `billingAccounts/01975A-******-147228`, **but** `gcloud billing accounts list` returns `[]` and operator holds `0/6` permissions on the billing account (`billingbudgets.googleapis.com` also unavailable to verify alerts). Payment method, spending caps, and commercial Tier-1 Gemini eligibility cannot be confirmed.
- **Existing Inventory ([PHASE_4_8A_2_RESOURCE_ISOLATION_AUDIT.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_RESOURCE_ISOLATION_AUDIT.md)):**
  - Cloud Run service `float` (`asia-southeast1`, `https://float-xwnfqqfeja-as.a.run.app`, uses `718357619953-compute@developer.gserviceaccount.com` + `ai-studio-2283c702`, inline env secrets, `invoker-iam-disabled: true`).
  - Cloud SQL `ai-studio-2283c702` & `ai-studio-3142ff09` (`POSTGRES_18`, `18.6`, `db-dev-small`, `DEVELOPER`, `STOPPED`, backups disabled).
  - GCS bucket `run-sources-718357619953-ift-asia-southeast1` (`ASIA-SOUTHEAST1`, `public_access_prevention: inherited`, 1-day auto-delete).
  - Three pre-existing SAs (`ais-sa`, `718357619953-compute`, `firebase-adminsdk-fbsvc`), plus MakerSuite principals holding project-wide `roles/iam.serviceAccountTokenCreator`.
- **Isolation Decision:** Existing resources were left 100% untouched. Although proposed names (`distributorap-staging-api`, `distributorap-staging-pg18`, `distributorap_staging`, `distributorap-staging-docs-718357619953`, `distributorap-staging`, `distributorap-staging-jobs`, and 3 dedicated `distributorap-staging-*` SAs) have zero name collisions, **true isolation CANNOT be achieved** because creating dedicated SAs, creating a private GCS bucket, provisioning Secret Manager secrets, and restricting SQL/auth IAM are all currently **blocked**.

---

## 4. Firebase, Cost, Quota & Local Verification Summary

- **Firebase Feasibility ([PHASE_4_8A_2_FIREBASE_FEASIBILITY.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_FIREBASE_FEASIBILITY.md)):** Firebase Auth (`IDENTITY_PLATFORM`) is active on `chrome-index-0knl3` with Google Sign-In enabled and operator permissions granted, **but** shares 20 `authorizedDomains` (`float-studio.ai.studio`, `pypilot.ai.studio`, etc.), cannot bind `roles/firebaseauth.viewer` onto a new dedicated runtime SA, and is explicitly blocked in [auth.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/middleware/auth.ts#L34).
- **Quotas & Monthly Costs ([PHASE_4_8A_2_COST_AND_QUOTA_AUDIT.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_COST_AND_QUOTA_AUDIT.md)):**
  - Live `chrome-index-0knl3` caps: `run.googleapis.com/services = 2` (`1/2` used by `float`), `max_regions = 1`, `active_revisions = 4`, `cpu_allocation = 6,000m`, `mem_allocation = 14 GiB`, `run/jobs = 0`, `developer_edition_instance_count = 2` (`2/2` exhausted).
  - Estimated monthly gross pre-free-tier totals (`asia-southeast1`):
    - **200 docs/mo:** `~$14–$17` (Flash-Lite) / `~$18–$23` (Hydrogen @ `$0.0234/doc` avg)
    - **2,500 docs/mo:** `~$46–$56` (Flash-Lite) / `~$100–$121` (Hydrogen)
    - **15,000 docs/mo:** `~$330–$382` (Flash-Lite) / `~$650–$776` (Hydrogen) *(includes estimated `db-custom-2-4096` zonal SQL ~$191.70/mo compute and `$0.12/GB` egress)*.
- **Local Verification ([PHASE_4_8A_2_TEST_RESULTS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_TEST_RESULTS.md)):**
  - `npm.cmd run lint` → **PASS**; `npm.cmd run build` → **PASS** (`5.54s`); `npm.cmd run db:check` → **VERIFIED** (`31` tables, `28` RLS + `FORCE RLS`); `verify-cloud-sql-readiness.ts` → **COMPATIBLE**; `backup-restore-verify.ts` → **VERIFIED**; `phase48a1ConfigAlignment.test.ts` → **6/6 PASS**; `phase472StorageFallbackSafety.test.ts` → **9/9 PASS**; complete suite (`--test-concurrency=2`) → **103/103 PASS** (`0` failed, `0` skipped; initial `--test-concurrency=3` run saw `102/103` with 1 `ETIMEDOUT` in subprocess boot test under parallel load). `terraform` CLI not installed locally.
- **Deployment Readiness ([PHASE_4_8A_2_DEPLOYMENT_READINESS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_DEPLOYMENT_READINESS.md)):** Templates in `infra/staging/*` and `.env.example` still target `distributorap-ai`; exact local correction plan documented without altering application behavior.

---

## 5. Local Files Modified & Deliverable Inventory

- **Existing Repository Files Modified:** **None (`0` code, config, migration, or schema files altered).**
- **Created Phase 4.8A.2 Deliverable Documents (`docs/`):**
  1. [PHASE_4_8A_2_FINAL_REPORT.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_FINAL_REPORT.md)
  2. [PHASE_4_8A_2_PROJECT_IDENTITY.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_PROJECT_IDENTITY.md)
  3. [PHASE_4_8A_2_IAM_PERMISSION_MATRIX.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_IAM_PERMISSION_MATRIX.md)
  4. [PHASE_4_8A_2_ADMIN_ACCESS_REQUIREMENTS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_ADMIN_ACCESS_REQUIREMENTS.md)
  5. [PHASE_4_8A_2_BILLING_STATUS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_BILLING_STATUS.md)
  6. [PHASE_4_8A_2_RESOURCE_ISOLATION_AUDIT.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_RESOURCE_ISOLATION_AUDIT.md)
  7. [PHASE_4_8A_2_FIREBASE_FEASIBILITY.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_FIREBASE_FEASIBILITY.md)
  8. [PHASE_4_8A_2_STAGING_FEASIBILITY.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_STAGING_FEASIBILITY.md)
  9. [PHASE_4_8A_2_DEPLOYMENT_READINESS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_DEPLOYMENT_READINESS.md)
  10. [PHASE_4_8A_2_COST_AND_QUOTA_AUDIT.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_COST_AND_QUOTA_AUDIT.md)
  11. [PHASE_4_8A_2_TEST_RESULTS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_2_TEST_RESULTS.md)

---

## 6. Complete Log of Read-Only GCP Inspection Commands Executed

1. `gcloud.cmd config list --format="json"`
2. `gcloud.cmd auth list --format="json"`
3. `gcloud.cmd projects describe chrome-index-0knl3 --quiet --format="json"`
4. `gcloud.cmd billing projects describe chrome-index-0knl3 --quiet --format="json"`
5. `gcloud.cmd organizations list --quiet --format="json"`
6. `gcloud.cmd projects get-ancestors chrome-index-0knl3 --quiet --format="json"`
7. `gcloud.cmd projects get-iam-policy chrome-index-0knl3 --quiet --format="json"`
8. `gcloud.cmd services list --enabled --project=chrome-index-0knl3 --quiet --format="value(config.name)"`
9. `gcloud.cmd run services list --project=chrome-index-0knl3 --region=asia-southeast1 --quiet --format="json"`
10. `gcloud.cmd sql instances list --project=chrome-index-0knl3 --quiet --format="json"`
11. `gcloud.cmd storage buckets list --project=chrome-index-0knl3 --quiet --format="json"`
12. `gcloud.cmd artifacts repositories list --project=chrome-index-0knl3 --location=asia-southeast1 --quiet --format="json"`
13. `gcloud.cmd secrets list --project=chrome-index-0knl3 --quiet --format="json"`
14. `gcloud.cmd tasks queues list --project=chrome-index-0knl3 --location=asia-southeast1 --quiet --format="json"`
15. `gcloud.cmd iam service-accounts list --project=chrome-index-0knl3 --quiet --format="json"`
16. `gcloud.cmd resource-manager org-policies list --project=chrome-index-0knl3 --quiet --format="json"`
17. `gcloud.cmd resource-manager org-policies describe constraints/gcp.restrictServiceUsage --project=chrome-index-0knl3 --effective --format="json"`
18. `gcloud.cmd org-policies list --project=chrome-index-0knl3 --show-unset --format="json"`
19. `gcloud.cmd billing accounts list --format="json"`
20. `gcloud.cmd billing budgets list --billing-account=<REDACTED> --format="json"`
21. `gcloud.cmd services list --project=chrome-index-0knl3 --filter="config.name:artifactregistry.googleapis.com" --format="json"`
22. `POST https://cloudresourcemanager.googleapis.com/v1/projects/chrome-index-0knl3:testIamPermissions` (10 service permission batches + extra permissions check)
23. `GET https://storage.googleapis.com/storage/v1/b/run-sources-718357619953-ift-asia-southeast1/iam/testPermissions?...`
24. `POST https://run.googleapis.com/v2/projects/chrome-index-0knl3/locations/asia-southeast1/services/float:testIamPermissions`
25. `POST https://iam.googleapis.com/v1/projects/chrome-index-0knl3/serviceAccounts/<sa>:testIamPermissions` (3 existing SAs)
26. `POST https://cloudbilling.googleapis.com/v1/billingAccounts/<REDACTED>:testIamPermissions`
27. `gcloud.cmd iam roles describe <freeTierRole> --organization=71994629047 --format="json"` (`PERMISSION_DENIED`)
28. `GET https://firebase.googleapis.com/v1beta1/projects` / `/projects/chrome-index-0knl3` / `/webApps` & `identitytoolkit.googleapis.com/{admin/v2/projects/chrome-index-0knl3/config, v2/projects/chrome-index-0knl3/defaultSupportedIdpConfigs}`
29. `GET https://serviceusage.googleapis.com/v1beta1/projects/chrome-index-0knl3/services/{sqladmin,run,storage,monitoring,logging,identitytoolkit}.googleapis.com/consumerQuotaMetrics`
30. `gcloud.cmd sql tiers list --project=chrome-index-0knl3 --quiet --format="json"`
31. `gcloud.cmd resource-manager folders describe 785001410739 --quiet --format="json"` & `gcloud.cmd organizations describe 71994629047 --quiet --format="json"` (`PERMISSION_DENIED`)

---

## 7. Explicit Non-Mutation Confirmation

**Confirmed:** Zero GCP mutations occurred during Phase 4.8A.2. No APIs were enabled or disabled, no billing accounts or budgets were modified, no IAM policies or service accounts were created or changed, no buckets/instances/services/repos/secrets/queues were created or altered, Terraform was not applied, no cloud migrations ran, existing `float` and `ai-studio-*` resources remained untouched, and Phase 4.8B was **not** started.
