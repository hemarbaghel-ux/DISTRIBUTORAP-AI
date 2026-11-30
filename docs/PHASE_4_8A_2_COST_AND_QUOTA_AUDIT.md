# PHASE 4.8A.2 — Cost & Quota Feasibility Audit (`chrome-index-0knl3`, `asia-southeast1`)

> **Billing & Budget Disclaimer:** Although `billingEnabled: true` on `chrome-index-0knl3` (`billingAccounts/01975A-******-147228`), the operator has **0 billing permissions** to verify payment standing, spending caps, or existing budgets. All estimates below assume **0% free-tier subsidy** for paid operation. **Cloud Billing budget alerts are notifications only, never hard spending caps.** No spending ceiling is assumed approved.

---

## 1. Live Quota Inspection (`chrome-index-0knl3` via `consumerQuotaMetrics`)

Queried read-only from `serviceusage.googleapis.com/v1beta1/projects/chrome-index-0knl3/services/*/consumerQuotaMetrics`:

| Service | Quota Metric | Observed Limit in `chrome-index-0knl3` | Current Utilization / Conflict | Sufficient for Staging? |
|---|---|---|---|---|
| **Cloud Run** | `run.googleapis.com/services` (`asia-southeast1`) | **`2`** services/region | `float` uses **`1 / 2`** (`1` slot left) | **TIGHT** (`distributorap-staging-api` consumes last slot) |
| **Cloud Run** | `run.googleapis.com/max_regions` | **`1`** region/project | Locked to `asia-southeast1` (`float`) | **TIGHT** (no secondary region allowed) |
| **Cloud Run** | `run.googleapis.com/active_revisions` (`asia-southeast1`) | **`4`** active revisions | `float` active (`>= 1` used) | **TIGHT** (canary/blue-green traffic splits constrained) |
| **Cloud Run** | `run.googleapis.com/cpu_allocation` (`asia-southeast1`) | **`6000` milli-vCPU** (`6` vCPUs) | Shared with `float` (`1` app + `0.5` proxy vCPU/instance) | **SUFFICIENT FOR MINIMAL** (`max=3 x 1 vCPU`), tight if `float` scales |
| **Cloud Run** | `run.googleapis.com/mem_allocation` (`asia-southeast1`) | **`15,032,385,536` bytes** (`14 GiB`) | Shared with `float` (`3.25 GiB`/instance) | **SUFFICIENT FOR MINIMAL**, tight under burst |
| **Cloud Run** | `run.googleapis.com/jobs` (`asia-southeast1`) | **`0` / unset** | Unusable | Cloud Run Jobs unavailable |
| **Cloud SQL** | `sqladmin.googleapis.com/developer_edition_instance_count` | **`2`** per project | `ai-studio-2283c702` + `ai-studio-3142ff09` consume **`2 / 2`** | **EXHAUSTED (`0` left)** *(must use `ENTERPRISE` instead)* |
| **Cloud SQL** | `sqladmin.googleapis.com/mutate` / `connect` (`asia-southeast1`) | `100`–`180`/min; `200`/min connect | Unused for DistributorAP | **SUFFICIENT** (Enterprise instance-count limit governed by Compute/SQL backend, not verified due to `compute.googleapis.com` disabled) |
| **GCS** | `storage.googleapis.com/internet_egress_bandwidth` (`asia-southeast1`) | `50,000,000,000` (`50 GB/s`) | Nominal | **SUFFICIENT** (quota ok; creation IAM **DENIED**) |
| **Monitoring / Logging** | `alertPolicies/count` (`2000`), `dashboards/count` (`1000`), `log_sinks_count` (`200`) | Generous project limits | Read-only checked | **SUFFICIENT** (creation IAM **DENIED**) |
| **Secret Manager & Cloud Tasks** | Org Policy `constraints/gcp.restrictServiceUsage` | **`0` (Blocked)** | Disallowed at Org level | **UNSUFFICIENT / BLOCKED** |
| **Artifact Registry** | API disabled | N/A | API disabled & IAM denied | **BLOCKED** |

---

## 2. Monthly Staging Cost Scenarios (`asia-southeast1`, USD)

### Price Verification & Benchmark Telemetry Basis (Reconciled from Phase 4.8A.1)
- **Verified Published GCP Unit Prices (`asia-southeast1`):**
  - Cloud SQL (`ENTERPRISE`, Zonal): `db-f1-micro` (~$8–$10/mo compute), `db-g1-small` (~$25–$28/mo compute), PD_SSD `$0.17/GiB-mo`, automated backup `$0.08/GiB-mo`.
  - Cloud Run (`asia-southeast1` Tier 2): request-based `$0.00003360/vCPU-s`, `$0.00000350/GiB-s`, `$0.40/1M requests`; instance-based (`min=1` warm) `$0.00002160/vCPU-s`, `$0.00000240/GiB-s`.
  - GCS Standard: `$0.023/GB-mo`, Class A `$0.005/1k`, Class B `$0.0004/1k`.
  - Artifact Registry: `$0.10/GiB-mo`; Secret Manager *(if unblocked)*: `$0.06/version-mo` + `$0.03/10k ops`; Cloud Tasks *(if unblocked)*: `$0.40/1M ops`; Cloud Logging ingestion: `$0.50/GiB`.
