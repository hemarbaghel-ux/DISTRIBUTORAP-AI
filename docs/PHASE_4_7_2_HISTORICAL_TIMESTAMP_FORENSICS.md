# PHASE 4.7.2 — Historical Timestamp Forensics

> **Target Database:** `distributorap_dev` (PostgreSQL 18.7 on x86_64-windows)  
> **Scope:** Forensic investigation of historical write semantics across all 58 timestamp columns in all 31 tables prior to and following migration [0006_phase_4_7_1_hardening.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0006_phase_4_7_1_hardening.sql).

---

## 1. Executive Forensic Summary

1. **PostgreSQL Host Configuration:** `SHOW TimeZone` and `pg_settings` report `TimeZone = 'Asia/Calcutta'` (UTC+05:30), `log_timezone = 'Asia/Calcutta'`, and `DateStyle = 'ISO, MDY'` sourced from `configuration file`.
2. **Pre-0006 Backups & Live Records at Rest:** No pre-`0006` `.dump` or SQL backups exist in the repository or `workspace/` directory. Exact `SELECT COUNT(*)` queries across all **31 tables** in `distributorap_dev` returned **`0` live rows in every table**, meaning zero live customer or operational rows were at rest to be corrupted by `0006`.
3. **Prior Synthetic / Test Runs (Sequences Only):** Sequence `last_value` counters reflect earlier cleaned test and benchmark executions (e.g., `ai_usage_logs_id_seq = 528`, `documents_id_seq = 305`, `organizations_id_seq = 298`, `shadow_pilot_documents_id_seq = 178`, `operational_telemetry_events_id_seq = 439`), all cleaned cleanly before Phase 4.7.2.
4. **Root-Cause Historical Write Behavior (Mixed Origin Risk):**
   - **Application-provided timestamps** in [repository.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/repository.ts) and [shadowPilotRepository.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/shadowPilotRepository.ts) pass JavaScript `new Date()` instances, which `drizzle-orm` / `node-postgres` serialize as UTC ISO-8601 strings (`Z`).
   - **SQL column defaults** (`column_default = now()`) for omitted `created_at` (and `updated_at` on `INSERT`) evaluated `NOW()` inside the PostgreSQL session timezone — which on pre-Phase 4.7.1 connections lacking `-c timezone=UTC` was **`Asia/Calcutta` (+05:30)**.
   - Consequently, if an un-reset pre-`0006` database hosted rows written on a non-UTC server (such as local Windows `Asia/Calcutta`), explicit JS `Date` columns stored **UTC wall-clock** values while omitted `DEFAULT NOW()` columns stored **IST (+05:30) wall-clock** values inside `TIMESTAMP WITHOUT TIME ZONE` columns (`mixed origin`).
