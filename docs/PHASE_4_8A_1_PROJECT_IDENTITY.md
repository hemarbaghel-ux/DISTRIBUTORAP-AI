# PHASE 4.8A.1 — Selected Project Identity & Permissions Verification

> **Locked Target Project:** `distributorap-ai` (Project Number `1040942213871`)  
> **Target Region / Engine / Env:** `asia-southeast1` / PostgreSQL 18 / Staging  
> **Out-of-Scope Projects:** `chrome-index-0knl3` and `float-ai-82239` (not reused, referenced, or mutated).

---

## 1. Read-Only Project & CLI State Inspection (`--project=distributorap-ai`)

- **Authenticated `gcloud` Account:** `hemarbaghel@gmail.com` (`[core] account = hemarbaghel@gmail.com`, `project = distributorap-ai`)
- **ADC Metadata (`%APPDATA%\gcloud\application_default_credentials.json`):** `exists: true`, `type: "authorized_user"`, `quota_project_id: "distributorap-ai"`, `client_id_present: true` (credentials redacted)
- **Project Metadata (`gcloud.cmd projects describe distributorap-ai`):**
  - `projectId`: `distributorap-ai`
  - `projectNumber`: `1040942213871`
  - `name`: `DistributorAP AI`
  - `lifecycleState`: `ACTIVE`
  - `createTime`: `2026-11-25T15:06:41.263Z`
- **Billing Status (`gcloud.cmd billing projects describe distributorap-ai`):**
  - `billingEnabled`: `false`
  - `billingAccountName`: `""` (no billing account attached)
- **Existing Cloud Resources (`--project=distributorap-ai`):**
  - **GCS Buckets (`gcloud.cmd storage buckets list --project=distributorap-ai`):** `[]` (0 buckets)
  - **Cloud SQL (`sqladmin.googleapis.com`):** Disabled (`gcloud.cmd sql tiers list` confirmed API disabled; 0 instances)
  - **Cloud Run (`run.googleapis.com`), Artifact Registry (`artifactregistry.googleapis.com`), Secret Manager (`secretmanager.googleapis.com`), Cloud Tasks (`cloudtasks.googleapis.com`), IAM (`iam.googleapis.com`):** Not enabled in `services list --enabled`
  - **Enabled APIs (selected):** `firebase.googleapis.com`, `identitytoolkit.googleapis.com`, `securetoken.googleapis.com`, `storage.googleapis.com`, `logging.googleapis.com`, `monitoring.googleapis.com`, `serviceusage.googleapis.com`, `cloudresourcemanager.googleapis.com`, `sql-component.googleapis.com`
  - **IAM Service Agents Pre-Created:** `service-1040942213871@gcp-sa-firebase.iam.gserviceaccount.com` (`roles/firebase.managementServiceAgent`), `firebase-adminsdk-fbsvc@distributorap-ai.iam.gserviceaccount.com` (`roles/firebase.sdkAdminServiceAgent`, `roles/iam.serviceAccountTokenCreator`), `user:hemarbaghel@gmail.com` (`roles/owner`)

---

## 2. Explicit Project-Level `testIamPermissions` Verification

Executed directly against `https://cloudresourcemanager.googleapis.com/v1/projects/distributorap-ai:testIamPermissions` (`HTTP 200`):

| Operation Area | Tested Project Permission | Granted on `distributorap-ai`? | Notes |
|---|---|---|---|
| **Project / IAM Policy Admin** | `resourcemanager.projects.get`, `getIamPolicy`, `setIamPolicy` | **YES (`granted`)** | Can manage project IAM bindings |
| **API Enablement** | `serviceusage.services.enable` | **YES (`granted`)** | Wait: requires billing linked for paid APIs |
| **Service Account Creation & `actAs`** | `iam.serviceAccounts.create`, `iam.serviceAccounts.actAs` | **YES (`granted`)** | Sufficient for runtime/migrator/obs SAs |
| **Artifact Registry** | `artifactregistry.repositories.create` | **YES (`granted`)** | Sufficient once API enabled |
| **Cloud SQL Admin** | `cloudsql.instances.create` | **YES (`granted`)** | Sufficient once API & billing enabled |
| **GCS Bucket Admin** | `storage.buckets.create` | **YES (`granted`)** | Sufficient once billing enabled |
| **Secret Manager** | `secretmanager.secrets.create` | **YES (`granted`)** | Sufficient once API & billing enabled |
| **Cloud Tasks** | `cloudtasks.queues.create` | **YES (`granted`)** | Sufficient once API enabled |
| **Cloud Run Deployment** | `run.services.create` | **YES (`granted`)** | Sufficient once API & billing enabled |
| **Firebase Project Admin** | `firebase.projects.get` | **YES (`granted`)** | Clean Firebase agents present |
| **Billing Account Linkage** | `gcloud billing accounts list` / Billing Account IAM | **NOT CONFIRMED / MISSING BILLING ACCOUNT** | Project Owner (`roles/owner`) does **not** grant Billing Account permissions (`[]` returned in `billing accounts list`) |

**Result:** **13 / 13 project-level permissions verified granted (`status: 200`)** on `distributorap-ai`; **Billing linkage remains blocked until a Cloud Billing account is visible & authorized** (see [PHASE_4_8A_1_BILLING_READINESS.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_1_BILLING_READINESS.md)).
