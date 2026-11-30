# PHASE 4.8A — Staging Cost Preflight & Budget Guardrails

> **Important Disclaimer:** These figures are **pre-provisioning budget estimates**, not a billing approval or guaranteed invoice. Always verify SKUs directly in the GCP Pricing Calculator for your selected billing currency prior to enabling billing.  
> **Region Baseline:** `asia-southeast1` (Singapore, Cloud Run Tier 2).

---

## 1. Verified Reference Rates vs. Unverified Assumptions

| Component | Basis / Verification Source | Rate Reference (USD) |
|---|---|---|
| **Cloud SQL PG (`db-f1-micro` / `db-g1-small` / SSD / Backup)** | Published Cloud SQL Enterprise `asia-southeast1` reference rates (`search_web` 2026-11-29) | `db-f1-micro` ~$8–$10/mo; `db-g1-small` ~$25–$28/mo; SSD ~$0.17/GiB-mo; Backups ~$0.08/GiB-mo |
| **Cloud SQL (`db-custom-2-4096`)** | *Estimated assumption (not directly retrieved from SKU table in `search_web`)* | **Assumed estimate:** ~$95–$115/mo compute + storage |
| **Cloud Run (`asia-southeast1`, Tier 2)** | Published Cloud Run Tier 2 list rates (`search_web` 2026-11-29) | Free tier: 180k vCPU-s, 360k GiB-s, 2M req/mo; overage ~$0.00003360/vCPU-s, $0.00000350/GiB-s, $0.40/1M req |
| **Cloud Storage Standard (`asia-southeast1`)** | Published GCS Singapore rates (`search_web` 2026-11-29) | $0.023/GB-mo; Class A $0.005/1k; Class B $0.0004/1k |
| **Secret Manager** | Published list rates (`search_web` 2026-11-29) | First 6 active versions free, then ~$0.06/version-mo; 10k ops/mo free |
| **Cloud Logging & Monitoring** | Published list rates (`search_web` 2026-11-29) | Logging: 50 GiB/mo free then $0.50/GiB; Monitoring: 150 MiB custom/byte metrics free |
| **Cloud Tasks** | Published list rates (`search_web` 2026-11-29) | First 1M operations/mo free, then $0.40/1M ops |
| **Networking & Egress** | *Estimated assumption for small APAC API responses/signed-URL downloads* | $0 intra-region (`asia-southeast1`); ~$0.12/GB external egress assumption |
| **Gemini 3.1 Flash-Lite** | Published list rates (`search_web` 2026-11-29) | **$0.25** / 1M input tokens, **$1.50** / 1M output tokens *(note: repo [aiCostModel.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/aiCostModel.ts) defaults to lower legacy estimate $0.075/$0.30 unless env-overridden)* |
| **Gemini 4 Hydrogen** | *Assumed benchmark schedule from repo [aiCostModel.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/aiCostModel.ts#L17-L23) (unverified public rate)* | **Assumed:** $0.30 / 1M input, $2.50 / 1M output+thinking tokens |

---

## 2. Three Staging Monthly Cost Scenarios

*Assumption for token math:* ~4,000 input tokens + ~1,500 output/thinking tokens per multi-page synthetic PDF extraction (`~$0.0033`–`$0.0050` per doc; ~1–2 MB per PDF).

### Scenario 1: Minimal Development Staging (`db-f1-micro` or paused `db-g1-small`, `min-instances=0`, ~200 docs/mo)

| Service | Configuration assumption | Monthly estimate | Cost risk |
|---|---|---:|---|
| **Cloud SQL PostgreSQL 18** | `db-f1-micro` always-on (~$9) + 10 GiB SSD ($1.70) + 10 GiB backup ($0.80) *(or `db-g1-small` stopped 75% of month: ~$7 + $2.50)* | **$11.50** *(Fixed if 24/7)* | Low (shared-core slow under load; forgot-to-stop `db-g1-small` = ~$30/mo) |
| **Cloud Storage (`asia-southeast1`)** | < 1 GB synthetic docs + noncurrent versions; < 5k ops | **$0.10** *(Usage)* | Low |
| **Cloud Run** | `min=0, max=2`, 1 vCPU / 1 GiB; well within monthly Always Free tier | **$0.00 – $1.00** *(Usage)* | **Spike risk** if `min-instances=1` set accidentally (+~$45–$55/mo) |
| **Networking & Egress** | Intra-region DB/GCS $0 + < 2 GB internet SPA/PDF transfer | **$0.25** *(Usage)* | Low |
| **Secret Manager** | 3 active secret versions (inside 6-version Always Free tier) | **$0.00** *(Free tier)* | Low |
| **Cloud Logging** | ~0.5 GiB JSON logs/mo (inside 50 GiB/mo free allotment) | **$0.00** *(Free tier)* | Risk if debug SQL body logging turned on unexpectedly |
| **Cloud Monitoring** | Standard GCP metrics ($0) + < 50 MiB telemetry (< 150 MiB free) | **$0.00** *(Free tier)* | Low |
| **Cloud Tasks** | ~1,000 task dispatches/mo (inside 1M/mo free tier) | **$0.00** *(Free tier)* | Retry storm capped cleanly via `max_attempts=5` |
| **Gemini API** | ~200 synthetic docs (`~1.1M` total tokens @ fallback/primary assumed rates) | **$1.00 – $2.00** *(Usage)* | Retry/benchmark loop runaway if unthrottled |
| **Total Scenario 1** | | **~$13 – $15 / month** | Dominant cost is fixed Cloud SQL runtime |

### Scenario 2: Moderate Testing Workload (`db-g1-small` 24/7, `min=0, max=3`, ~2,500 docs/mo)

| Service | Configuration assumption | Monthly estimate | Cost risk |
|---|---|---:|---|
| **Cloud SQL PostgreSQL 18** | `db-g1-small` 24/7 (~$26) + 20 GiB SSD ($3.40) + 25 GiB backups/PITR WAL ($2.00) | **$31.40** *(Fixed + growth)* | Backup/WAL retention (`30` daily + `7d` logs) grows steadily |
| **Cloud Storage (`asia-southeast1`)** | ~10 GB docs/versions ($0.23) + ~50k Class A/B ops ($0.25) | **$0.50** *(Usage)* | Low unless orphaned/versioned large tests accumulate |
| **Cloud Run** | ~2,500 docs + QA traffic (`~75k` vCPU-s, ~150k GiB-s, ~200k reqs — largely covered by free tier) | **$1.00 – $4.00** *(Usage)* | Adding `min-instances=1` adds ~$45–$60/mo fixed |
| **Networking & Egress** | ~10 GB internet egress (SPA bundle + signed URL downloads) | **$1.20** *(Usage)* | Public downloads via signed URLs add ~$0.12/GB |
| **Secret Manager** | 3–4 secrets + rotation versions (< 10k accesses) | **$0.00 – $0.25** *(Free/tiny)* | Low |
| **Cloud Logging** | ~3–5 GiB logs/mo (< 50 GiB free tier; 30d default retention) | **$0.00** *(Free tier)* | High if request bodies or PII accidentally logged (forbidden) |
| **Cloud Monitoring** | Standard platform metrics + log-based alert counters | **$0.00** *(Free tier)* | Low |
| **Cloud Tasks** | ~10k dispatches (well under 1M free tier) | **$0.00** *(Free tier)* | Low |
| **Gemini API** | ~2,500 synthetic docs (`10M` input, `3.75M` output tokens @ assumed primary schedule) | **$12.00 – $15.00** *(Usage)* | Fallback retries & large multi-page PDFs multiply token burn |
| **Total Scenario 2** | | **~$46 – $53 / month** | Split roughly 65% DB / 25% AI / 10% Cloud Run & Storage |

### Scenario 3: Higher-Volume Pilot Simulation (`db-custom-2-4096`, `min=1, max=5`, ~15,000 docs/mo)

| Service | Configuration assumption | Monthly estimate | Cost risk |
|---|---|---:|---|
| **Cloud SQL PostgreSQL 18** | `db-custom-2-4096` Zonal (~$105 assumed) + 50 GiB SSD ($8.50) + 75 GiB backups/PITR ($6.00) | **~$119.50** *(Assumed compute)* | **2x compute+storage** if `REGIONAL` HA enabled (+~$110/mo); leftover PITR clones add 100% instance cost! |
| **Cloud Storage (`asia-southeast1`)** | ~60 GB docs/versions ($1.38) + ~300k ops ($1.50) | **$2.90** *(Usage)* | Versioning retains overwritten/deleted objects indefinitely unless lifecycle policy expires old noncurrent blobs after 90–180d |
| **Cloud Run** | 1 warm instance `min=1` (~2.6M sec * $0.0000216 vCPU + $0.0000024 GiB-s -> ~$56) + request bursts | **$60.00 – $75.00** *(Fixed + usage)* | Leaving `min=1` running 24/7 doubles staging bill over idle nights/weekends |
| **Networking & Egress** | ~50 GB PDF/SPA egress | **$6.00** *(Usage)* | Repeated external test script downloads |
| **Secret Manager** | 4 secrets + automated versions | **$0.30** | Low |
| **Cloud Logging** | ~25 GiB (within 50 GiB free) or +10 GiB overage ($5) | **$0.00 – $5.00** | Watch `pgaudit` verbosity under load |
| **Cloud Monitoring** | Custom metrics / dashboards | **$0.00 – $2.00** | Low |
| **Cloud Tasks** | ~60k dispatches (still within 1M free tier) | **$0.00** | Low |
| **Gemini API** | ~15,000 docs (`60M` input, `22.5M` output tokens @ $0.30/$2.50 assumed) | **$74.00 – $90.00** *(Usage)* | Largest variable spend! Full fallback to `gemini-3.1-flash-lite` reduces output cost by ~40% |
| **Total Scenario 3** | | **~$263 – $301 / month** | Idle Cloud Run + Cloud SQL clones + Gemini retries drive surprises |

---

## 3. Budget Guardrails — Enforcement vs. Notification (Workstream G1)

> **Critical Governance Rule:** A GCP **Billing Budget Alert does NOT stop spend or block API calls** — it **only notifies** billing admins after spend accrues (with typical billing reporting delay). Hard protection requires application and resource limits.

| Guardrail Control | Type | Where Enforced | Prevents Overrun? | Staging Setting Recommendation |
|---|---|---|---|---|
| **Billing Budget Alerts** (`50%`, `80%`, `100%` of $50/mo) | Notification only | Cloud Billing console (requires owner authorization) | **NO** (advisory email/PubSub only) | Set $50/mo staging budget (`distributorap-staging-monthly-budget`) |
| **`ORG_DAILY_INGEST_LIMIT` & `ORG_DAILY_TOKEN_BUDGET`** | **Hard Cap (DB-enforced)** | PostgreSQL + `checkOrganizationQuota` ([repository.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/repository.ts#L339)) | **YES** (blocks new ingestion at 429 before calling Gemini) | Set `200` docs/24h & `500,000` tokens/24h per org |
| **Cloud Run `max_instance_count`** | **Hard Cap (Platform)** | `cloud-run-service.template.yaml` (`maxScale: "3"`) | **YES** (prevents unbounded scale-out & DB connection flood) | `minScale: "0"`, `maxScale: "3"` |
| **`SQL_POOL_MAX` & timeouts** | **Hard Cap (Connection)** | `src/db/index.ts` (`SQL_POOL_MAX=10`, `statement_timeout=30000`) | **YES** (caps DB pressure per container) | `10` connections/instance |
| **Document Upload Limit** | **Hard Cap (Payload)** | Multer (`MAX_DOCUMENT_SIZE_BYTES = 15 MB`) | **YES** (limits GCS/network/Gemini input bloat) | `15 MB`, `files: 1` |
| **Cloud Tasks Rate & Retry Cap** | **Hard Cap (Dispatch)** | `infra/staging/main.tf` (`max_attempts = 5`, `max_concurrent_dispatches = 5`) | **YES** (halts infinite retry storms) | `max_attempts = 5` |
| **Cloud Logging Retention & Exclusions** | **Storage Cap** | Cloud Logging bucket retention (`30 days`) | Limits log retention growth | Keep 30-day default; never log full document text |
| **Staging Off-Hours Shutdown Policy** | **Operational Schedule** | Stop Cloud SQL (`--activation-policy=NEVER`) & delete any temporary restore clones immediately after drills | **YES** (eliminates idle Cloud SQL compute ~$20–$100/mo) | Mandatory deletion of `restore-verify` clones post-test! |
