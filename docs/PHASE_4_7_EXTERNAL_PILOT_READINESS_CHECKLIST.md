# PHASE 4.7 — External Pilot Readiness Checklist & Server Gates

**Status:** Internal sandbox development workflows operational; **external customer intake strictly blocked fail-closed by server gates (`HTTP 403 EXTERNAL_PILOT_READINESS_BLOCKED`)** until cloud storage, Cloud SQL, backup verification, monitoring, and DPA gates are satisfied.

---

## 1. Server-Enforced Readiness Gate Matrix (Workstream E)

Implemented in [pilotActivation.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/lib/pilotActivation.ts#L202-L347), exposed via `GET /api/orgs/:orgId/shadow-pilot/readiness`, and enforced on every `POST /api/orgs/:orgId/shadow-pilot/ingest` with `sourceOrigin = 'authorized_redacted_external'` in [shadowPilotStore.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/shadowPilotStore.ts):

| # | Gate Identifier | Requirement | Verification Source | Current Local Status |
| --- | --- | --- | --- | --- |
| 1 | `organization_authorization` | Org RBAC & membership verified | `assertOrgMembership` + PostgreSQL org lookup | Verified for test orgs |
| 2 | `partner_onboarding_approved` | 10-point checklist + discovery complete, status `ready_for_shadow_pilot` / `active_shadow_pilot` | `shadow_partner_onboardings` | Enforced fail-closed |
| 3 | `dpa_executed` | DPA reference & `dpaExecutedAt` timestamp recorded | Partner onboarding record | Enforced fail-closed |
| 4 | `redaction_policy_configured` | `redactionRequirementsAttested = true` | Onboarding checklist + intake | Enforced fail-closed |
| 5 | `retention_policy_configured` | `retentionDays >= 1` & attested | Onboarding + `retention_until` | Enforced fail-closed |
| 6 | `production_gcs_storage` | `storageProvider === 'gcs'` and `healthCheck().ok` | `GcsStorageBackend` (`GCS_BUCKET_NAME`) | **BLOCKED in local dev** (`local_dev`) |
| 7 | `approved_cloud_sql_backend` | `APPROVED_CLOUD_SQL_BACKEND === 'true'` and DB healthy | Server environment + `checkDatabaseHealth()` | **BLOCKED locally** (`false`) |
| 8 | `backup_and_restore_verified` | Non-empty `SHADOW_BACKUP_VERIFIED_AT` | Server config / onboarding metadata | **BLOCKED locally** (unset) |
| 9 | `security_controls_verified` | `FORCE ROW LEVEL SECURITY` active + permissions verified | Live PostgreSQL `pg_class` + checklist | Enforced fail-closed |
| 10 | `monitoring_configured` | `SHADOW_MONITORING_CONFIGURED === 'true'` | Server config / onboarding metadata | **BLOCKED locally** (`false`) |
| 11 | `incident_response_contact_recorded` | Non-empty `INCIDENT_RESPONSE_CONTACT` | Server config / onboarding metadata | **BLOCKED locally** (unset) |
| 12 | `human_review_workflow_enabled` | Mandatory human ground-truth & review workflow active | Server enforcement | Active |
| 13 | `autonomous_posting_disabled` | Autonomous financial posting permanently `false` | DB `CHECK` constraints + readiness check | Active (`FALSE`) |

---

## 2. Customer Baseline & Human Approval Discipline

- **Zero Fabricated Metrics (Workstream E1):** `computeCustomerPilotRoiReport` returns `roiStatus: 'pending_customer_baseline_or_documents'` and `estimatedMonthlyNetSavingsUsd: null` whenever zero authorized customer documents or missing customer-supplied labor/time baselines exist.
- **No Autonomous Posting (Workstream E2):** All shadow pilot extractions remain separated (`raw_ai_extraction_json` vs `corrected_extraction_json` vs `human_ground_truth_json`), and `export_batches` / QBO posting are never triggered by shadow workflows.
