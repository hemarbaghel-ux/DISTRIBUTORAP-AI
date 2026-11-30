# PHASE 4.7.2 — Timestamp Remediation Report

> **Migrations Preserved:** `0003`..`0006` remain unmodified (preserving SHA-256 parity).  
> **New Additive Guarded Migration:** [0007_phase_4_7_2_timestamptz_completion.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0007_phase_4_7_2_timestamptz_completion.sql) (`sha256: edebd51abfe44f19786307336b0df2f7afb0a02ef15f4f269ed05f754ec9565c`)  
> **Schema Synced:** [schema.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/schema.ts) (`58/58` timestamp columns use `{ withTimezone: true }`)

---

## 1. Remediation Implemented

1. **Completed `TIMESTAMPTZ` Uniformity Across All 31 Tables (58 / 58 Columns):**
   - Migration `0006_phase_4_7_1_hardening.sql` converted `18` operational scheduling, lease, retention, and shadow columns (plus added `operational_telemetry_events.created_at` = `19`).
   - Forensic testing on `distributorap_dev` proved that the remaining `39` `TIMESTAMP WITHOUT TIME ZONE` columns still suffered a `-05:30` `node-postgres` OID 1114 deserialization shift when Node ran under `TZ=Asia/Calcutta` alongside `-c timezone=UTC` on `pg.Pool`.
   - Additive migration `0007_phase_4_7_2_timestamptz_completion.sql` converted all remaining `39` columns to `TIMESTAMPTZ` and updated `src/db/schema.ts` to `{ withTimezone: true }` on all 58 timestamp columns.
2. **Guarded Against Blind Mixed-Origin Shifting on Non-Empty Databases:**
   - Before executing `ALTER COLUMN ... TYPE TIMESTAMPTZ USING ... AT TIME ZONE 'UTC'`, `0007` counts rows across all `25` legacy tables holding those 39 columns.
   - If `total_legacy_rows > 0`, server `current_setting('TimeZone') <> 'UTC'`, and `app.historical_tz_verified` is not set to `'utc_confirmed'`, `0007` aborts immediately with `HISTORICAL_TIMESTAMP_RECONCILIATION_REQUIRED`.
   - Columns already converted to `TIMESTAMPTZ` are skipped in the catalog loop, making reruns idempotent.
3. **Preserved Application Timezone Pinning:**
   - Kept `-c timezone=UTC` on every runtime connection in [index.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts#L26).

---

## 2. Verification Results

| Verification Check | Observed Result |
|---|---|
| Historical-row guard negative test on temporary DB `distributorap_p472_pre_restore` (`users` = 1 row, `TimeZone = 'Asia/Calcutta'`) | **PASS** — Raised `HISTORICAL_TIMESTAMP_RECONCILIATION_REQUIRED: 1 legacy row(s) exist while server TimeZone is Asia/Calcutta` |
| Apply `0007` + idempotent rerun on `distributorap_dev` (`0` pre-existing rows) | **PASS** — Exit `0`; catalog reports **`58` `timestamp with time zone`** and **`0` `timestamp without time zone`** |
| `TZ='UTC'` test run (`phase471TimezoneAndTelemetryAudit.test.ts` + `phase472RecoveryAndContinuity.test.ts`) | **PASS** — `5/5` passed, `0` failures (`createdAt`, `updatedAt`, `primaryApprovedAt`, `retentionUntil` round-trip exact UTC instant) |
| `TZ='Asia/Calcutta'` test run (`phase471TimezoneAndTelemetryAudit.test.ts` + `phase472RecoveryAndContinuity.test.ts`) | **PASS** — `5/5` passed, `0` failures (zero `-05:30` skew on triggers, leases, or Drizzle reads) |
| Legacy `npm.cmd run db:check` & `verify-cloud-sql-readiness.ts` | **PASS** — `VERIFIED` and `COMPATIBLE` |