5. **Newly Discovered Phase 4.7.2 Bug on Remaining 39 `TIMESTAMP WITHOUT TIME ZONE` Columns:**
   - Phase 4.7.1 (`index.ts` [buildDatabasePoolConfig](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/index.ts#L12-L50)) forced `-c timezone=UTC` on runtime connections and `0006` converted 18 columns (plus added 1 `TIMESTAMPTZ` column = **19 `TIMESTAMPTZ` columns**), leaving **39 columns** as `TIMESTAMP WITHOUT TIME ZONE`.
   - Empirical execution under `TZ='Asia/Calcutta'` with `pg.Pool({ options: '-c timezone=UTC' })` proved that PostgreSQL formats `TIMESTAMP WITHOUT TIME ZONE` without an offset (`'2026-11-29 15:11:04.039'`), causing `node-postgres` OID 1114 deserialization to interpret the naive string in Node's local `TZ` (`+05:30`) and subtract **5 hours 30 minutes** (`'2026-11-29T09:41:04.039Z'` instead of `'2026-11-29T15:11:04.039Z'`). By contrast, `TIMESTAMPTZ` columns preserved `'2026-11-29T15:11:04.039Z'` identically.

---

## 2. Migration `0006` Assumption Audit & Reconciliation Verdict

- **What `0006` assumed:** `ALTER COLUMN ... TYPE TIMESTAMPTZ USING col AT TIME ZONE 'UTC'` assumes the stored naive timestamp represented a **UTC wall-clock** value.
- **Columns converted by `0006` (18 altered + 1 created = 19):**
  - **UTC wall-clock exact when explicitly passed via JS `Date`:** `documents.retention_until`, `processing_jobs.{lease_expires_at, heartbeat_at, next_retry_at, completed_at, updated_at}`, `shadow_partner_onboardings.{dpa_executed_at, updated_at}`, `shadow_pilot_documents.{retention_until, soft_deleted_at, updated_at}`, `shadow_pilot_runs.updated_at`.
  - **Mixed-origin risk if pre-4.7.1 rows existed on a non-UTC PG host (`Asia/Calcutta`):** `processing_jobs.{started_at, created_at}`, `shadow_partner_onboardings.created_at`, `shadow_pilot_documents.created_at`, `shadow_pilot_runs.created_at`, `shadow_pilot_audit_logs.created_at` (all had `column_default = now()`).
- **Verdict for `distributorap_dev`:** Because all 31 tables had **`0` rows** at rest both during `0006` and at Phase 4.7.2 entry, **zero rows were corrupted or left ambiguous** on `distributorap_dev`. For safety on any future non-UTC host that has historical rows, migration [0007_phase_4_7_2_timestamptz_completion.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0007_phase_4_7_2_timestamptz_completion.sql) enforces a hard `HISTORICAL_TIMESTAMP_RECONCILIATION_REQUIRED` guard refusing automatic `AT TIME ZONE 'UTC'` conversion unless legacy tables are empty (`0` rows), server `TimeZone = 'UTC'`, or `app.historical_tz_verified = 'utc_confirmed'` is explicitly verified and set.

---

## 3. Complete 58-Column Timestamp Inventory (All 31 Tables)

Post-`0006` state prior to Phase 4.7.2 remediation: **19 `TIMESTAMPTZ`** (`*`) and **39 `TIMESTAMP WITHOUT TIME ZONE`** (`^`). Post-`0007`, **58 / 58** columns are `TIMESTAMPTZ`.

| # | Table | Column | Post-0006 Type | Default | Writer / Origin Mechanism | Pre-4.7.1 Non-UTC Risk Verdict |
|---|---|---|---|---|---|---|
| 1 | `ai_usage_logs` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` (`insert`) | Mixed-origin if pre-4.7.1 non-UTC; safe on `0`-row DB; converted by `0007` |
| 2 | `approvals` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` (`insert`) | Same |
| 3 | `audit_logs` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` (`insert`) | Same |
| 4 | `documents` | `retention_until` | `timestamptz` * | `null` | JS `Date` (`repository.ts:967`) | UTC wall-clock (`0006` exact) |
| 5 | `documents` | `primary_approved_at` | `timestamp` ^ | `null` | JS `new Date()` (`repository.ts:2265`) | UTC wall-clock; suffered OID 1114 `-05:30` read skew pre-`0007` |
| 6 | `documents` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Used in 24h quota `gte(documents.createdAt, since)` (`repository.ts:346`); converted by `0007` |
| 7 | `documents` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` on update / `NOW()` on insert | Converted to `TIMESTAMPTZ` by `0007` |
| 8 | `exceptions` | `resolved_at` | `timestamp` ^ | `null` | JS `new Date()` (`repository.ts:2855`) | Converted by `0007` |
| 9 | `exceptions` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 10 | `exceptions` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |
| 11 | `export_batches` | `reconciled_at` | `timestamp` ^ | `null` | JS `new Date()` (`repository.ts:3300`) | Converted by `0007` |
| 12 | `export_batches` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 13 | `export_batches` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |
| 14 | `export_items` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 15 | `extraction_line_items` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 16 | `extraction_results` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 17 | `extractions` | `reviewed_at` | `timestamp` ^ | `null` | JS `new Date()` (`repository.ts:2321`) | Converted by `0007` |
| 18 | `extractions` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 19 | `extractions` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |
| 20 | `goods_receipts` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 21 | `goods_receipts` | `updated_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` / JS `Date` | Converted by `0007` |
| 22 | `invoice_lines` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 23 | `invoices` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 24 | `invoices` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |
| 25 | `match_results` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 26 | `match_results` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |
| 27 | `operational_telemetry_events` | `created_at` | `timestamptz` * | `now()` | `DEFAULT NOW()` (created in `0006`) | Created directly as `TIMESTAMPTZ`; zero historical ambiguity |
| 28 | `org_governance_settings` | `updated_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` / JS `Date` | Converted by `0007` |
| 29 | `organization_members` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 30 | `organizations` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 31 | `processing_jobs` | `started_at` | `timestamptz` * | `now()` | JS `new Date()` on claim / `NOW()` on insert | Empty at `0006`; now `TIMESTAMPTZ` |
| 32 | `processing_jobs` | `completed_at` | `timestamptz` * | `null` | JS `new Date()` (`repository.ts:1455,1768`) | UTC instant (`0006`) |
| 33 | `processing_jobs` | `created_at` | `timestamptz` * | `now()` | `DEFAULT NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 34 | `processing_jobs` | `updated_at` | `timestamptz` * | `now()` | JS `new Date()` / `NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 35 | `processing_jobs` | `lease_expires_at` | `timestamptz` * | `null` | JS `Date` (`repository.ts:1104,1242`) | UTC instant (`0006`) |
| 36 | `processing_jobs` | `heartbeat_at` | `timestamptz` * | `null` | JS `Date` (`repository.ts:1119,1366`) | UTC instant (`0006`) |
| 37 | `processing_jobs` | `next_retry_at` | `timestamptz` * | `null` | JS `Date` (`repository.ts:1444`) | UTC instant (`0006`) |
| 38 | `products` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 39 | `products` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |
| 40 | `purchase_order_lines` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 41 | `purchase_orders` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 42 | `purchase_orders` | `updated_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` / JS `Date` | Converted by `0007` |
| 43 | `receipt_lines` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 44 | `shadow_partner_onboardings` | `dpa_executed_at` | `timestamptz` * | `null` | JS `Date` (`shadowPilotRepository.ts:205`) | Empty at `0006`; UTC instant |
| 45 | `shadow_partner_onboardings` | `created_at` | `timestamptz` * | `now()` | `DEFAULT NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 46 | `shadow_partner_onboardings` | `updated_at` | `timestamptz` * | `now()` | JS `new Date()` / `NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 47 | `shadow_pilot_audit_logs` | `created_at` | `timestamptz` * | `now()` | `DEFAULT NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 48 | `shadow_pilot_documents` | `retention_until` | `timestamptz` * | `null` | JS `Date` (`shadowPilotRepository.ts:294`) | Trigger-protected UTC instant |
| 49 | `shadow_pilot_documents` | `soft_deleted_at` | `timestamptz` * | `null` | JS `Date` (`shadowPilotRepository.ts:579`) | Empty at `0006`; UTC instant |
| 50 | `shadow_pilot_documents` | `created_at` | `timestamptz` * | `now()` | `DEFAULT NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 51 | `shadow_pilot_documents` | `updated_at` | `timestamptz` * | `now()` | JS `new Date()` (`shadowPilotRepository.ts:271,743`) | Empty at `0006`; used by stale upload check |
| 52 | `shadow_pilot_runs` | `created_at` | `timestamptz` * | `now()` | `DEFAULT NOW()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 53 | `shadow_pilot_runs` | `updated_at` | `timestamptz` * | `now()` | JS `new Date()` | Empty at `0006`; now `TIMESTAMPTZ` |
| 54 | `unit_conversions` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 55 | `users` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 56 | `vendor_verifications` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 57 | `vendors` | `created_at` | `timestamp` ^ | `now()` | `DEFAULT NOW()` | Converted by `0007` |
| 58 | `vendors` | `updated_at` | `timestamp` ^ | `now()` | JS `new Date()` / `NOW()` | Converted by `0007` |

---

## 4. Conclusion

No live historical rows existed in `distributorap_dev` (`0` rows across all 31 tables), so zero customer/financial records suffered `0006` offset corruption. Forensics uncovered the remaining 39 naive timestamp columns' `node-postgres` OID 1114 `-05:30` deserialization skew under non-UTC host `TZ` and resolved it cleanly via guarded additive migration `0007_phase_4_7_2_timestamptz_completion.sql` without modifying `0006`.
