# PHASE 4.8A.3 — IAM Permission Revalidation (`distributorap-ai`)

> **Verification Rules Applied:** Every result below was re-tested live against `https://cloudresourcemanager.googleapis.com/v1/projects/distributorap-ai:testIamPermissions` (`--project=distributorap-ai`). HTTP 200 responses were evaluated strictly by the exact returned `permissions[]` array. No IAM bindings were modified.

---

## 1. Revalidated Project-Level IAM Permission Matrix

| Category | Permission Tested | Current Status | Notes & Nuances |
|---|---|---|---|
| **Service Usage** | `serviceusage.services.list` | **GRANTED** | Can list enabled/disabled APIs |
| **Service Usage** | `serviceusage.services.enable` | **GRANTED** | Paid API enablement still requires active billing attached first |
| **Project IAM** | `resourcemanager.projects.get`, `getIamPolicy`, `setIamPolicy` | **GRANTED** | Operator holds `roles/owner` and can create least-privilege SA bindings |
| **IAM & SAs** | `iam.serviceAccounts.list`, `.create`, `.get`, `.setIamPolicy`, `.actAs` | **GRANTED** | Full lifecycle for dedicated `distributorap-staging-{run,migrator,obs}` SAs |
| **Cloud Run** | `run.services.list`, `.create`, `.update`, `.get`, `.setIamPolicy` | **GRANTED** | API disabled (`SERVICE_DISABLED`); ready once enabled + billing active |
| **Cloud SQL** | `cloudsql.instances.{list,create,get,update,setIamPolicy}`, `databases.create`, `users.create`, `backupRuns.{list,create}`, `instances.restoreBackup` | **GRANTED** *(10/10)* | API disabled; supports `ENTERPRISE`, PITR, deletion protection, flags, backups |
| **Cloud Storage** | `storage.buckets.list`, `storage.buckets.create` | **GRANTED** | Operator can list and create buckets |
| **Cloud Storage** | `storage.buckets.get`, `.update`, `.setIamPolicy`, `storage.objects.create`, `.get` | **DENIED** *(at project IAM level)* | **Important GCP IAM Distinction:** `roles/owner` (basic role) omits `storage.buckets.update`, `setIamPolicy`, and `storage.objects.*` in Cloud IAM (`testIamPermissions`). Before configuring UBLA/PAP/versioning/bucket-level IAM on `distributorap-staging-docs-1040942213871` in Phase 4.8B, `roles/owner` must explicitly grant **`roles/storage.admin`** (capable via `resourcemanager.projects.setIamPolicy`) to the provisioning operator (or Terraform/bucket ACL creator). |
| **Artifact Registry** | `artifactregistry.repositories.{list,create,get,uploadArtifacts}` | **GRANTED** *(4/4)* | API disabled; ready once enabled + billing active |
| **Secret Manager** | `secretmanager.secrets.{list,create,get,setIamPolicy}`, `versions.{add,access}` | **GRANTED** *(6/6)* | API disabled; unrestricted by org policy (`allValues: ALLOW`) |
| **Cloud Tasks** | `cloudtasks.queues.{list,create,update}`, `cloudtasks.tasks.create` | **GRANTED** *(4/4)* | API disabled; unrestricted by org policy (`allValues: ALLOW`) |
| **Monitoring & Logging** | `monitoring.{alertPolicies,dashboards}.create`, `logging.{sinks,logEntries}.create` | **GRANTED** *(4/4)* | Observability setup permitted |
| **Firebase** | `firebase.projects.get`, `firebaseauth.{configs.get,configs.update,users.get}`, `firebase.clients.{list,create}` | **GRANTED** *(6/6)* | Web App registered; Auth Initialization still needed (Section 4) |
| **Billing (Project Assignment)** | `resourcemanager.projects.createBillingAssignment`, `deleteBillingAssignment` | **GRANTED** *(2/2)* | Project side of dual-control billing link is satisfied (`roles/owner`) |
| **Billing (Billing Account Scope)** | `billing.resourceAssociations.create`, `.list`, `billing.accounts.get`, `.list`, `billing.budgets.get`, `.create` | **NOT TESTABLE** at project endpoint (`HTTP 400`); **DENIED / NO BILLING ACCOUNT** (`gcloud billing accounts list = []`) | Cannot test against a billing account resource because zero billing accounts exist/are visible to `hemarbaghel@gmail.com`. Requires Billing Account Admin (`roles/billing.admin` or `roles/billing.user` on target Billing Account) |

---

## 2. Summary

- **51 / 56** project-level permissions tested on `distributorap-ai` returned **GRANTED**.
- **5 / 56** project-level Storage permissions (`storage.buckets.get/update/setIamPolicy`, `storage.objects.create/get`) returned **DENIED** because basic `roles/owner` omits Storage Admin object/bucket-IAM permissions in Cloud IAM — remediable by the Project Owner themselves (`resourcemanager.projects.setIamPolicy` is **GRANTED**) during Phase 4.8B by binding `roles/storage.admin` for provisioning.
- **6** Billing Account permissions are **NOT TESTABLE** at project level and **unavailable** because no Cloud Billing Account is visible or linked to `hemarbaghel@gmail.com`.
