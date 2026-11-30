# PHASE 4.7.2 — Complete 31-Table Database Backup & Recovery Report

> **Target Database:** `distributorap_dev` (PostgreSQL 18.7)  
> **Non-Destructive Guarantee:** All destructive restore and failure-mode tests ran strictly inside isolated temporary databases (`distributorap_p472_*`) and temporary directories, leaving `distributorap_dev` untouched (`0` live rows modified).

---

## 1. Root-Cause Explanation: Why Phase 4.7 Backup Verification Covered Only 9 Tables

The existing script [backup-restore-verify.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/scripts/backup-restore-verify.ts) is an application-level **synthetic logical JSON round-trip test**, not a full PostgreSQL catalog backup/restore verifier:
- It snapshots and reloads JSON records for **9 selected tables** only (`documents`, `extractions`, `invoices`, `invoice_lines`, `audit_logs`, `shadow_partner_onboardings`, `shadow_pilot_documents`, `shadow_pilot_runs`, `shadow_pilot_audit_logs`).
- It omitted the remaining **22 tables** (global identity `users`, `organizations`, `organization_members`; master reference tables; purchase orders & goods receipts; exceptions, approvals, matching, jobs, AI usage, export batches/items, and telemetry), and did not exercise binary `pg_dump`/`pg_restore`, sequences, triggers, foreign keys, check constraints, or runtime-role `ai_studio_app_user` RBAC/RLS across a clean restored database.

---

## 2. Pre-Change Snapshot & Baseline Verification

Before applying Phase 4.7.2 changes:
- Binary backup created: `workspace/backups/pre-phase472/distributorap_dev_pre472.dump`
- **SHA-256:** `EC9A9B1BCAF497E9AC28AB02AC5D4A3C8E30F540FD5119BCF5BD6BDE69018713`
- Archive contents verified via `pg_restore.exe --list` (`442` lines) and clean `--exit-on-error` restore into temporary DB `distributorap_p472_pre_restore` (`31` tables verified, later dropped cleanly).

---

## 3. Full 31-Table Post-`0007` Binary Backup & Isolated Restore Verification

Executed [full-backup-restore-verify.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/scripts/full-backup-restore-verify.ts) against `distributorap_dev`:

### 3.1 Catalog & Object Continuity Summary (`distributorap_dev` ↔ Restored Temp DB)
- **Dump Artifact:** `pg_dump.exe -Fc` (`166,752` bytes, SHA-256: `1f0929d436c7183d5845d420514f1ebcc24d0c6780827e0628d1ed376dfd3a08`)
- **Total Tables:** **31 / 31** (`3` global + `28` tenant-scoped)
- **Primary Keys / Foreign Keys / Uniques / Check Constraints:** `31 PKs`, `61 FKs`, `13 Unique constraints`, `2 Check constraints` (`shadow_pilot_documents_autonomous_posting_blocked_check`, `shadow_pilot_runs_autonomous_posting_enabled_check`)
- **Indexes:** `53` indexes across `public`
- **Triggers & Security Functions:** `3` non-internal triggers (`trg_shadow_audit_immutable`, `trg_shadow_doc_immutable_raw_extraction`, `trg_shadow_doc_retention_delete`), all `SECURITY INVOKER` (`prosecdef = false`)
- **RLS & FORCE RLS:** **28 / 28** tenant tables enabled & forced, `28` RLS policies
- **Runtime Role (`ai_studio_app_user`) Privileges:** `120` table grants preserved; physical `DELETE` revoked on `shadow_partner_onboardings`, `shadow_pilot_audit_logs`, and `shadow_pilot_documents`
- **Timestamps:** **`58` `TIMESTAMPTZ` / `0` `TIMESTAMP WITHOUT TIME ZONE`**
- **Sequences:** All **`31`** sequences verified with exact `last_value` & `is_called` continuity
- **Migration SHA-256 Checksums:**
  - `0003_rls_policies.sql`: `ce07f0cff0e7345cbf0c0114ba653b36184bfe003069458871e5c12f6bc977e8`
  - `0004_shadow_pilot_rls.sql`: `0514304cd5ab8b123f7d8ff30e7c985897a205cc07930608a31faee59a7f84fe`
  - `0005_phase_4_7_production_readiness.sql`: `18ff5c0fb145738d7481e0e95d827dea0b59076727aa557d069d7b392c285e72`
  - `0006_phase_4_7_1_hardening.sql`: `8f31e75c9035669a523d8f51c4ac9492c33c49b0bf86810e8ade27d85d0e4ec1`
  - `0007_phase_4_7_2_timestamptz_completion.sql`: `edebd51abfe44f19786307336b0df2f7afb0a02ef15f4f269ed05f754ec9565c`

### 3.2 Populated 31-Table Round-Trip & Runtime-Role Security on Restored DB
- Seeded two synthetic organizations (`Org 1`, `Org 2`) with >= 1 row in **all 31 tables** (`tablesWithData: 31`, `minRowCountPerTable: 1`) plus referenced PDF binaries in an isolated temp DB (`distributorap_p472_seeded_src`).
- Executed binary `pg_dump -Fc` -> `pg_restore -Fc --exit-on-error` into `distributorap_p472_seeded_dst`.
- Verified exact 31-table row-count parity, exact `NUMERIC(14,4)` total (`1350.0000`), exact sequence states, exact referenced PDF SHA-256 & byte content (`objectContinuityVerified: true`), and executed live **runtime-role (`ai_studio_app_user`)** queries against the restored DB:
  - Missing `app.current_org_id` returns `0` rows across tenant tables.
  - `app.current_org_id = Org 1` returns Org 1 rows only (`0` cross-tenant `Org 2` invoices/telemetry rows).
  - Runtime `DELETE FROM shadow_pilot_documents` and `UPDATE shadow_pilot_audit_logs` fail with PostgreSQL RBAC permission denied (`42501`).
  - Runtime `UPDATE shadow_pilot_documents SET raw_ai_extraction_json = ...` triggers `IMMUTABLE_RAW_EXTRACTION`.

---

## 4. Workstream B5 Failure-Mode Verification Results

| Failure Scenario | Verification Action | Result |
|---|---|---|
| Corrupted `.dump` file | Overwrote first 256 bytes of `.dump`, ran `pg_restore -Fc --exit-on-error` | **PASS** — failed loudly (`corruptedDumpRejected: true`) |
| Truncated / incomplete `.dump` | Truncated `.dump` to 1/3 bytes, ran `pg_restore -Fc --exit-on-error` | **PASS** — failed loudly (`truncatedDumpRejected: true`) |
| Mid-restore failure | Created pre-existing conflicting `public.users` table in `distributorap_p472_midfail`, ran `--exit-on-error` | **PASS** — aborted cleanly (`midRestoreConflictRejected: true`) |
| Tampered document blob | Altered archived PDF bytes, verified via `readImmutableDocument` with expected SHA-256 | **PASS** — threw `INTEGRITY_MISMATCH` (`tamperedBlobIntegrityMismatch: true`) |
| Missing referenced document object | Requested nonexistent object key via `readImmutableDocument` | **PASS** — threw `OBJECT_NOT_FOUND` (`missingObjectFailClosed: true`) |
| Non-destructive host DB isolation | Re-audited `distributorap_dev` table row counts & catalog after all failure tests | **PASS** — `devDatabaseUntouched: true` (temp DBs dropped cleanly) |
