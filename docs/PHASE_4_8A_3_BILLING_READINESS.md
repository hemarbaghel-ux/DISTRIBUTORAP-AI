# PHASE 4.8A.3 — Cloud Billing Readiness & Administrator Action Plan (`distributorap-ai`)

> **Safety Notice:** Zero billing accounts were created, linked, or altered, zero budgets were modified, and no payment details were requested or entered.

---

## 1. Revalidated Billing State (`--project=distributorap-ai`)

| Check | Command | Live Result |
|---|---|---|
| Project billing info | `gcloud.cmd billing projects describe distributorap-ai --quiet --format="json"` | `billingEnabled: false`, `billingAccountName: ""` |
| Operator billing accounts | `gcloud.cmd billing accounts list --quiet --format="json"` | `[]` *(no billing account visible to `hemarbaghel@gmail.com`)* |
| Project billing assignment permission | `projects/distributorap-ai:testIamPermissions` | `resourcemanager.projects.createBillingAssignment` = **GRANTED**, `deleteBillingAssignment` = **GRANTED** |
| Billing account permissions | `projects/distributorap-ai:testIamPermissions` | `billing.resourceAssociations.create`, `billing.accounts.*`, `billing.budgets.*` = **NOT TESTABLE at project scope** (must be granted on a Cloud Billing Account resource) |

---

## 2. Project Ownership vs. Billing Administration (Official Google Cloud Dual-Control Model)

Per current Google Cloud IAM documentation for linking a project to a Cloud Billing account, **Project Owner (`roles/owner`) alone cannot link billing unless they also have permissions on a Cloud Billing account**:

1. **Required on the Target Project (`distributorap-ai`):**
   - Permission: `resourcemanager.projects.createBillingAssignment` (and `deleteBillingAssignment` to unlink).
   - Predefined Roles: `roles/owner`, `roles/editor`, or `roles/billing.projectManager`.
   - **Status for `hemarbaghel@gmail.com`:** **GRANTED** (`roles/owner`).
2. **Required on the Cloud Billing Account (`billingAccounts/<BILLING_ACCOUNT_ID>`):**
   - Permission: `billing.resourceAssociations.create` (plus `billing.accounts.get` / `list` to view, and `billing.budgets.*` to configure budgets).
   - Predefined Roles: **Billing Account User** (`roles/billing.user` — minimum to link projects) or **Billing Account Administrator** (`roles/billing.admin` — full billing, payment, budget, and user management).
   - **Status for `hemarbaghel@gmail.com`:** **MISSING / NO VISIBLE BILLING ACCOUNT.** Organization/Project roles do not automatically propagate downward onto Cloud Billing accounts.
3. **Current Conclusion:**
   - Billing is **disabled** (`billingEnabled: false`) on `distributorap-ai`.
   - An authorized **Billing Account Owner / Administrator** (or the account holder establishing/administering their Cloud Billing account) is required before Phase 4.8B can enable paid APIs (`sqladmin`, `run`, `artifactregistry`, `secretmanager`, `cloudtasks`) or provision staging resources.

---

## 3. Exact Instructions for Authorized Billing Account Administrator

*(Do NOT execute during Phase 4.8A.3; perform only when ready for Phase 4.8B.)*

1. **Establish or Confirm Cloud Billing Account:** Sign in as the authorized billing holder in Google Cloud Console (`Billing`) and confirm an active commercial Cloud Billing account (or create one under the organization/account holder).
2. **Grant Minimum Linkage Role (`roles/billing.user`) or Manage Directly:**
   - Either the Billing Account Administrator associates `distributorap-ai` directly, **or** grants `hemarbaghel@gmail.com` `roles/billing.user` on `billingAccounts/<BILLING_ACCOUNT_ID>` (plus `roles/billing.viewer` / `roles/billing.costsManager` if viewing/budgeting is delegated).
3. **Associate Billing Account with `distributorap-ai`:**
   ```bash
   gcloud billing projects link distributorap-ai --billing-account=<BILLING_ACCOUNT_ID>
   ```
4. **Verify Linkage & Enabled Status:**
   ```bash
   gcloud billing projects describe distributorap-ai --format="json"
   ```
   Confirm `billingEnabled: true` and `billingAccountName: "billingAccounts/<BILLING_ACCOUNT_ID>"`.

---

## 4. Defense-in-Depth Spending Protection Controls

| Layer | Control | Scope & Explicit Limitation |
|---|---|---|
| **Cloud Billing Budgets** | Configure monthly budget notifications at **50%**, **80%**, and **100%** (e.g., `$50`/mo baseline in `terraform.tfvars.example`) | **Notifications only — NOT hard spending caps.** Charges continue unless separate automated/manual shutdown actions occur |
| **Application AI & Ingest Quotas** | `ORG_DAILY_INGEST_LIMIT="200"`, `ORG_DAILY_TOKEN_BUDGET="500000"`, `GEMINI_TIMEOUT_MS="35000"`, `GEMINI_TOTAL_TIMEOUT_MS="75000"`, `GEMINI_FALLBACK_MODEL="gemini-3.1-flash-lite"` | Enforced per organization inside Node backend; bounds application-driven Gemini token bursts |
| **Cloud Run Scaling Caps** | `minScale="0"`, `maxScale="3"`, `containerConcurrency="20"`, `timeoutSeconds="180"` | Caps simultaneous container vCPU/memory cost during staging |
| **Cloud SQL Connection & Storage Bounds** | `SQL_POOL_MAX="10"`, `SQL_STATEMENT_TIMEOUT_MS="30000"`, `SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS="60000"`, `sql_tier="db-g1-small"`, `sql_disk_size_gb=20` | Prevents runaway connection exhaustion and oversized fixed compute |
| **Cloud Tasks Retry Limits** | `max_dispatches_per_second=5`, `max_concurrent_dispatches=5`, `max_attempts=5`, `max_retry_duration=1800s` | Prevents infinite retry amplification on failing extraction jobs |
| **Restore-Clone Hygiene** | Drop/delete any temporary backup-restore verification DB or Cloud SQL clone immediately after DR drills (`backup-restore-verify` cleanup) | Prevents lingering orphaned compute/storage billing |

*(Combined, these controls reduce runaway cost risk but do **not** impose a universal hard dollar cap on Google Cloud billing.)*
