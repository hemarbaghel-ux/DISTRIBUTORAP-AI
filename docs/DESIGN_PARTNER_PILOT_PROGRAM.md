# DistributorAP AI — Controlled Design Partner Pilot Playbook (Phase 4.5)

**Status**: Infrastructure & Governance Ready — **0 External Design Partners Active** (Autonomous Posting Permanently Disabled During Pilot)

---

## 1. Ideal Initial Design Partner Profile (Target: 3 Wholesale Distributors)

Target **3 small-to-mid-sized wholesale distributors** fitting these operational characteristics:
- **Verticals**: HVAC, electrical, plumbing, industrial supplies, or multi-line MRO distribution.
- **Volume & Workflows**: 250–3,000 recurring supplier invoices/month, 25–300 active recurring suppliers, formal Purchase Order (`PO`) generation, and warehouse Goods Receipt / Packing Slip receiving logs.
- **Current Bottleneck**: Manual AP data entry, manual spreadsheet/ERP three-way matching, UOM mismatches (`CS` vs `EA`, `BX` vs `PC`, `BND` vs `EA`), and vendor SKU alias friction.
- **Explicit Scope Discipline**: Do not assume every distributor shares identical bottlenecks; capture each partner's individual baseline independently via discovery before evaluation starts.

---

## 2. Customer Discovery Framework

Before onboarding, capture every field in `CustomerDiscoveryBaseline` (`src/lib/pilotActivation.ts`):
1. **Monthly invoice volume** & peak seasonal variance.
2. **Active supplier count** & concentration (top 10 suppliers as % of volume).
3. **ERP / Accounting platform** (`QuickBooks Online`, `NetSuite`, `Prophet 21`, `Eclipse`, `Infor SX.e`, etc.).
4. **Current AP processing cost per invoice** (customer-supplied labor + overhead figure).
5. **Average manual processing time per invoice** (minutes) & exception handling duration.
6. **Exception frequency** (% price variance, % quantity/backorder shortage, % unlinked PO, % duplicate).
7. **SKU & UOM conversion challenges** (pack sizes, fractional weights, supplier part-number aliases).
8. **Existing approval controls** (thresholds, dual-signoff limits, controller escalation rules).

*Baseline Rule*: Never extrapolate or invent customer savings if customer-supplied baseline cost/time fields are `null`.

---

## 3. Design Partner 10-Point Onboarding Checklist

A partner organization cannot transition to external Shadow Document Intake (`assertPartnerReadyForShadowIntake`) until **all 10 controls** are verified and recorded:

| # | Gate Item | Verification Owner | Enforcement |
| --- | --- | --- | --- |
| 1 | Dedicated isolated Organization provisioned (PostgreSQL RLS + separate GCS prefix) | Platform Admin | `withOrgRlsContext` + org slug isolation |
| 2 | Authorized customer administrators assigned (named legal adults) | Customer Rep + Success | `customerAdminEmails` required |
| 3 | Employee RBAC roles mapped (`admin`, `controller`, `ap_reviewer`, `ap_clerk`, `viewer`) | Customer Admin | `src/lib/rbac.ts` |
| 4 | Current AP workflow documented (PO creation -> receiving -> invoice approval) | Implementation Architect | Discovery baseline record |
| 5 | Supplier document formats inventoried (PDF, scans, EDI-PDF, email attachments) | Customer AP Lead | Format catalog |
| 6 | Data access permissions & cross-tenant isolation verified | Security Lead | HTTP 403 / RLS verification |
| 7 | **Data-Processing Agreement (DPA) executed by authorized representative** | Legal / Authorized Rep | Mandatory `dpaReference` on intake |
| 8 | **Redaction requirements attested** (bank account/routing PII & non-AP PII masked) | Customer AP Lead | `redactionAttested: true` required |
| 9 | Retention window configured (`retentionDays`, default 90) | Customer Admin | Immutable lock until `retentionUntil` |
| 10 | Evaluation scope & pilot acceptance targets signed off | Both Parties | `PilotAcceptanceCriteria` stored |

---

## 4. Secure Redacted Document Intake Rules

1. **Authorization & Redaction Gate** (`assertShadowIntakeAuthorized`): Intake rejects missing `authorizationAttested`, missing `redactionAttested`, missing `responsibleReviewer`, missing `supplierAlias`, or missing `dpaReference` (`HTTP 400`).
2. **Integrity Verification**: Computes SHA-256 on intake and rejects mismatched `expectedSha256Hash` uploads (`SHADOW_INTAKE_HASH_MISMATCH`).
3. **Cloud-Only Customer Binary Guard** (`SHADOW_INTAKE_INSECURE_STORAGE`): Real external customer documents (`sourceOrigin: authorized_redacted_external`) **cannot** be stored in an unsecured local-only workspace (`local_dev`). Production customer pilots require private Google Cloud Storage (`GcsStorageBackend` with uniform bucket-level access & public access prevention).
4. **Non-Posting Guarantee**: Shadow evaluation never inserts into production `export_batches` or calls QBO/ERP posting endpoints (`autonomousPostingEnabled: false`).

---

## 5. Pilot Acceptance Criteria Framework

Pre-agreed targets must distinguish every stage cleanly:
- **Successful Extraction**: Field/line accuracy vs. independently human-verified ground truth (`>= 95.0%` normalized default).
- **Correct Reconciliation**: Exact-decimal internal arithmetic verification rate (`>= 98.0%`).
- **Correct Match Classification**: Precision & recall across all 10 `MatchOutcome` classes (`>= 95.0%`).
- **Human-Reviewed Verification**: **`100.0%`** verified by authorized AP reviewers during Phase 4.5.
- **Automation Eligibility**: Percentage of packets passing clean extraction + validation + 3-way match with zero manual corrections (`>= 50.0%` informational target).
- **Actual Autonomous Processing**: **`0.0%`** (permanently disabled throughout Phase 4.5).
- **False Automatic Approvals**: **`0`** mandatory hard gate.