- **Verified Gemini API Unit Prices & Repo Held-Out Benchmarks:**
  - **`gemini-4-hydrogen` (Primary):** **`$1.50`/1M input, `$7.50`/1M output+thinking**. Measured avg (`heldout-cmp-hydrogen.json`): `5,958.0` in / `844.0` out + `1,080.0` thinking (`1,924.0` billable output) = **`$0.0234/doc` avg** (`$0.0301/doc` P95).
  - **`gemini-3.1-flash-lite` (Fallback/Efficient):** **`$0.25`/1M input, `$1.50`/1M output**. Measured avg (`heldout-live-flashlite-100.json`): `1,039.86` in / `1,170.31` out = **`$0.0020/doc` avg** (`$0.0038/doc` P95).
- **Explicitly Labeled Unverified / Estimated SKUs:**
  - **`db-custom-2-4096` Zonal Enterprise (`asia-southeast1`):** Exact single-zone SKU not queried live; estimated by halving verified HA rates (`~$191.70/mo` for 2 vCPU + 4 GiB @ 730 hrs/mo).
  - **External Internet Egress:** Assumed `$0.12/GB` Premium Tier estimate.
  - **Cloud Monitoring Custom Metrics:** Estimated `$0–$5/mo` above platform-free metrics.

### Three Scenario Cost Breakdown

| Cost Component | Minimal Staging (`200` docs/mo) | Moderate Testing (`2,500` docs/mo) | Higher-Volume Simulation (`15,000` docs/mo) | Pricing Label |
|---|---:|---:|---:|---|
| **Cloud SQL (`POSTGRES_18`, `ENTERPRISE`, PITR)** | `db-f1-micro` + 10 GiB SSD + backup/WAL: **$12.00** | `db-g1-small` + 20 GiB SSD + 25 GiB backup/WAL: **$31.90** | `db-custom-2-4096` Zonal (*estimated*) + 50 GiB SSD + 75 GiB backup/WAL: **~$206.20** | Verified (`f1`/`g1`/disk/backup); Estimated (`custom-2-4096`) |
| **Cloud Run (`asia-southeast1` Tier 2)** | `min=0, max=2`: **~$0.50 – $1.50** | `min=0, max=3`: **~$3.50 – $5.00** | `min=1, max=5` warm base + burst: **~$70.00 – $85.00** | Verified SKU / Estimated usage |
| **GCS Private Storage (`asia-southeast1`)** | 1 GB + versions/ops: **$0.03 – $0.25** | 10 GB + versions/ops: **$0.40 – $1.00** | 60 GB + versions/ops: **$2.30 – $4.00** | Verified SKU |
| **Backups / Object Versioning** | Included in SQL backup (`$0.80`) + <$0.05 GCS versions | Included in SQL (`$2.00`) + <$0.20 GCS versions | Included in SQL (`$6.00`) + <$0.60 GCS versions | Verified SKU |
| **Networking & Internet Egress** | ~1 GB: **$0.12 – $0.50** | ~10 GB: **$1.20 – $2.00** | ~50 GB: **$6.00 – $10.00** | Estimated (`$0.12/GB`) |
| **Artifact Registry (`asia-southeast1`)** | ~1.5 GiB: **$0.15** | ~3 GiB: **$0.30** | ~5 GiB: **$0.50** | Verified SKU *(currently blocked/disabled)* |
| **Secret Manager** | 3 secrets: **$0.20** | 4 secrets: **$0.30** | 4 secrets: **$0.70** | Verified SKU *(currently org-policy blocked)* |
| **Cloud Tasks (`asia-southeast1`)** | 600 ops: **<$0.01** | 10k ops: **<$0.01** | 60k ops: **$0.03** | Verified SKU *(currently org-policy blocked)* |
| **Cloud Logging & Monitoring** | ~1 GiB logs: **$0.50 – $2.00** | ~5 GiB logs + metrics: **$3.50 – $5.50** | ~25 GiB logs + metrics: **$14.50 – $17.50** | Verified Logging / Estimated Monitoring |
| **Gemini AI Tokens (`3.1-flash-lite` ↔ `4-hydrogen`)** | Flash-Lite: **$0.40 – $0.77**<br>Hydrogen: **$4.67 – $6.02** | Flash-Lite: **$5.04 – $9.62**<br>Hydrogen: **$58.42 – $75.31** | Flash-Lite: **$30.23 – $57.71**<br>Hydrogen: **$350.51 – $451.85** | Verified rates + Repo benchmark telemetry |
| **Estimated Monthly Total (Gross Pre-Free-Tier)** | **Flash-Lite:** ~$14 – $17/mo<br>**Hydrogen:** ~$18 – $23/mo | **Flash-Lite:** ~$46 – $56/mo<br>**Hydrogen:** ~$100 – $121/mo | **Flash-Lite:** **~$330 – $382/mo**<br>**Hydrogen:** **~$650 – $776/mo** | Combined |

---

## 3. Quota & Financial Risk Conclusion

1. **Free-Tier Quotas Incompatible with Scale:** Even before IAM/org-policy failures, `chrome-index-0knl3` is capped at `2` Cloud Run services/region (`1/2` used by `float`), `1` region, `4` active revisions, `0` Cloud Run jobs, and `2/2` Developer Cloud SQL instances already consumed.
2. **Gemini Tier Risk on Managed Billing:** Without `billing.accounts.get` visibility, staging risks running against free-tier / AI Studio managed quotas instead of a customer-verified Pay-as-you-go Tier 1 billing account.
