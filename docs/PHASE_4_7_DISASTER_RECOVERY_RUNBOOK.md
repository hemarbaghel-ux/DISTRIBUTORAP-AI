# PHASE 4.7 — Disaster Recovery & Cross-Resource Consistency Runbook

> **Verification Scope:** Automated logical round-trip backup/restore verification has been executed locally against PostgreSQL 18.7 (`distributorap_dev`) + `LocalDevStorageBackend` via `scripts/backup-restore-verify.ts`. Cloud SQL PITR and GCS object versioning have **not** yet been enabled or exercised in live GCP.

---

## 1. Recovery Objectives & Coverage

| Metric / Asset | Target / Scope | Verification Status |
| --- | --- | --- |
| **Target RPO** (PostgreSQL) | <= 5 minutes (once Cloud SQL WAL archiving / PITR is enabled) | Target documented; live Cloud SQL PITR unverified |
| **Target RTO** (Service Restore) | <= 30 minutes (PITR clone + Cloud Run revision env cutover + `/api/health/ready`) | Target documented |
| **Backup Retention** | 30 automated daily Cloud SQL backups + 7-day transaction logs + GCS versioning | Pending cloud provisioning |
| **Covered PostgreSQL Assets** | All 30 tables: core identity/AP tables, `extractions`, `invoices`, `invoice_lines`, `audit_logs`, `processing_jobs`, `export_batches`, and all 4 `shadow_*` tables (`shadow_partner_onboardings`, `shadow_pilot_documents`, `shadow_pilot_runs`, `shadow_pilot_audit_logs`) | Locally verified across 9 core + shadow tables (`backup-restore-verify.ts`) |
| **Covered Storage Assets** | Production (`orgs/<orgId>/documents/...`) & Shadow (`orgs/<orgId>/shadow-pilot/...`) immutable binaries + SHA-256 + `storage_generation` | Locally verified (`objectContinuityVerified: true`) |

---

## 2. Resolving PostgreSQL vs. GCS Point-in-Time Mismatch

Because PostgreSQL writes and GCS object writes are separate systems bridged by the 2-phase upload state machine (`uploading` -> `committed` / `upload_failed` -> `orphan_cleaned`), restoring PostgreSQL and GCS to different timestamps can produce two divergence states:

### Scenario A: Object Exists in GCS, Missing or Stale in PostgreSQL (`PostgreSQL restored earlier than GCS`)
1. Run `npx tsx scripts/backup-restore-verify.ts` or query `shadow_pilot_documents WHERE upload_state IN ('uploading', 'upload_failed')`.
2. Execute `POST /api/orgs/:orgId/shadow-pilot/reconcile-uploads` (admin role) to sweep orphaned stale uploads using `FOR UPDATE SKIP LOCKED` and transition rows to `orphan_cleaned`.
3. For committed objects created in the post-restore delta window, compare GCS object prefix listing (`orgs/<orgId>/shadow-pilot/`) against `shadow_pilot_documents.storage_object_key`. Never delete unmatched objects during active legal holds without governance sign-off; re-ingest or quarantine first.

### Scenario B: PostgreSQL Row Exists (`committed`), Missing Object in GCS (`PostgreSQL newer than GCS`)
1. `/api/orgs/:orgId/documents/:id/file` and `readOriginalBlob` fail closed with `404 OBJECT_NOT_FOUND` (no silent fallback).
2. Restore the noncurrent GCS object generation (`shadow_pilot_documents.storage_generation` / bucket object versioning) before marking the document healthy.
3. Keep `shadow_pilot_documents` metadata + `raw_ai_extraction_json` intact (`ON DELETE RESTRICT` prevents cascade wipes).

---

## 3. Incident Operational Runbooks (Workstream D4)

| Incident | Triage & Recovery Steps |
| --- | --- |
| **1. PostgreSQL Unavailable** | Check `/api/health/ready` (`503`), inspect `postgres_pool_idle_error` / `database_health_check_failed` logs and Cloud SQL instance status (`gcloud sql instances describe`), confirm Auth Proxy/Private IP socket and connection count vs `max_connections`. |
| **2. GCS Unavailable** | Inspect `gcs_upload_failed` / `STORAGE_UNAVAILABLE` logs; verify IAM `roles/storage.objectUser`, bucket UBLA/PAP settings, and network egress; verify `authorized_redacted_external` stays fail-closed (never fall back to local disk); retry idempotent uploads via `Idempotency-Key`. |
| **3. Gemini API Unavailable** | Inspect `ai_usage_logs` error codes and `/api/orgs/:orgId/metrics` `ai.extractionFailureCount`; circuit/timeout guards abort hung calls at 75s (`GEMINI_TOTAL_TIMEOUT_MS`), move exhausted async jobs to `dead_letter`, and leave source binaries safely persisted for manual `/retry` once Gemini recovers. |
| **4. Upload Stuck in `uploading`** | Confirm whether an upload worker crashed mid-flight; trigger `POST /api/orgs/:orgId/shadow-pilot/reconcile-uploads` (default 15m stale window) so `FOR UPDATE SKIP LOCKED` removes any orphaned blob and marks the row `orphan_cleaned`. |
| **5. Object Exists, DB Record Missing** | Indicates DB commit failed after `putImmutableObject` (if compensating delete failed). Check `DB_COMMIT_FAILED` in `shadow_pilot_audit_logs` or compare bucket keys against `shadow_pilot_documents.storage_object_key`; remove unreferenced stale uploads via reconciliation. |
| **6. DB Record Exists, Object Missing** | Indicates manual out-of-band GCS deletion or PITR skew. Check `SHADOW_DOCUMENT_DELETE_FAILED` / GCS audit logs; restore previous object version from GCS object versioning matching `storage_generation` and verify `computeSha256(bytes) === sha256_hash`. |
| **7. Duplicate Processing** | Check `processing_jobs.idempotency_key` (`processing_jobs_org_idemp_idx`) and `shadow_docs_org_idemp_idx`. Verify `worker_instance_id` and `lease_expires_at` on concurrent workers (`FOR UPDATE SKIP LOCKED`); inspect `DOCUMENT_PROCESSING_RECOVERED` audit events if a lease expired mid-flight. |
| **8. RLS Authorization Failure (`42501` / `403`)** | Inspect `REPEATED_PG_RLS_42501` / `ABNORMAL_CROSS_TENANT_DENIALS` alerts. Verify code executed inside `withOrgRlsContext(organizationId, tx)` and check whether an actor UID probed unauthorized `orgId` routes. |
| **9. Backup Restore** | Clone Cloud SQL PITR target (`gcloud sql instances clone`), run `npm run db:check`, `npx tsx scripts/verify-cloud-sql-readiness.ts`, reconcile `SUM(total_amount)` (`numeric(18,4)`), verify object SHA-256 continuity, and cut over Cloud Run env vars after staging smoke tests pass. |
| **10. Tenant Data Access Incident** | Immediately inspect `audit_logs` and `shadow_pilot_audit_logs` by `actor_uid` & `requestId`, revoke compromised Firebase user tokens (`REQUIRE_STRICT_FIREBASE_REVOCATION=true`), rotate `WORKER_SHARED_SECRET`, place `legal_hold = true` on affected shadow docs, and notify `INCIDENT_RESPONSE_CONTACT`. |
