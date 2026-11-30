# PHASE 4.8A.2 — Detailed IAM Permission Matrix (`chrome-index-0knl3`)

> **Verification Method:** Live `:testIamPermissions` calls against `cloudresourcemanager.googleapis.com/v1/projects/chrome-index-0knl3:testIamPermissions` (HTTP 200 responses evaluated strictly by exact returned `permissions[]` array), supplemented by resource-level `:testIamPermissions` on Cloud Run service `float`, GCS bucket `run-sources-718357619953-ift-asia-southeast1`, service accounts, and `billingAccounts/01975A-******-147228`, plus direct read-only CLI checks. Zero IAM mutations occurred.

---

## 1. Project-Level & Architecture Permission Matrix

*(Permissions marked `NOT TESTABLE` either rejected project-level `testIamPermissions` or govern resource/billing scopes not exposed cleanly at project level.)*

| Operation | Required permission | Current status | Required role or grant | Who can grant it |
|---|---|---|---|---|
| **Project Admin** — Inspect project | `resourcemanager.projects.get` | **GRANTED** | Existing (`managedprojects.viewer` / project bindings) | N/A |
| **Project Admin** — Read IAM policy | `resourcemanager.projects.getIamPolicy` | **GRANTED** | Existing | N/A |
| **Project Admin** — Modify IAM policy | `resourcemanager.projects.setIamPolicy` | **DENIED** | `roles/resourcemanager.projectIamAdmin` (or scoped custom IAM admin) | `service-347526023249@gcp-sa-managedprojects.iam.gserviceaccount.com` / Org `71994629047` Admin (unless project upgraded) |
| **Project Admin** — List APIs | `serviceusage.services.list` | **GRANTED** | Existing (`serviceusage.apiKeysAdmin` / viewer) | N/A |
| **Project Admin** — Enable APIs (`artifactregistry`) | `serviceusage.services.enable` | **DENIED** | `roles/serviceusage.serviceUsageAdmin` | Managed Projects / Org `71994629047` Admin |
| **Project Admin** — Read effective org policy | `orgpolicy.policy.get` | **GRANTED** | Existing | N/A |
| **IAM & SAs** — List service accounts | `iam.serviceAccounts.list` | **GRANTED** | Existing | N/A |
| **IAM & SAs** — Create dedicated SAs (`distributorap-staging-*`) | `iam.serviceAccounts.create` | **DENIED** | `roles/iam.serviceAccountAdmin` | Managed Projects / Org `71994629047` Admin |
| **IAM & SAs** — Inspect SA metadata | `iam.serviceAccounts.get` | **DENIED** | `roles/iam.serviceAccountViewer` / `Admin` | Managed Projects / Org `71994629047` Admin |
| **IAM & SAs** — Set SA-level IAM policy | `iam.serviceAccounts.setIamPolicy` | **DENIED** | `roles/iam.serviceAccountAdmin` | Managed Projects / Org `71994629047` Admin |
| **IAM & SAs** — Impersonate / attach SA to Cloud Run | `iam.serviceAccounts.actAs` | **GRANTED** *(existing SAs only)* | Existing (`runSaasUserFreeTier`) | N/A (would also be needed on newly created `distributorap-staging-run`) |
| **IAM & SAs** — Create SA keys *(avoided; keyless preferred)* | `iam.serviceAccountKeys.create` | **DENIED** | `roles/iam.serviceAccountKeyAdmin` *(not requested)* | Managed Projects / Org `71994629047` Admin |
| **IAM & SAs** — Delete SA keys *(inspection only)* | `iam.serviceAccountKeys.delete` | **DENIED** | `roles/iam.serviceAccountKeyAdmin` *(not requested)* | Managed Projects / Org `71994629047` Admin |
| **Cloud Run** — List services | `run.services.list` | **GRANTED** | Existing (`runSaasUserFreeTier` / `run.viewer`) | N/A |
| **Cloud Run** — Create service (`distributorap-staging-api`) | `run.services.create` | **GRANTED** | Existing (`runSaasUserFreeTier`) | N/A *(subject to quota `2` & SA creation)* |
| **Cloud Run** — Update service | `run.services.update` | **GRANTED** | Existing (`runSaasUserFreeTier`) | N/A |
| **Cloud Run** — Get service | `run.services.get` | **GRANTED** | Existing (`runSaasUserFreeTier` / `run.viewer`) | N/A |
| **Cloud Run** — Set service invoker IAM | `run.services.setIamPolicy` | **GRANTED** | Existing (`runSaasUserFreeTier`) | N/A |
| **Cloud SQL** — List instances | `cloudsql.instances.list` | **GRANTED** | Existing (`cloudSqlUserFreeTier`) | N/A |
| **Cloud SQL** — Create instance (`distributorap-staging-pg18`) | `cloudsql.instances.create` | **GRANTED** *(custom role bounds unknown)* | Existing (`cloudSqlUserFreeTier`) | N/A *(note `update` & `setIamPolicy` are DENIED)* |
| **Cloud SQL** — Get instance details | `cloudsql.instances.get` | **GRANTED** | Existing (`cloudSqlUserFreeTier`) | N/A |
| **Cloud SQL** — Patch / update PITR, flags, deletion protection | `cloudsql.instances.update` | **DENIED** | `roles/cloudsql.admin` | Managed Projects / Org `71994629047` Admin |
| **Cloud SQL** — Create database (`distributorap_staging`) | `cloudsql.databases.create` | **GRANTED** | Existing (`cloudSqlUserFreeTier`) | N/A |
| **Cloud SQL** — Create built-in DB user | `cloudsql.users.create` | **GRANTED** | Existing (`cloudSqlUserFreeTier`) | N/A |
| **Cloud SQL** — Manage SQL instance IAM policy | `cloudsql.instances.setIamPolicy` | **DENIED** | `roles/cloudsql.admin` | Managed Projects / Org `71994629047` Admin |
| **Cloud SQL** — Trigger / restore backups | `cloudsql.backupRuns.list`, `.create`, `instances.restoreBackup` | **DENIED** | `roles/cloudsql.admin` | Managed Projects / Org `71994629047` Admin |
| **Cloud Storage** — List buckets | `storage.buckets.list` | **GRANTED** | Existing | N/A |
| **Cloud Storage** — Create dedicated bucket (`distributorap-staging-docs-718357619953`) | `storage.buckets.create` | **DENIED** | `roles/storage.admin` | Managed Projects / Org `71994629047` Admin |
| **Cloud Storage** — Get bucket metadata | `storage.buckets.get` | **GRANTED** | Existing | N/A |
| **Cloud Storage** — Enable UBLA, PAP, versioning, lifecycle | `storage.buckets.update` | **DENIED** | `roles/storage.admin` | Managed Projects / Org `71994629047` Admin |
| **Cloud Storage** — Set bucket-scoped IAM policy | `storage.buckets.setIamPolicy` | **DENIED** | `roles/storage.admin` | Managed Projects / Org `71994629047` Admin |
| **Artifact Registry** — List repos | `artifactregistry.repositories.list` | **DENIED** | `roles/artifactregistry.reader` / `.admin` | Managed Projects / Org `71994629047` Admin (+ API enable) |
| **Artifact Registry** — Create repo (`distributorap-staging`) | `artifactregistry.repositories.create` | **DENIED** | `roles/artifactregistry.admin` | Managed Projects / Org `71994629047` Admin (+ API enable) |
| **Artifact Registry** — Get repo metadata | `artifactregistry.repositories.get` | **DENIED** | `roles/artifactregistry.reader` / `.admin` | Managed Projects / Org `71994629047` Admin (+ API enable) |
| **Artifact Registry** — Push container images | `artifactregistry.repositories.uploadArtifacts` | **DENIED** | `roles/artifactregistry.writer` / `.admin` | Managed Projects / Org `71994629047` Admin (+ API enable) |
| **Secret Manager** — List secrets | `secretmanager.secrets.list` | **DENIED** *(also Org-Policy blocked)* | `roles/secretmanager.admin` + Org Policy exemption | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Secret Manager** — Create secrets | `secretmanager.secrets.create` | **DENIED** *(also Org-Policy blocked)* | `roles/secretmanager.admin` + Org Policy exemption | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Secret Manager** — Inspect secret metadata | `secretmanager.secrets.get` | **DENIED** *(also Org-Policy blocked)* | `roles/secretmanager.viewer` / `.admin` | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Secret Manager** — Add secret versions (out-of-band) | `secretmanager.versions.add` | **DENIED** *(also Org-Policy blocked)* | `roles/secretmanager.secretVersionAdder` / `.admin` | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Secret Manager** — Access secret payloads | `secretmanager.versions.access` | **DENIED** *(also Org-Policy blocked)* | `roles/secretmanager.secretAccessor` | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Cloud Tasks** — List queues | `cloudtasks.queues.list` | **DENIED** *(also Org-Policy blocked)* | `roles/cloudtasks.viewer` / `.admin` + Org Policy exemption | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Cloud Tasks** — Create queue (`distributorap-staging-jobs`) | `cloudtasks.queues.create` | **DENIED** *(also Org-Policy blocked)* | `roles/cloudtasks.admin` + Org Policy exemption | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Cloud Tasks** — Update queue config | `cloudtasks.queues.update` | **DENIED** *(also Org-Policy blocked)* | `roles/cloudtasks.admin` + Org Policy exemption | Org `71994629047` Org Policy Admin + Project IAM Admin |
| **Firebase** — Read Firebase project metadata | `firebase.projects.get` | **GRANTED** | Existing (`firebaseUserFreeTier` / `firebase.viewer`) | N/A |
| **Firebase** — Read/update Auth config & users & web apps | `firebaseauth.configs.get`, `firebaseauth.configs.update`, `firebaseauth.users.get`, `firebaseauth.users.create`, `firebaseauth.users.update`, `firebase.clients.list`, `firebase.clients.create` | **GRANTED** | Existing (`firebaseUserFreeTier`) | N/A |
| **Monitoring & Logging** — Read alerts, dashboards, metrics, logs, sinks | `monitoring.alertPolicies.list`, `monitoring.dashboards.list`, `monitoring.timeSeries.list`, `logging.logs.list`, `logging.logEntries.list`, `logging.sinks.list` | **GRANTED** | Existing (`monitoring.viewer`, `logging.viewer`) | N/A |
| **Monitoring & Logging** — Create alert policies & dashboards | `monitoring.alertPolicies.create`, `monitoring.dashboards.create` | **DENIED** | `roles/monitoring.editor` / `.alertPolicyEditor` | Managed Projects / Org `71994629047` Admin |
| **Monitoring & Logging** — Write runtime timeSeries & log entries & sinks | `monitoring.timeSeries.create`, `logging.logEntries.create`, `logging.sinks.create` | **DENIED** | `roles/monitoring.metricWriter`, `roles/logging.logWriter`, `roles/logging.configWriter` | Managed Projects / Org `71994629047` Admin |
| **Billing** — View billing account & spending & budgets | `billing.accounts.get`, `billing.accounts.getSpendingInformation`, `billing.budgets.get`, `billing.budgets.create` | **DENIED** *(0/6 returned on billing account resource test)* | `roles/billing.viewer` / `roles/billing.admin` | Owner of `billingAccounts/01975A-******-147228` |
| **Billing** — Org-level billing association check | `billing.resourceAssociations.create` | **NOT TESTABLE** at project level (HTTP 400 at project endpoint; `DENIED` on billing account) | `roles/billing.user` / `roles/billing.projectManager` | Billing Account Admin |

---

## 2. Resource-Level Permission Checks (Read-Only)

1. **Cloud Run service `float` (`v2/.../services/float:testIamPermissions`):** Returned `["run.services.get", "run.services.setIamPolicy", "run.services.update"]` — confirming the operator's `runSaasUserFreeTier` grants write authority over the existing `float` service (which **must NOT be touched**).
2. **GCS bucket `run-sources-718357619953-ift-asia-southeast1` (`GET .../iam/testPermissions`):** Returned `["storage.buckets.get", "storage.objects.get", "storage.objects.list"]`; `storage.buckets.update`, `storage.buckets.setIamPolicy`, `storage.objects.create` were **DENIED**.
3. **Existing Service Accounts (`ais-sa@...`, `718357619953-compute@...`, `firebase-adminsdk-fbsvc@...`):** All three returned `["iam.serviceAccounts.actAs"]` only; `iam.serviceAccounts.get`, `getIamPolicy`, and `setIamPolicy` were **DENIED**.
4. **Billing Account `billingAccounts/01975A-******-147228:testIamPermissions`:** Returned empty array `[]` (**0 of 6 permissions granted**).
