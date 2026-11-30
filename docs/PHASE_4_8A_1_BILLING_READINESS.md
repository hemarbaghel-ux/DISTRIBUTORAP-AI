# PHASE 4.8A.1 — Billing Readiness Assessment (`distributorap-ai`)

> **Zero Billing Mutations Executed:** Billing was neither enabled nor linked during Phase 4.8A.1.

---

## 1. Read-Only Cloud Billing Findings

| Billing Check | Command Executed | Observed Result |
|---|---|---|
| **Project Billing Attachment** | `gcloud.cmd billing projects describe distributorap-ai --quiet --format="json"` | `billingEnabled: false`, `billingAccountName: ""` (unlinked) |
| **Visible Billing Accounts** | `gcloud.cmd billing accounts list --quiet --format="json"` | **`[]`** (zero billing accounts visible to `hemarbaghel@gmail.com`) |
| **Project Owner vs Billing** | `projects:testIamPermissions` vs Cloud Billing | `roles/owner` on project `distributorap-ai` grants project resource creation/IAM control, **NOT** billing-account rights (`billing.resourceAssociations.create` lives at Billing Account / Organization scope and fails validation on `projects:testIamPermissions`). |

### Missing Prerequisites & Required Owner Authorization
1. **No visible Cloud Billing Account:** Either `hemarbaghel@gmail.com` does not yet have a Cloud Billing account created/active in this Google account, OR an existing billing account owner must grant **`roles/billing.user`** (or **`roles/billing.admin`**) to `hemarbaghel@gmail.com` on that Billing Account.
2. **Required Action (External / Owner Console or CLI after permission granted):** Create or identify the billing account (`ACCOUNT_ID`), then authorize `gcloud billing projects link distributorap-ai --billing-account=<ACCOUNT_ID>`.

---

## 2. Cost Behavior Classification (Corrected Staging Architecture)

*(Detailed numeric models and SKUs appear in [PHASE_4_8A_1_COST_RECONCILIATION.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/PHASE_4_8A_1_COST_RECONCILIATION.md).)*

- **Fixed / Continuously Accruing Charges (Even When App Is Idle):**
  - Cloud SQL PostgreSQL instance compute (`db-f1-micro` / `db-g1-small` / `db-custom-2-4096`) when `activationPolicy = ALWAYS` (~$9–$110+/mo depending on tier).
  - Provisioned Cloud SQL `PD_SSD` disk (`$0.17/GiB-mo`) and automated backups/PITR WAL logs (`$0.08/GiB-mo` past included quota).
  - Cloud Run `minScale >= 1` warm instance idle CPU/memory if enabled (Scenario 3 only; kept `0` in minimal/moderate staging).
  - GCS stored PDFs & noncurrent object versions (`$0.023/GB-mo` Standard `asia-southeast1`), Secret Manager active versions past 6 free (`$0.06/version-mo`), Artifact Registry container image storage past 0.5 GiB free (`$0.10/GiB-mo`).
- **Charges That Continue Even When Cloud SQL Compute Is Stopped (`activationPolicy = NEVER`):**
  - Provisioned Cloud SQL SSD storage, retained automated backups, GCS bucket storage/versions, Artifact Registry images, and Secret Manager active secret versions continue billing monthly.
- **Usage-Dependent Charges:**
  - Gemini extraction & fallback token consumption (scales linearly with document pages, retries, and reasoning thoughts).
  - Cloud Run request execution (`vCPU-s`, `GiB-s`, request count past free tier), GCS Class A/B ops, Cloud Tasks ops past 1M/mo, Cloud Logging past 50 GiB/mo, and external internet egress.
- **Potential One-Time / Burst Charges:**
  - Temporary Cloud SQL PITR verification clones (`distributorap-staging-restore-verify` accrues full hourly instance compute until deleted — **must be deleted immediately after restore drills!**).
  - One-time full benchmark replay batches (e.g., running 146–500 test PDFs through `gemini-4-hydrogen`).

> **Important Guardrail Distinction:** GCP **Billing Budget Alerts notify only** after delayed billing aggregation and **do NOT cap API spend**. Hard protection requires DB/app/platform caps (`ORG_DAILY_INGEST_LIMIT`, `ORG_DAILY_TOKEN_BUDGET`, `maxScale`, `SQL_POOL_MAX`, Cloud Tasks retry/rate caps, and stopping/deleting test DB clones).
