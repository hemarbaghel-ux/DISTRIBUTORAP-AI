# PHASE 4.8A.3 — Cost & Quota Review (`distributorap-ai`, `asia-southeast1`)

> **Billing & Isolation Notice:** `distributorap-ai` (`1040942213871`) currently has `billingEnabled: false`. None of `chrome-index-0knl3`'s free-tier quota limits apply to `distributorap-ai`. Paid-service quotas (`run`, `sqladmin`, `artifactregistry`, `secretmanager`, `cloudtasks`) remain uninitialized until those APIs are enabled after billing linkage in Phase 4.8B.

---

## 1. Regional Quotas Observed on `distributorap-ai`

1. **Currently Enabled Services Audited (`consumerQuotaMetrics`):**
   - `storage.googleapis.com` (`asia-southeast1` / global): `google_egress_bandwidth = 200,000,000,000` (200 GB/s), `anywhere_cache_storage_size = 19,327,352,832`.
   - `identitytoolkit.googleapis.com`: `default = 30,000/min/user`, `query_user_info = 900/min`, `send_verification_code = 4,000,000/d`.
2. **Services Pending Billing Linkage & API Enablement (`run`, `sqladmin`, `artifactregistry`, `secretmanager`, `cloudtasks`):**
   - Currently `SERVICE_DISABLED` (`0` active instances, `0` quotas instantiated yet).
   - Once billing is linked and APIs are enabled in Phase 4.8B, verify default regional `run.googleapis.com/cpu_allocation`, `sqladmin` Enterprise instance/vCPU limits, and **Gemini API Paid Spend Tier 1 RPM/TPM** limits in `distributorap-ai` before running Scenario 3 (15,000 docs/mo) volume tests; do not request quota increases during Phase 4.8A.3.

---

## 2. Revalidated Monthly Staging Cost Scenarios (`asia-southeast1`, USD)

### Verified Rates vs. Unverified / Estimated Assumptions
- **Verified Published GCP SKUs (`asia-southeast1`):** Cloud SQL Enterprise Zonal `db-f1-micro` (~$8–$10/mo compute), `db-g1-small` (~$25–$28/mo compute), SSD `$0.17/GiB-mo`, backup storage `$0.08/GiB-mo`; Cloud Run Tier 2 request-based (`$0.00003360/vCPU-s`, `$0.00000350/GiB-s`, `$0.40/1M req`) and instance-based (`$0.00002160/vCPU-s`, `$0.00000240/GiB-s`); GCS Standard (`$0.023/GB-mo`, Class A `$0.005/1k`, Class B `$0.0004/1k`); Artifact Registry (`$0.10/GiB-mo`); Secret Manager (`$0.06/version-mo`, `$0.03/10k ops`); Cloud Tasks (`$0.40/1M ops`); Cloud Logging (`$0.50/GiB`).
- **Verified Gemini API Rates & Held-Out Repo Benchmarks (Phase 4.8A.1):**
  - `gemini-4-hydrogen` (`$1.50`/1M in, `$7.50`/1M out+thinking): `5,958.0` avg input / `1,924.0` avg output+thinking (`1,080.0` thinking) = **`$0.0234/doc` avg** (`$0.0301/doc` P95).
  - `gemini-3.1-flash-lite` (`$0.25`/1M in, `$1.50`/1M out): `1,039.86` avg input / `1,170.31` avg output = **`$0.0020/doc` avg** (`$0.0038/doc` P95).
- **Explicitly Unverified / Estimated Items:** Single-zone `db-custom-2-4096` Enterprise estimated at `~$191.70/mo` compute (half of verified `asia-southeast1` HA hourly vCPU/GiB rates), external internet egress estimated at `$0.12/GB`, Cloud Monitoring custom metrics estimated at `$0–$5/mo`.

| Cost Component | Minimal Staging (`200` docs/mo) | Moderate Testing (`2,500` docs/mo) | Higher-Volume Sim (`15,000` docs/mo) |
|---|---:|---:|---:|
| Cloud SQL (`POSTGRES_18`, `ENTERPRISE`, PITR) | `db-f1-micro` + 10 GiB SSD + 10 GiB backup/WAL: **$12.00** | `db-g1-small` + 20 GiB SSD + 25 GiB backup/WAL: **$31.90** | `db-custom-2-4096` Zonal (*est.*) + 50 GiB SSD + 75 GiB backup/WAL: **~$206.20** |
| Cloud Run (`asia-southeast1` Tier 2) | `min=0, max=2`: **~$0.50 – $1.50** | `min=0, max=3`: **~$3.50 – $5.00** | `min=1, max=5` warm base + burst: **~$70.00 – $85.00** |
| GCS Private Bucket + Versioning | 1 GB + ops: **$0.03 – $0.25** | 10 GB + ops: **$0.40 – $1.00** | 60 GB + ops: **$2.30 – $4.00** |
| Networking & Internet Egress (*est. `$0.12/GB`*) | ~1 GB: **$0.12 – $0.50** | ~10 GB: **$1.20 – $2.00** | ~50 GB: **$6.00 – $10.00** |
| Artifact Registry (`asia-southeast1`) | ~1.5 GiB: **$0.15** | ~3 GiB: **$0.30** | ~5 GiB: **$0.50** |
| Secret Manager | 3 secrets: **$0.20** | 4 secrets: **$0.30** | 4 secrets: **$0.70** |
| Cloud Tasks (`asia-southeast1`) | 600 ops: **<$0.01** | 10k ops: **<$0.01** | 60k ops: **$0.03** |
| Cloud Logging & Monitoring | ~1 GiB logs: **$0.50 – $2.00** | ~5 GiB logs + metrics: **$3.50 – $5.50** | ~25 GiB logs + metrics: **$14.50 – $17.50** |
| Gemini Tokens (`3.1-flash-lite` ↔ `4-hydrogen`) | Flash-Lite: **$0.40 – $0.77**<br>Hydrogen: **$4.67 – $6.02** | Flash-Lite: **$5.04 – $9.62**<br>Hydrogen: **$58.42 – $75.31** | Flash-Lite: **$30.23 – $57.71**<br>Hydrogen: **$350.51 – $451.85** |
| **Gross Pre-Free-Tier Monthly Total** | **Flash-Lite:** ~$14 – $17/mo<br>**Hydrogen:** ~$18 – $23/mo | **Flash-Lite:** ~$46 – $56/mo<br>**Hydrogen:** ~$100 – $121/mo | **Flash-Lite:** **~$330 – $382/mo**<br>**Hydrogen:** **~$650 – $776/mo** |
