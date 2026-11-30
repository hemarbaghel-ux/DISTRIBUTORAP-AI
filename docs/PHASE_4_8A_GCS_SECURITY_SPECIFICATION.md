# PHASE 4.8A — Private GCS Security Specification

> **Status:** Design & Recovery Specification Only (No GCS bucket created or altered). Aligns directly with hardened [storageService.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/storageService.ts) (Workstream D verified `14/14` tests passing).

---

## 1. Bucket & Upload Control Requirements

| Control | Staging Requirement | Code / Infrastructure Enforcement |
|---|---|---|
| **Bucket Naming** | `distributorap-staging-docs-<PROJECT_NUMBER>` | Validated strictly via `validateGcsBucketName()` (`[a-z0-9._-]`, 3–63 chars, no `gs://`, no spaces) |
| **Region** | `asia-southeast1` | Matches Cloud SQL & Cloud Run region (zero cross-region transfer fees) |
| **Access Model** | `uniform_bucket_level_access = true`, `public_access_prevention = "enforced"` | Verified by `GcsStorageBackend.healthCheck()` before serving `/api/health/ready` |
| **Object Versioning** | `versioning { enabled = true }` | Preserves noncurrent object versions when DB is restored to an earlier point in time |
| **Encryption at Rest** | Google-managed encryption (`AES-256`) baseline *(CMEK optional later)* | Enforced automatically on all objects & versions |
| **Production Fallback Lock** | `STORAGE_BACKEND="gcs"`, `ALLOW_LOCAL_STORAGE_FALLBACK="false"` | Server aborts startup if local fallback or invalid GCS config is present under `NODE_ENV=production` |
| **Tenant Object Key Prefix** | `orgs/<orgId>/documents/<YYYY>/<MM>/<docUid>_<sha12>.<ext>` | `assertStorageKeyBelongsToOrg()` blocks cross-org reads and `..` traversal with `CROSS_ORG_STORAGE_VIOLATION` (`403`) |
| **Non-Overwrite Protection** | GCS precondition `ifGenerationMatch: 0` | Rejects overwrite with `412 -> OBJECT_ALREADY_EXISTS` |
| **File Limits & Magic Bytes** | Max `15 MB` (`MAX_DOCUMENT_SIZE_BYTES`), magic-byte & MIME validation (`application/pdf`, PNG, JPEG) | Multer limit + `validateFileMagicBytes()` before GCS upload |
| **SHA-256 Integrity** | Custom object metadata `sha256` + DB column `sha256_hash` | Verified on every read in `readImmutableDocument()`; mismatch throws `INTEGRITY_MISMATCH` (`alert` log) |
| **Signed URLs** | Short-lived **V4 Read Signed URLs** (`30s–900s`, default `300s`), `cacheControl: 'private, no-store'` | Requires Cloud Run SA `roles/iam.serviceAccountTokenCreator` on itself (or IAM SignBlob); signature params stripped in logs |
| **Retention & Legal Hold** | `DOCUMENT_RETENTION_DAYS="2555"` (~7 yrs core) / `90` (shadow), `legal_hold` boolean, `retention_until` `TIMESTAMPTZ` | DB triggers + `deleteArchivedDocument()` block premature/held deletion |
| **Deletion Retry & Reconcile** | `deletion_attempts`, `last_deletion_error`, `reconcileShadowUploadStates()` | Retries failed cleanups safely only for `upload_state IN ('uploading', 'upload_failed')` before `staleBefore` |

---

## 2. Bucket-Level IAM Design (Workstream D1)

No broad `roles/editor`, `roles/owner`, or `roles/storage.admin` is granted to application workloads:

| Identity | Minimum GCS Permissions / Role | Forbidden |
|---|---|---|
| **Cloud Run Runtime SA** (`distributorap-staging-run`) | **`roles/storage.objectUser`** scoped strictly to `gs://distributorap-staging-docs-<PROJECT_NUMBER>` + **`roles/iam.serviceAccountTokenCreator`** on self (for V4 Signed URLs via IAM `signBlob`) | Bucket IAM modification, bucket deletion, lifecycle deletion, listing/reading other buckets |
| **Migration Administrator SA** (`distributorap-staging-migrator`) | **Zero GCS permissions** (schema/SQL only) | Reading/writing customer documents or GCS objects |
| **Operations / Staging Admin** (`hemarbaghel@gmail.com`) | `roles/storage.admin` (or `roles/storage.bucketViewer` + change-controlled IaC permission for bucket provisioning) — break-glass only for object recovery audits | Arbitrary unlogged manual download or bypass of DB audit trails |
| **Telemetry / Monitoring SA** (`distributorap-staging-obs`) | **Zero GCS permissions** | Reading bucket objects or metadata containing filenames |

---

## 3. Coordinated PostgreSQL ↔ GCS Recovery Procedure (Workstream D2)

Because PostgreSQL (`documents`, `shadow_pilot_documents`, `extractions`, `audit_logs`) and GCS objects restore independently:

1. **Coordinated Retention Policy:** Cloud SQL keeps 30 daily backups + 7 days PITR transaction logs; GCS keeps `versioning = true` so archived objects (`raw` PDFs/images) outlive any DB rollback.
2. **PostgreSQL State Inside Transactions:** `raw_ai_extraction_json`, `human_ground_truth_json`, `audit_logs`, and `shadow_pilot_audit_logs` reside inside PostgreSQL and recover atomically to the exact PITR timestamp alongside `sha256_hash` and `storage_object_key`.
3. **Scenario A — PostgreSQL Restored Earlier Than GCS** (extra GCS objects exist with no DB metadata):
   - System returns clean `404` on unknown document IDs; unreferenced GCS blobs are **never auto-deleted** and cannot be read across tenants (org prefix + DB ID lookup required).
   - Operator runs a read-only object inventory audit comparing GCS prefixes against restored `documents.storage_path` & `shadow_pilot_documents.storage_object_key` before archiving/quarantining unlinked blobs.
4. **Scenario B — GCS Object Missing or Restored Earlier Than PostgreSQL** (DB row points to absent GCS key):
   - Application fails closed with HTTP `404` and `code: "OBJECT_NOT_FOUND"` (never fabricates bytes).
   - If the object was deleted in GCS, operator inspects noncurrent object versions (`gcloud storage ls -a gs://<BUCKET>/...`) and restores the matching `sha256` generation rather than mutating DB history.
5. **Scenario C — Incomplete Upload State Post-Recovery:**
   - Only `shadow_pilot_documents` stuck in `upload_state IN ('uploading', 'upload_failed')` beyond stale threshold may be cleaned via admin-authenticated `POST /api/orgs/:orgId/shadow-pilot/reconcile-uploads`, leaving `legal_hold = TRUE` and `raw_ai_extraction_json` intact.
