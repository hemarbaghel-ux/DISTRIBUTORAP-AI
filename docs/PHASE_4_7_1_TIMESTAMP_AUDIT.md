# PHASE 4.7.1 — Timestamp & Timezone Consistency Audit

> **Scope:** Audited all `57` PostgreSQL timestamp columns (`distributorap_dev`) and every application lease, retry, heartbeat, upload reconciliation, retention, legal-hold, signed URL, and audit timestamp path.

---

## 1. Inventory of Pre-Audit Representations

1. **PostgreSQL Session TimeZone:** Local Windows PostgreSQL 18.7 reported `TimeZone = 'Asia/Calcutta'` (`+05:30`).
2. **Schema Column Types:** All `57` pre-audit columns were `timestamp without time zone`.
3. **Mixed Producers:**
   - **Drizzle / JS `Date`:** Serializes `.toISOString()` (UTC wall clock) into `timestamp without time zone` (`retention_until`, `lease_expires_at`, `heartbeat_at`, `next_retry_at`, `soft_deleted_at`, `dpa_executed_at`, `completed_at`).
   - **PostgreSQL `DEFAULT NOW()` / SQL `NOW()`:** Evaluated in PG server `TimeZone` (`Asia/Calcutta` locally -> `+05:30`), causing a 5.5-hour mismatch when mixed with JS UTC values.

---

## 2. Findings

### Finding TZ-01 — Naive `TIMESTAMP` vs `NOW()` Skew in Leases, Retries & Retention Triggers
- **Severity:** **Critical**
- **Evidence:** On `distributorap_dev` (`TimeZone = Asia/Calcutta`), `SELECT NOW()::timestamp, (NOW() AT TIME ZONE 'UTC')` differed by `+05:30`. `enforce_shadow_document_retention` compared `OLD.retention_until > NOW()`, shifting UTC-written `retention_until` 5.5 hours earlier. Any SQL `lease_expires_at < NOW()`, `updated_at < staleBefore`, or `next_retry_at <= NOW()` across connections using PostgreSQL session time vs JS UTC faced incorrect expiration/retry timing on non-UTC hosts.
- **Root Cause:** Storing `timestamp without time zone` while mixing PostgreSQL `NOW()` defaults and JS `Date` UTC ISO parameters across non-UTC database sessions.
- **Business Impact:** Risk of premature document deletion near retention boundary, immediate false job lease expiration (`JOB_ALREADY_RUNNING` bypass), delayed retries, or missed stale upload detection when Node/PostgreSQL host timezones differ.
- **Recommended Remediation:**
  1. Force `-c timezone=UTC` on every `pg.Pool` connection in [index.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts#L24).
  2. Convert operational expiration/scheduling columns (`documents.retention_until`, `processing_jobs` timestamps, and all `shadow_*` timestamps) to `TIMESTAMPTZ` using explicit `USING col AT TIME ZONE 'UTC'` conversion in [0006_phase_4_7_1_hardening.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0006_phase_4_7_1_hardening.sql) (matching `schema.ts` `{ withTimezone: true }`).
- **Implemented:** **Yes** (applied cleanly on `distributorap_dev`; historical row count at migration was `0` customer rows, with explicit `AT TIME ZONE 'UTC'` documented for staging/Cloud SQL).
- **Verification Result:** Tested under both `TZ=UTC` and `TZ=Asia/Calcutta` (`phase471TimezoneAndTelemetryAudit.test.ts`), confirming pool `TimeZone = UTC`, `2m`-retained document trigger rejection from an `Asia/Calcutta` session, and concurrent worker lease non-preemption.

### Finding TZ-02 — Signed URL Epoch Expiration & Stale Upload JS Clocks
- **Severity:** **Low / Safe**
- **Evidence:** `GcsStorageBackend.getSignedReadUrl` ([storageService.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/storageService.ts#L324)) uses Unix epoch ms (`Date.now() + clampedTtl * 1000`), independent of timezone offsets. `claimIncompleteShadowUploadsForReconcileDb` compares `shadow_pilot_documents.updated_at` (`TIMESTAMPTZ`) against parameterized UTC JS `Date` `staleBefore`.
- **Root Cause:** Epoch arithmetic + `TIMESTAMPTZ` avoids wall-clock ambiguity.
- **Business Impact:** Signed URL expirations and orphan reconciliation thresholds remain accurate across regions.
- **Recommended Remediation:** Monitor NTP clock drift on nodes; keep `TIMESTAMPTZ` for all scheduling comparisons.
- **Implemented:** **Yes** (`TIMESTAMPTZ` active on `shadow_pilot_documents.updated_at`).
- **Verification Result:** Verified in `phase47GcsStorage.test.ts` and `phase471TimezoneAndTelemetryAudit.test.ts`.
