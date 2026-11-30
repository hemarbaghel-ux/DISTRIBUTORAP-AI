# PHASE 4.7.1 — Migration 0005 & Database Security Audit

> **Scope:** Local PostgreSQL 18.7 (`distributorap_dev`) audit of migration [0005_phase_4_7_production_readiness.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0005_phase_4_7_production_readiness.sql) and remediation migration [0006_phase_4_7_1_hardening.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0006_phase_4_7_1_hardening.sql). No GCP/Cloud SQL modifications were made.

---

## Findings

### Finding SEC-01 — Retention Trigger Used Session-Dependent `NOW()` Against Naive `TIMESTAMP`
- **Severity:** **High**
- **Evidence:** In `0005_phase_4_7_production_readiness.sql` (`enforce_shadow_document_retention`), line 36 checked `IF OLD.retention_until > NOW()`, while `shadow_pilot_documents.retention_until` was `timestamp without time zone` storing UTC wall clock and PostgreSQL `SHOW TimeZone` reported `Asia/Calcutta` (`+05:30`).
- **Root Cause:** Implicit cast of `TIMESTAMP WITHOUT TIME ZONE` to `TIMESTAMPTZ` using session `TimeZone` shifted `retention_until` 5.5 hours earlier relative to `NOW()`.
- **Business Impact:** Documents with retention windows inside a 5.5-hour expiry margin could pass the DB retention trigger prematurely when connected from a non-UTC session.
- **Recommended Remediation:** Convert `retention_until` and operational timestamps to `TIMESTAMPTZ` (`AT TIME ZONE 'UTC'`) and set `-c timezone=UTC` on runtime pool connections.
- **Implemented:** **Yes** — implemented in [0006_phase_4_7_1_hardening.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0006_phase_4_7_1_hardening.sql) and [index.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts).
- **Verification Result:** Verified in `phase471TimezoneAndTelemetryAudit.test.ts` — deleting a document retained until `NOW() + 2m` from a `postgres` session set to `TimeZone = 'Asia/Calcutta'` raised `RETENTION_LOCK_ACTIVE`.

### Finding SEC-02 — Migration 0005 `REVOKE DELETE` & Privilege Escalation Boundaries
- **Severity:** **Low / Passed Control Audit**
- **Evidence:** `pg_proc` catalog audit on `distributorap_dev`: `enforce_shadow_audit_immutability`, `enforce_shadow_document_retention`, and `enforce_shadow_raw_extraction_immutability` all have `prosecdef = false` (`SECURITY INVOKER`), owned by `postgres`. `information_schema.role_table_grants` confirms `ai_studio_app_user` holds `SELECT, INSERT, UPDATE` only on `shadow_pilot_documents` and `shadow_partner_onboardings`, and `SELECT, INSERT` only on `shadow_pilot_audit_logs` and `operational_telemetry_events`.
- **Root Cause:** Intentional RBAC separation between runtime DML (`UPDATE` soft-delete) and admin-only physical purge (`postgres`).
- **Business Impact:** Runtime application credentials cannot perform physical deletion on shadow documents, partner onboardings, or audit logs even if custom session GUCs (`app.shadow_retention_override`) are set via arbitrary SQL.
- **Recommended Remediation:** Preserve RBAC revocation and keep physical deletion limited to `postgres` under governed purge runs.
- **Implemented:** **Yes** — verified active in `0005` and preserved across `0006`.
- **Verification Result:** Verified in `phase47ReadinessAndObservability.test.ts` (even after `SET LOCAL app.shadow_retention_override = 'expired_purge'`, runtime role receives PostgreSQL `permission denied for table shadow_pilot_documents`).

### Finding SEC-03 — `0005` Re-run Idempotency & Non-Destructive Behavior
- **Severity:** **Info / Passed Control Audit**
- **Evidence:** `0005` uses `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, and idempotent `REVOKE DELETE`. Existing row counts remain preserved.
- **Root Cause:** Additive DDL design.
- **Business Impact:** Safe re-execution during staged rollout without partial-state breakage.
- **Recommended Remediation:** Keep all migrations additive and run exclusively via `scripts/apply-migration.ts` under `SQL_ADMIN_USER`.
- **Implemented:** **Yes** (applied cleanly under `postgres` admin role).
- **Verification Result:** Verified via `apply-migration.ts`, `db:check`, and `verify-cloud-sql-readiness.ts`.
