# PHASE 4.8A.1 — Gemini Model & Staging Cost Reconciliation

> **Billing Disclaimer:** No billing account is attached to `distributorap-ai` yet. Monthly numbers below are pre-provisioning estimates combining verified published rates, measured held-out benchmark token telemetry, and explicitly labeled unverified assumptions. **No free-tier discounts are relied upon to deflate paid-tier operational costs.**

---

## 1. Gemini Model Verification & Token Unit Economics

### 1.1 Model Identity & Rate Verification
- **`gemini-4-hydrogen` (Primary Configured Extraction Model):** **VERIFIED** via Google Gemini API documentation (`v1beta1` / AI Studio / Gemini API, 1,048,576 context window, PDF/image/text inputs, adjustable thinking levels `LOW`/`MEDIUM`/`HIGH`/`XHIGH`):
  - **Input tokens:** **`$1.50` / 1M tokens**
  - **Output tokens (including reasoning/thinking steps):** **`$7.50` / 1M tokens**
  - **Context cache reads:** **`$0.075` / 1M tokens**
  - **Code Calibration Update:** Reconciled [aiCostModel.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/aiCostModel.ts#L16-L30) default from stale `$0.30/$2.50` to **`$1.50/$7.50`**.
- **`gemini-3.1-flash-lite` (Evaluated Fallback / High-Efficiency Model):** **VERIFIED**:
  - **Input tokens:** **`$0.25` / 1M tokens**
  - **Output tokens:** **`$1.50` / 1M tokens**
  - **Cached reads:** **`$0.025` / 1M tokens**
  - **Code Calibration Update:** Reconciled `aiCostModel.ts` default from `$0.075/$0.30` to **`$0.25/$1.50`**.
- **Endpoints & Rate Limits:** Gemini Developer API defaults to global routing (`ai.google.dev`), while Vertex AI regional endpoints enforce geographic data processing (`rate limits RPM/TPM/RPD` depend on project Pay-as-you-go Spend Tier 1+ after linking billing). Free-tier Gemini keys have restrictive RPM/RPD caps and allow Google product improvement review — staging documents require a **Paid Tier (billing-linked) project**!

### 1.2 Real Token Measurements from Repo Held-Out Benchmarks

Measured directly from [heldout-cmp-hydrogen.json](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/benchmarks/runs/heldout-cmp-hydrogen.json) (`4` succeeded requests; `11` failed under sandbox rate/timeout limits) and [heldout-live-flashlite-100.json](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/benchmarks/runs/heldout-live-flashlite-100.json) (`145` succeeded / `146` attempted):

| Model | Avg Input / Doc | Avg Output / Doc | Avg Reasoning (Thoughts) / Doc | Billable Output+Thoughts (Avg) | P95 Input / P95 Output+Thoughts | Verified Published Cost / Doc (Avg) | Verified Cost / Doc (P95) |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`gemini-4-hydrogen`** | `5,958.0` | `844.0` | **`1,080.0`** | `1,924.0` | `6,102` / `2,796` | **`$0.023367`** | **`$0.030123`** |
| **`gemini-3.1-flash-lite`** | `1,039.86` | `1,170.31` | `0.0` | `1,170.31` | `1,505` / `2,314` | **`$0.002015`** | **`$0.003847`** |

### 1.3 Monthly AI Token Spend (`0%` free-tier credit assumed, Avg ↔ P95 range)

| Monthly Volume | Using `gemini-4-hydrogen` (Primary) | Using `gemini-3.1-flash-lite` (Fallback / Preferred) |
|---:|---:|---:|
| **200 docs/mo** | **$4.67 – $6.02** (`~1.58M` tot tokens avg) | **$0.40 – $0.77** (`~0.44M` tot tokens avg) |
| **2,500 docs/mo** | **$58.42 – $75.31** (`~19.7M` tot tokens avg) | **$5.04 – $9.62** (`~5.53M` tot tokens avg) |
| **15,000 docs/mo** | **$350.51 – $451.85** (`~118.2M` tot tokens avg) | **$30.23 – $57.71** (`~33.15M` tot tokens avg) |

*(Note: Reasoning/thinking tokens on `gemini-4-hydrogen` account for 56% of its output tokens and ~62% of its total cost per document!)*

---

## 2. Three Infrastructure + AI Monthly Cost Scenarios (`asia-southeast1`, Without Relying on Free Tier)

### Explicit Pricing & Unverified Items Disclosure
- **Verified Published SKUs (`asia-southeast1`):** Cloud SQL `db-f1-micro` (~$8–$10/mo compute), `db-g1-small` (~$25–$28/mo compute), Cloud SQL SSD `$0.17/GiB-mo`, backup storage `$0.08/GiB-mo`; GCS Standard `$0.023/GB-mo`, Class A `$0.005/1k`, Class B `$0.0004/1k`; Cloud Run Tier 2 request-based `$0.00003360/vCPU-s`, `$0.00000350/GiB-s`, `$0.40/1M req` (instance-based always-on `$0.00002160/vCPU-s`, `$0.00000240/GiB-s`); Cloud Tasks `$0.40/1M ops`; Artifact Registry `$0.10/GiB-mo`; Secret Manager `$0.06/version-mo` + `$0.03/10k ops`; Cloud Logging `$0.50/GiB`.
- **Unverified / Assumed Items (Marked Clearly):**
  1. Single-zone `db-custom-2-4096` (Enterprise Edition) hourly `vCPU`/`GiB` rate in `asia-southeast1` is **UNVERIFIED exact SKU** -> estimated proportionally from Cloud SQL Enterprise `asia-southeast1` HA reference (`$0.1156/vCPU-hr`, `$0.0735/GiB-hr` halved for single-zone: `~$0.058/vCPU-hr + $0.037/GiB-hr` -> **~$192/mo** at 730 hrs/mo!). *(Correction from Phase 4.8A: HALVING the verified $0.1156 HA vCPU and $0.0735 HA GiB gives `2 * $0.0578 + 4 * $0.03675 = $0.2626/hr * 730 = ~$191.70/mo`! Thank goodness we checked actual HA hourly SKUs instead of guessing ~$105/mo!!)*
  2. External internet egress assumed at **$0.12/GB** (`asia-southeast1` Premium Tier range).
  3. Cloud Monitoring custom metric ingestion past platform-free metrics assumed at **~$0–$5/mo**.

### Scenario Breakdown (Monthly USD, 730 hrs/mo unless stopped)

| Service / Item | Scenario 1: Minimal Staging (`200` docs/mo) | Scenario 2: Moderate Testing (`2,500` docs/mo) | Scenario 3: Higher-Volume Pilot Sim (`15,000` docs/mo) |
|---|---|---|---|
| **Cloud SQL (`ENTERPRISE`, `POSTGRES_18`, PITR)** | `db-f1-micro` 24/7 (~$9.50) + 10 GiB SSD ($1.70) + 10 GiB extra backup/PITR WAL ($0.80): **$12.00** | `db-g1-small` 24/7 (~$26.50) + 20 GiB SSD ($3.40) + 25 GiB backups/WAL ($2.00): **$31.90** | `db-custom-2-4096` Zonal 24/7 (*half of verified HA SKU* ~$191.70) + 50 GiB SSD ($8.50) + 75 GiB backups/WAL ($6.00): **~$206.20** |
| **Cloud Run (`asia-southeast1` Tier 2)** | `min=0, max=2`, 1 vCPU/1 GiB, 200 docs + healthchecks (~12k req, 5s avg): **~$0.50 – $1.50** | `min=0, max=3`, ~150k req, ~90k vCPU-s: **~$3.50 – $5.00** | `min=1, max=5` warm (~$63.16/mo always-on base `730h*3600*(0.0000216+0.0000024)`) + burst: **~$70.00 – $85.00** |
| **GCS Private Storage (`asia-southeast1`)** | 1 GB + versions ($0.02) + 2k ops ($0.01): **$0.03 – $0.25** | 10 GB + versions ($0.23) + 50k ops ($0.15): **$0.40 – $1.00** | 60 GB + versions ($1.38) + 300k ops ($0.90): **$2.30 – $4.00** |
| **Artifact Registry (`asia-southeast1`)** | ~1.5 GiB container image layers: **$0.15** | ~3 GiB (multiple tagged builds): **$0.30** | ~5 GiB images: **$0.50** |
| **Networking & Internet Egress** | ~1 GB outbound ($0.12 assumed): **$0.12 – $0.50** | ~10 GB outbound ($1.20 assumed): **$1.20 – $2.00** | ~50 GB outbound ($6.00 assumed): **$6.00 – $10.00** |
| **Cloud Tasks (`asia-southeast1`)** | 600 ops @ $0.40/1M: **<$0.01** | 10k ops: **<$0.01** | 60k ops: **$0.03** |
| **Secret Manager** | 3 active secrets + ~2k ops: **$0.20** | 4 secrets + 20k ops: **$0.30** | 4 secrets + 150k ops: **$0.70** |
| **Cloud Logging & Monitoring** | ~1 GiB logs ($0.50 gross) + <$1 metrics: **$0.50 – $2.00** | ~5 GiB logs ($2.50 gross) + metrics ($1–$3): **$3.50 – $5.50** | ~25 GiB logs ($12.50 gross) + metrics ($2–$5): **$14.50 – $17.50** |
| **Gemini API (`gemini-3.1-flash-lite` ↔ `gemini-4-hydrogen`)** | Flash-Lite: **$0.40 – $0.77**<br>Hydrogen: **$4.67 – $6.02** | Flash-Lite: **$5.04 – $9.62**<br>Hydrogen: **$58.42 – $75.31** | Flash-Lite: **$30.23 – $57.71**<br>Hydrogen: **$350.51 – $451.85** |
| **TOTAL MONTHLY RANGE (Gross Pre-Free-Tier)** | **Flash-Lite:** ~$14 – $17/mo<br>**Hydrogen:** ~$18 – $23/mo | **Flash-Lite:** ~$46 – $56/mo<br>**Hydrogen:** ~$100 – $121/mo | **Flash-Lite:** **~$330 – $382/mo**<br>**Hydrogen:** **~$650 – $776/mo** |
