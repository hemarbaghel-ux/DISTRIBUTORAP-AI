# PHASE 4.8A.2 — Administrator Access & Least-Privilege Request Requirements (`chrome-index-0knl3`)

> **Summary Finding:** **No human Owner, human Project IAM Administrator, or visible Organization Administrator exists in `chrome-index-0knl3`.** Because `chrome-index-0knl3` is a Google AI Studio managed project inside external organization `organizations/71994629047`, standard IAM grants cannot be issued by `hemarbaghel@gmail.com` directly unless the project is either formally upgraded/migrated out of managed-projects control by an authorized administrator or superseded by a non-managed project.

---

## 1. Administrative Ownership Audit

| Question | Observed Answer | Evidence |
|---|---|---|
| Does a human `roles/owner` exist? | **No** | Only `service-347526023249@gcp-sa-managedprojects.iam.gserviceaccount.com` holds `roles/owner` |
| Does a human Project IAM Administrator exist? | **No** | Zero human principals hold `roles/resourcemanager.projectIamAdmin` |
| Is a human Organization Administrator visible? | **No** | `organizations/71994629047` is absent from `gcloud.cmd organizations list`; `organizations describe 71994629047` & `folders describe 785001410739` return `PERMISSION_DENIED` |
| Can `hemarbaghel@gmail.com` modify project IAM? | **No** | `resourcemanager.projects.setIamPolicy` = **DENIED** |
| Is a separate org/managed-project admin required? | **Yes** | Required for `constraints/gcp.restrictServiceUsage` exemptions (`secretmanager`, `cloudtasks`), `artifactregistry` enablement, SA creation, GCS creation, and Cloud SQL `update` |
| Is the account blocked by org policy & managed-project rules? | **Yes** | `constraints/gcp.restrictServiceUsage` rejects `secretmanager.googleapis.com` and `cloudtasks.googleapis.com`; free-tier roles & quotas enforce AI Studio caps |

---

## 2. Escalation Path

1. **Primary Technical Blocker (`organizations/71994629047`):** Organization `71994629047` is Google's AI Studio Managed Projects hierarchy (`folder/768141529910/.../785001410739`). External customer operators cannot request ad-hoc `roles/orgpolicy.policyAdmin` changes on Google's multi-tenant managed-projects org.
2. **Project Upgrade / Detachment Path (`roles/managedprojects.upgrader`):** `hemarbaghel@gmail.com` holds `roles/managedprojects.upgrader` on `chrome-index-0knl3`. In Google Cloud Managed Projects / AI Studio, upgrading or moving a project requires attaching a user-controlled Billing Account and transferring/re-associating the project out of the restricted free-tier folder (subject to product workflow constraints; **not tested or invoked during this read-only audit**).
3. **Administrator Review Required:** If an enterprise administrator **does** manage `chrome-index-0knl3` after migration or project upgrade, they must review and apply the exact separated role set below — **never** grant broad `roles/owner` or `roles/editor` to deployment/runtime workloads as a shortcut.

---

## 3. Precise Least-Privilege Administrator Request (Separated Roles)

### A. Organization Policy & API Enablement Prerequisites (Org/Project Admin Only)
1. Exempt `secretmanager.googleapis.com` and `cloudtasks.googleapis.com` from `constraints/gcp.restrictServiceUsage` on `projects/chrome-index-0knl3` (currently blocked by org policy).
2. Enable `artifactregistry.googleapis.com`, `secretmanager.googleapis.com`, and `cloudtasks.googleapis.com` (`--project=chrome-index-0knl3`).
3. Confirm quota sufficiency in `asia-southeast1` (`run.googleapis.com/services` >= 2 unused or clean isolation; Cloud SQL Enterprise instance eligibility).

### B. Deployment / Operator Permissions (`user:hemarbaghel@gmail.com` — Staging Provisioning)
*Instead of `roles/owner` or `roles/editor`:*
- `roles/serviceusage.serviceUsageAdmin` (enable required APIs)
- `roles/iam.serviceAccountAdmin` (create dedicated `distributorap-staging-*` SAs; avoid `iam.serviceAccountKeyAdmin` to keep auth keyless)
- `roles/resourcemanager.projectIamAdmin` (or delegated IAM role scoped via IAM Conditions to `distributorap-staging-*` SAs only)
- `roles/storage.admin` (create private bucket `distributorap-staging-docs-718357619953` with UBLA, PAP, versioning, and bucket-level IAM)
- `roles/artifactregistry.admin` (create `distributorap-staging` repo and push images)
- `roles/cloudsql.admin` (provision `distributorap-staging-pg18` `ENTERPRISE` with PITR, deletion protection, and flags)
- `roles/secretmanager.admin` (create empty secret containers and manage secret IAM)
- `roles/cloudtasks.admin` (create `distributorap-staging-jobs` queue)
- `roles/run.admin` + `roles/iam.serviceAccountUser` (scoped to `distributorap-staging-run`, not existing SAs)
- `roles/monitoring.alertPolicyEditor` + `roles/monitoring.dashboardEditor` + `roles/logging.configWriter` (create alerts, dashboards, and audit log sinks)

### C. Runtime Service Account (`distributorap-staging-run@chrome-index-0knl3.iam.gserviceaccount.com`)
- `roles/cloudsql.client` (project level — connect via Cloud SQL Auth Proxy)
- `roles/storage.objectUser` (**bucket-scoped ONLY** on `gs://distributorap-staging-docs-718357619953`, NOT project-wide)
- `roles/secretmanager.secretAccessor` (**secret-scoped ONLY** on `distributorap-staging-sql-password`, `distributorap-staging-gemini-api-key`, `distributorap-staging-worker-secret`)
- `roles/cloudtasks.enqueuer` (project/queue level)
- `roles/logging.logWriter` and `roles/monitoring.metricWriter` (runtime telemetry)

### D. Migration Administrator Service Account (`distributorap-staging-migrator@chrome-index-0knl3.iam.gserviceaccount.com`)
- `roles/cloudsql.client` only (Schema/DDL runs via Cloud SQL Auth Proxy under `postgres` admin credential injected at migration time; zero GCS or Secret Manager runtime write bindings).

### E. Observability Reader Service Account (`distributorap-staging-obs@chrome-index-0knl3.iam.gserviceaccount.com`)
- `roles/logging.viewer` and `roles/monitoring.viewer` (read-only telemetry access; zero Cloud SQL, GCS, or Secret Manager access).

### F. Billing Administration Permissions (`billingAccounts/01975A-******-147228` or Replacement Billing Account)
- `roles/billing.viewer` (read cost tables, verify active payment method, view budgets/alerts) for operator auditability, and `roles/billing.costsManager` / `roles/billing.admin` for an authorized financial owner to configure `$50`/mo budget alert notifications.
