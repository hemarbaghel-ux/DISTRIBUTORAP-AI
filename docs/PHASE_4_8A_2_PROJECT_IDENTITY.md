# PHASE 4.8A.2 — Chrome-index Project Identity & Operator Audit

> **Phase Scope:** Strictly read-only audit (`--project=chrome-index-0knl3`). Zero cloud mutations executed.

---

## 1. Selected Target Project Identity

| Attribute | Verified Value | Verification Source |
|---|---|---|
| **Project ID** | `chrome-index-0knl3` | `gcloud.cmd projects describe chrome-index-0knl3` |
| **Project Number** | `718357619953` | `gcloud.cmd projects describe chrome-index-0knl3` |
| **Display Name** | *(Unset in `projects describe` output; Firebase hosting site `chrome-index-0knl3`)* | `gcloud.cmd projects describe` / Firebase REST API |
| **Lifecycle State** | `ACTIVE` (created `2026-08-19T18:13:19.043Z`) | `gcloud.cmd projects describe chrome-index-0knl3` |
| **Project Labels** | `firebase: enabled`, `firebase-core: disabled` | `gcloud.cmd projects describe chrome-index-0knl3` |
| **Parent Resource** | `folder/785001410739` | `gcloud.cmd projects describe` |
| **Ancestry Chain** | `project/chrome-index-0knl3` → `folder/785001410739` → `folder/547039680945` → `folder/887824122550` → `folder/768141529910` → `organization/71994629047` | `gcloud.cmd projects get-ancestors chrome-index-0knl3` |
| **Billing Attached** | `billingEnabled: true` (`billingAccounts/01975A-******-147228`) | `gcloud.cmd billing projects describe chrome-index-0knl3` |
| **Target Region** | `asia-southeast1` | Audit specification |

---

## 2. Active Local Operator & Credential Metadata

*(Credential contents, OAuth tokens, refresh tokens, and keys intentionally excluded.)*

- **Active `gcloud` Account:** `hemarbaghel@gmail.com` (`status: ACTIVE`, `gcloud.cmd auth list`)
- **Active `gcloud` CLI Config (`[default]`):** `core/account = hemarbaghel@gmail.com`, `core/project = distributorap-ai` *(ambient default was never relied upon; every audit command used explicit `--project=chrome-index-0knl3`)*
- **Application Default Credentials (`%APPDATA%\gcloud\application_default_credentials.json`):** `exists: true`, `type: "authorized_user"`, `quota_project_id: "distributorap-ai"`
- **Intended Human Operator Check:** `hemarbaghel@gmail.com` is the intended human operator account, **however** `gcloud.cmd organizations list` returns only `organizations/122511306657`, `organizations/663243785574`, `organizations/122671153399`, and `organizations/1094816965684` (all named `hemarbaghel-org`) — **`organizations/71994629047` (parent of `chrome-index-0knl3`) does NOT belong to `hemarbaghel@gmail.com`!**
- **Folder & Organization Access:** Both `gcloud.cmd resource-manager folders describe 785001410739` and `gcloud.cmd organizations describe 71994629047` returned `PERMISSION_DENIED`.

---

## 3. Project IAM Policy Bindings (`chrome-index-0knl3`)

Retrieved via `gcloud.cmd projects get-iam-policy chrome-index-0knl3 --quiet --format="json"`:

