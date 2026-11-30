# PHASE 4.7.2 — Document Object Continuity Report

> **Scope:** PostgreSQL-to-storage object referential continuity (`documents` & `shadow_pilot_documents`), non-destructive workspace audit, and isolated failure/mismatch recovery verification.

---

## 1. Local Workspace Inventory Audit (Non-Destructive)

1. **`workspace/storage` Scan:**
   - Directory scaffold `workspace/storage/orgs/19/documents/2026/11` exists and contains **`0` object files**.
   - PostgreSQL `documents` and `shadow_pilot_documents` in `distributorap_dev` contain **`0` rows at rest**.
   - Unreferenced objects in `workspace/storage`: **`0`** (zero files auto-deleted; scaffold preserved untouched).
2. **`workspace/test-invoices` Fixture Scan:**
   - Single static test PDF verified: `workspace/test-invoices/Northstar_INV-TEST-2026-001.pdf` (`1,326` bytes), intact and intentionally outside tenant object prefixes (`orgs/<orgId>/...`).
3. **Backup Artifacts Created & Verified:**
   - `workspace/backups/pre-phase472/distributorap_dev_pre472.dump` (`SHA-256: EC9A9B1BCAF497E9AC28AB02AC5D4A3C8E30F540FD5119BCF5BD6BDE69018713`).

---

## 2. Database ↔ Object Reference Graph

| Table | Pointer / Integrity Columns | Enforcement Rules |
|---|---|---|
| `documents` | `storage_provider`, `storage_bucket`, `storage_path`, `storage_generation`, `sha256_hash`, `retention_until` | Key must match `orgs/<organizationId>/...`; download checks SHA-256 & throws `INTEGRITY_MISMATCH` on tamper or `OBJECT_NOT_FOUND` (`404`) when missing |
| `shadow_pilot_documents` | `storage_provider`, `storage_bucket`, `storage_object_key`, `storage_generation`, `sha256_hash`, `upload_state`, `retention_until`, `legal_hold`, `soft_deleted_at` | Trigger `trg_shadow_doc_retention_delete` blocks physical delete when `legal_hold = TRUE` or `retention_until > NOW()`; `trg_shadow_doc_immutable_raw_extraction` blocks mutation of `raw_ai_extraction_json`; `REVOKE DELETE` from `ai_studio_app_user` |

---

## 3. Isolated Recovery Mismatch & Reconciliation Test Matrix

Verified in [phase472RecoveryAndContinuity.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/phase472RecoveryAndContinuity.test.ts) (`Workstream C1/C2` & `Workstream C3`) and [full-backup-restore-verify.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/scripts/full-backup-restore-verify.ts):

| Recovery Scenario | Observed Application & Storage Behavior | Status |
|---|---|---|
| **1. Matched DB + Storage Restore** | `GET /api/orgs/:orgId/documents/:docId/file` returns HTTP `200` with exact original bytes and verified SHA-256 across both core `documents` and `shadow_pilot_documents`. | **PASS** |
| **2. DB Restored Earlier Than Storage** (orphan blob present with no DB row) | Requests for nonexistent/unrestored document IDs return HTTP `404`; cross-tenant requests return `404`; unreferenced object remains untouched on disk (**never auto-deleted** or reassigned to another tenant). | **PASS** |
| **3. Storage Restored Earlier Than DB** (DB row points to missing blob) | `GET /api/orgs/:orgId/documents/:docId/file` fails closed with HTTP `404` and `code: "OBJECT_NOT_FOUND"` (never fabricates document content). | **PASS** |
| **4. Corrupted Object Bytes vs Stored SHA-256** | `readImmutableDocument` verifies SHA-256 on read and rejects tampered content with `StorageError('INTEGRITY_MISMATCH')` + `alert` event log. | **PASS** |
| **5. `reconcileShadowUploadStates` Safety & Tenant Boundary** | Cleans only stale incomplete uploads (`upload_state IN ('uploading', 'upload_failed')` before cutoff -> `orphan_cleaned`, `1` cleaned); preserves `legal_hold = TRUE` rows (`soft_deleted_at IS NULL`), preserves `raw_ai_extraction_json`, writes `SHADOW_ORPHAN_UPLOAD_RECOVERED` audit entry, and leaves Org 2 objects untouched. | **PASS** |
