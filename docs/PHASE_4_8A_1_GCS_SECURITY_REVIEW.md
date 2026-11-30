# PHASE 4.8A.1 — Cloud Storage & Document Security Review (`distributorap-ai`)

> **Target Bucket Pattern:** `distributorap-staging-docs-1040942213871` in `asia-southeast1` (Preparation only — bucket NOT created).

| Control | Staging Requirement (`distributorap-ai`) | Verification Reference |
|---|---|---|
| **Location** | `asia-southeast1` (`STANDARD` storage class) | Colocated with Cloud Run & Cloud SQL (`GCS_BUCKET_LOCATION="asia-southeast1"`) |
| **Bucket Access Controls** | `uniform_bucket_level_access = true`, `public_access_prevention = "enforced"` | Verified in `GcsStorageBackend.healthCheck()` & `infra/staging/main.tf` |
| **Object Versioning** | `versioning { enabled = true }` | Noncurrent generations retained for DB/GCS PITR mismatch recovery |
| **Least-Privilege Runtime IAM** | `distributorap-staging-run@distributorap-ai.iam.gserviceaccount.com` holds `roles/storage.objectUser` on this bucket + `roles/iam.serviceAccountTokenCreator` on self | Migration SA & monitoring SA have zero bucket permissions |
| **Tenant Path & Overwrite Guard** | `orgs/<orgId>/documents/<YYYY>/<MM>/<docUid>_<sha12>.<ext>` + GCS precondition `ifGenerationMatch: 0` | `assertStorageKeyBelongsToOrg` (`403`), `412 -> OBJECT_ALREADY_EXISTS` |
| **Upload Limits & Content Validation** | `15 MB` cap (`MAX_DOCUMENT_SIZE_BYTES`), magic-byte & MIME validation (`PDF`/`PNG`/`JPEG`) | Enforced before GCS upload & tested in `storage.test.ts` |
| **Integrity Verification** | SHA-256 hash stored in PostgreSQL & GCS metadata `sha256`; validated on read | `INTEGRITY_MISMATCH` (`alert` log) |
| **Signed URLs** | Short-lived **V4 Read Signed URLs** (`30–900s`, default `300s`), `private, no-store`, query signatures scrubbed from logs | `generateDocumentSignedUrl` & `logger.ts` |
| **Retention & Legal Hold** | `DOCUMENT_RETENTION_DAYS="2555"` core / `90` shadow, `legal_hold` flag, `deletion_attempts` / `last_deletion_error` retry tracking | DB triggers + `REVOKE DELETE` + `deleteArchivedDocument` |
| **Reconciliation & Fail-Closed Production** | `reconcileShadowUploadStates` non-destructively cleans stale incomplete uploads (`legal_hold` & `raw_ai_extraction_json` untouched); missing/local GCS config aborts startup | `phase472RecoveryAndContinuity.test.ts` & `phase472StorageFallbackSafety.test.ts` |