| Principal | Role Bound | Assessment |
|---|---|---|
| `serviceAccount:service-347526023249@gcp-sa-managedprojects.iam.gserviceaccount.com` | `roles/owner` | Google Managed Projects service agent (`Owner`) |
| `user:hemarbaghel@gmail.com` | `organizations/71994629047/roles/cloudSqlUserFreeTier` | Custom AI Studio free-tier SQL role (`iam.roles.get` denied) |
| `user:hemarbaghel@gmail.com` | `organizations/71994629047/roles/firebaseUserFreeTier` | Custom AI Studio free-tier Firebase role (`iam.roles.get` denied) |
| `user:hemarbaghel@gmail.com` | `organizations/71994629047/roles/runSaasUserFreeTier` | Custom AI Studio free-tier Cloud Run role (`iam.roles.get` denied) |
| `user:hemarbaghel@gmail.com` | `roles/datastore.user`, `roles/firebase.viewer`, `roles/logging.viewer`, `roles/monitoring.viewer`, `roles/run.viewer`, `roles/serviceusage.apiKeysAdmin` | Limited viewer/API key roles |
| `user:hemarbaghel@gmail.com` | `roles/managedprojects.viewer`, `roles/managedprojects.upgrader`, `roles/managedprojects.deleter` | Google Managed Projects lifecycle roles |
| `serviceAccount:ais-sa@chrome-index-0knl3.iam.gserviceaccount.com` | `organizations/71994629047/roles/runServiceAccountFreeTier` | Existing AI Studio SA |
| `serviceAccount:718357619953-compute@developer.gserviceaccount.com` | `roles/cloudsql.client`, `roles/datastore.user`, `roles/firebasedataconnect.dataAdmin` | Default Compute SA (used by existing `float` service) |
| `serviceAccount:service-718357619953@gcp-sa-run-ai.iam.gserviceaccount.com` | `roles/cloudsql.client`, `roles/datastore.user` | Google-managed Run AI service agent |
| `serviceAccount:firebase-adminsdk-fbsvc@chrome-index-0knl3.iam.gserviceaccount.com` | `roles/firebase.sdkAdminServiceAgent`, `roles/iam.serviceAccountTokenCreator` | Firebase Admin SDK SA |
| `user:alkali-makersuite@prod.google.com`, `user:alkali-makersuite-applet-async@prod.google.com`, `user:cloud-boq-clientapi-fax@prod.google.com` | `roles/iam.serviceAccountTokenCreator` | Google AI Studio / MakerSuite internal service principals |
| Google service agents (`gcp-sa-firebase`, `firebase-rules`, `gcp-sa-firestore`, `serverless-robot-prod`) | Respective managed service-agent roles | Standard GCP service agents |

---

## 4. Organization Policy Constraints

- `gcloud.cmd resource-manager org-policies list --project=chrome-index-0knl3` returned `[]` at project override level, and `gcloud.cmd org-policies list --project=chrome-index-0knl3` failed (`orgpolicy.googleapis.com` is `SERVICE_DISABLED` and cannot be enabled by the operator).
- However, querying the effective constraint directly via `gcloud.cmd resource-manager org-policies describe constraints/gcp.restrictServiceUsage --project=chrome-index-0knl3 --effective` succeeded and revealed an **enforced Organization Policy allowlist (`listPolicy.allowedValues`)** containing 71 services:
  - **Allowed & Enabled:** `sqladmin.googleapis.com`, `run.googleapis.com`, `storage.googleapis.com`, `firebase.googleapis.com`, `identitytoolkit.googleapis.com`, `securetoken.googleapis.com`, `logging.googleapis.com`, `monitoring.googleapis.com`, `serviceusage.googleapis.com`, `cloudresourcemanager.googleapis.com`, `apikeys.googleapis.com`.
  - **Allowed by Org Policy, but Currently Disabled:** `artifactregistry.googleapis.com` (operator lacks `serviceusage.services.enable` to enable it).
  - **Explicitly Blocked by Org Policy (`RESOURCE_USAGE_RESTRICTION_VIOLATED`):** **`secretmanager.googleapis.com`** and **`cloudtasks.googleapis.com`** (both omitted from `allowedValues`; live `gcloud.cmd secrets list` and `gcloud.cmd tasks queues list` failed with `constraints/gcp.restrictServiceUsage` violation).

---

## 5. Project Classification & Ownership Significance

| Classification Criterion | Determination | Evidence |
|---|---|---|
| Regular Google Cloud project? | **No** | Owned by `gcp-sa-managedprojects`, `managedprojects.*` bindings |
| AI Studio-managed project? | **Yes** | Google-managed `Owner`, `ais-sa`, `alkali-makersuite*` principals, `managed-by: google-ai-studio` label on `float` |
| Part of an organization? | **Yes** (`organizations/71994629047`) | `get-ancestors` (not one of the operator's personal orgs) |
| Controlled by organization policies? | **Yes** | `constraints/gcp.restrictServiceUsage` actively blocks Secret Manager & Cloud Tasks |
| Subject to managed-project restrictions? | **Yes** | Free-tier custom roles, capped Cloud Run/SQL quotas, `billingAccounts list = []`, `roles/owner` inaccessible |

### Why Google-Managed Service Account Ownership Matters
The sole `roles/owner` principal on `chrome-index-0knl3` is `service-347526023249@gcp-sa-managedprojects.iam.gserviceaccount.com` (Google's Managed Projects control-plane agent), **not** `hemarbaghel@gmail.com`. Consequently:
1. The human operator has **no IAM administrative control** (`resourcemanager.projects.setIamPolicy` denied), cannot grant least-privilege roles to new service accounts, and cannot inspect or alter the custom org role definitions (`iam.roles.get` denied).
2. `billingEnabled: true` reflects Google's managed-project / AI Studio attachment (`billingAccounts/01975A-******-147228`), **not** operator-controlled billing or unlimited production capacity.
3. Organization `71994629047` controls service usage and quotas externally from the operator's own GCP organizations.
