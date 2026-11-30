# DistributorAP AI — Phase 4.6 Cloud Deployment Readiness & Architecture

> **Verification Scope Notice:** Phase 4.6 persistence, RLS policies, DB immutability triggers, 2-phase upload recovery, and backup/restore continuity have been verified against **local PostgreSQL 18.7** (`distributorap_dev`) and `LocalDevStorageBackend` / injected mock `GcsStorageBackend` interfaces. No billable GCP Cloud SQL or GCS resources were provisioned or modified during Phase 4.6. Live Cloud Run + Cloud SQL + GCS verification remains a prerequisite before declaring production readiness.

---

## 1. Zero-Local-State Multi-Instance Architecture

DistributorAP AI eliminates local filesystem dependencies (`documents.json`, `onboarding.json`, `audit.json`, `runs/*.json`) for Shadow Pilot state so horizontally scaled Cloud Run instances share consistent, tenant-isolated state:

| Component | Local Development Verified | Production GCP Target |
| --- | --- | --- |
| Relational Metadata & Audit | Local PostgreSQL 18.7 (`distributorap_dev`) | Cloud SQL PostgreSQL 18.7 (Private IP / Auth Proxy) |
| Shadow & Production Blobs | `LocalDevStorageBackend` (sandbox/tests only) | `GcsStorageBackend` (Private GCS Bucket) |
| AI Extraction & Matching | Gemini API + Deterministic Three-Way Engine | Gemini API + Vertex/API Secret Manager |
| Identity & Access Control | Firebase Auth + RBAC + `FORCE ROW LEVEL SECURITY` | Firebase Auth + Strict Revocation + `FORCE RLS` |

---

## 2. Database Security & Schema Guarantees (30 Tables / 27 Tenant Tables)

- **Existing 26 Tables Preserved:** All original 3 global tables and 23 tenant tables remain intact; `0003_rls_policies.sql` is untouched.
- **4 New Shadow Pilot Tenant Tables (`0004_shadow_pilot_rls.sql`):**
  1. `shadow_partner_onboardings` (versioned single-active partial unique index `shadow_onboardings_active_org_idx`)
  2. `shadow_pilot_documents` (`idempotency_key` deduplication, 2-phase `upload_state`, `storage_generation`, `ON DELETE RESTRICT`)
  3. `shadow_pilot_runs` (unique `(organization_id, run_id)`, `CHECK (autonomous_posting_enabled = FALSE)`)
  4. `shadow_pilot_audit_logs` (append-only DML grants: `SELECT, INSERT` only for `ai_studio_app_user`)
- **Row-Level Security:** Every tenant table has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` enforcing:
  `organization_id = NULLIF(current_setting('app.current_org_id', true), '')::integer` inside `withOrgRlsContext(organizationId, tx)`.
- **PostgreSQL Triggers:**
  - `trg_shadow_doc_immutable_raw_extraction` prevents `UPDATE` changes to non-null `raw_ai_extraction_json`.
  - `trg_shadow_doc_retention_delete` blocks hard `DELETE` while `retention_until > NOW()` (unless authorized `postgres` governance purge).
  - `trg_shadow_audit_immutable` rejects `UPDATE` and unauthorized `DELETE` on `shadow_pilot_audit_logs`.

---

## 3. Private Google Cloud Storage Bucket Specification

Before accepting `authorized_redacted_external` customer documents in production:

- **Uniform Bucket-Level Access (UBLA):** Enabled (`--uniform-bucket-level-access`).
- **Public Access Prevention:** Enforced (`--public-access-prevention`).
- **Object Key Prefixing:** `orgs/<organizationId>/shadow-pilot/<shadowDocUid>_<sha256Prefix12>.<ext>` validated by `assertStorageKeyBelongsToOrg`.
- **Immutability & Retention:** Uploads require precondition `ifGenerationMatch: 0` (preventing silent overwrites), store SHA-256 metadata + custom `retentionUntil`, and record returned GCS `generation` in `shadow_pilot_documents.storage_generation`.
- **Two-Phase Upload State Machine & Recovery:**
  1. Insert metadata row in `uploading` state (with optional HTTP `Idempotency-Key` deduplication).
  2. Stream immutable object to `StorageBackend.putImmutableObject`.
  3. On upload failure -> transition row to `upload_failed` + log `SHADOW_DOCUMENT_UPLOAD_FAILED`.
  4. On DB commit failure -> compensating `deleteObject` + mark `upload_failed`.
  5. Periodic / admin sweep (`POST /api/orgs/:orgId/shadow-pilot/reconcile-uploads`) deletes orphaned objects from stale `'uploading'` / `'upload_failed'` rows and marks them `orphan_cleaned`.

---

## 4. IAM Least Privilege & Secret Manager Keys

- **Cloud Run Service Account (Runtime):**
  - `roles/cloudsql.client` (Auth Proxy / Private IP connectivity)
  - `roles/secretmanager.secretAccessor` scoped strictly to application runtime secrets
  - Custom/scoped GCS object role (`storage.objects.create`, `storage.objects.get`, `storage.objects.delete` on the designated private bucket — **never** `roles/storage.admin` or public IAM bindings)
- **PostgreSQL Roles:**
  - `ai_studio_app_user`: `NOSUPERUSER`, `NOBYPASSRLS`, owns `0` tables, DML only (`SELECT, INSERT, UPDATE, DELETE` on docs/runs/onboarding; `SELECT, INSERT` only on `shadow_pilot_audit_logs`).
  - `postgres` (migration admin): Isolated for Drizzle/SQL migrations (`0004_shadow_pilot_rls.sql`) and governed disaster-recovery purges (`app.shadow_governance_purge = 'authorized'`).
- **Secret Manager Environment Keys:**
  - `SQL_HOST`, `SQL_PORT`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD`
  - `GEMINI_API_KEY`, `GCS_BUCKET_NAME`, `FIREBASE_PROJECT_ID`

---

## 5. Cloud SQL Backup, PITR & Disaster Recovery

- **Automated Backups:** Daily automated Cloud SQL backups with Point-in-Time Recovery (PITR) binary/WAL logs enabled (minimum 7–30 day retention per DPA).
- **Backup Continuity Verification (`scripts/backup-restore-verify.ts`):** Verifies SHA-256 snapshot integrity, atomic restore under `withOrgRlsContext`, foreign-key and retention consistency across core production tables and all 4 Shadow Pilot tables, plus storage object continuity.

---

## 6. Cloud Monitoring Alerting Policies (Recommended)

- **RLS / Auth Failures:** Alert on spikes in HTTP `401`/`403` or PostgreSQL `42501` policy violations.
- **Upload Reconciliation Backlog:** Alert when `shadow_pilot_documents` rows remain in `upload_state IN ('uploading', 'upload_failed')` for > 15 minutes.
- **Database Connection Saturation:** Alert on `pg.Pool` wait count or Cloud SQL active connections > 80% max_connections.
- **AI & Integrity Errors:** Alert on `INTEGRITY_MISMATCH`, `RETENTION_LOCK_ACTIVE` bursts, or elevated Gemini API `5xx` error rates.
