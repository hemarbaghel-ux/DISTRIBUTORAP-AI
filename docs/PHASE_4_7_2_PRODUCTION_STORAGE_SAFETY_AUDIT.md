# PHASE 4.7.2 — Production Storage Safety Audit

> **Scope:** Hardening [storageService.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/storageService.ts), [createApp.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/createApp.ts), and [server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts) so production deployments can never fall back to ephemeral local filesystem storage under any environment variable combination.

---

## 1. Defect Identified (Pre-Phase 4.7.2)

Prior to Phase 4.7.2, `createConfiguredStorageBackend()` in `src/server/storageService.ts` allowed:
1. `NODE_ENV=production` + `ALLOW_LOCAL_STORAGE_FALLBACK=true` to return `LocalDevStorageBackend`, bypassing private Google Cloud Storage enforcement.
2. `NODE_ENV=production` + `STORAGE_BACKEND=local` (even with `GCS_BUCKET_NAME` populated) to force `LocalDevStorageBackend`.
3. Invalid bucket names (e.g., `gs://...`, uppercase letters, IPv4 addresses, `..`, whitespace) or invalid `STORAGE_BACKEND` values without failing fast with `STORAGE_CONFIG_ERROR`.
4. Non-production `STORAGE_BACKEND=gcs` without `GCS_BUCKET_NAME` to fall back silently to `LocalDevStorageBackend`.
5. `server.ts` did not validate `getStorageBackend()` before starting the HTTP listener.

---

## 2. Implemented Hardening Changes

1. **Strict Backend & Bucket Validation** ([storageService.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/storageService.ts#L545-L645)):
   - Added `validateGcsBucketName()` enforcing GCS bucket rules (`^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$`, rejecting `..`, `gs://`, uppercase, whitespace, and IPv4 dotted quads).
   - Validated `STORAGE_BACKEND` against `{'', 'gcs', 'local'}` and validated `GCS_BUCKET_LOCATION` / `GCS_PROJECT_ID` against whitespace-only or malformed region values.
   - In `NODE_ENV === 'production'`:
     - Removed local fallback unconditionally: `ALLOW_LOCAL_STORAGE_FALLBACK` set to anything other than unset or `'false'` throws `StorageError('STORAGE_CONFIG_ERROR', ...)`.
     - `STORAGE_BACKEND === 'local'` throws `StorageError('STORAGE_CONFIG_ERROR', ...)`.
     - Missing or invalid `GCS_BUCKET_NAME` throws `StorageError('STORAGE_CONFIG_ERROR', ...)`.
   - In non-production (`development`, `test`):
     - `STORAGE_BACKEND === 'gcs'` without a valid `GCS_BUCKET_NAME` fails closed (`STORAGE_CONFIG_ERROR`) instead of falling back to local storage.
     - Valid non-prod local configuration (`STORAGE_BACKEND` unset or `'local'` without `gcs`) cleanly uses `LocalDevStorageBackend`.
2. **Startup Fail-Closed Enforcement** ([server.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/server.ts#L11-L13) & [createApp.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/createApp.ts#L271-L275)):
   - `startServer()` calls `getStorageBackend()` before initializing Vite or binding `app.listen(...)`, aborting boot (`process.exit(1)`) on invalid configuration.
   - `createApp()` calls `resolveStorage()` synchronously when `NODE_ENV === 'production'` and no explicit mock `storageBackend` is injected.
3. **Credential Hygiene:** Thrown `StorageError` messages and `server_startup_failed` logs never interpolate `SQL_PASSWORD`, `GEMINI_API_KEY`, `WORKER_SHARED_SECRET`, `QBO_CLIENT_SECRET`, or other environment secrets.

---

## 3. Verified Production Storage Safety Matrix

All 8 matrix rows plus startup fail-closed and credential hygiene were executed and verified in [phase472StorageFallbackSafety.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/phase472StorageFallbackSafety.test.ts) and [storage.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/storage.test.ts) (`14/14` passing, exit `0`).

| Case | Environment / Inputs | Expected Behavior | Verified Outcome |
|---|---|---|---|
| 1 | `NODE_ENV=production`, no `GCS_BUCKET_NAME` | Fail closed (`STORAGE_CONFIG_ERROR`) | **PASS** — throws `STORAGE_CONFIG_ERROR` |
| 2 | `NODE_ENV=production`, `ALLOW_LOCAL_STORAGE_FALLBACK=true` (with or without `GCS_BUCKET_NAME`) | Fail closed (`STORAGE_CONFIG_ERROR`) | **PASS** — throws `STORAGE_CONFIG_ERROR` |
| 3 | `NODE_ENV=production`, `STORAGE_BACKEND=local`, even with `GCS_BUCKET_NAME` set | Fail closed (`STORAGE_CONFIG_ERROR`) | **PASS** — throws `STORAGE_CONFIG_ERROR` |
| 4 | `NODE_ENV=production`, invalid or partial GCS config (`gs://...`, uppercase, short `<3`, IPv4, `..`, whitespace, `STORAGE_BACKEND=s3`, whitespace `GCS_BUCKET_LOCATION`/`GCS_PROJECT_ID`) | Fail closed (`STORAGE_CONFIG_ERROR`) | **PASS** — all 10 invalid variants throw `STORAGE_CONFIG_ERROR` |
| 5 | `NODE_ENV=production`, valid `GCS_BUCKET_NAME`, `STORAGE_BACKEND=gcs`, `ALLOW_LOCAL_STORAGE_FALLBACK=false` | `GcsStorageBackend` active, zero local fallback | **PASS** — returns `GcsStorageBackend` (`provider === 'gcs'`) |
| 6 | `NODE_ENV=development`, default (no bucket / local) | `LocalDevStorageBackend` active | **PASS** — returns `LocalDevStorageBackend` (`provider === 'local_dev'`) |
| 7 | `NODE_ENV=test`, explicit `STORAGE_BACKEND=local` | `LocalDevStorageBackend` active | **PASS** — returns `LocalDevStorageBackend` (`provider === 'local_dev'`) |
| 8 | `NODE_ENV=development` or `test`, `STORAGE_BACKEND=gcs`, missing `GCS_BUCKET_NAME` | Fail closed (`STORAGE_CONFIG_ERROR`) | **PASS** — both throw `STORAGE_CONFIG_ERROR` |
| 9 | Real `server.ts` process boot & `createApp()` with `NODE_ENV=production`, `ALLOW_LOCAL_STORAGE_FALLBACK=true`, sentinel secret in `SQL_PASSWORD` / `GEMINI_API_KEY` | Process exits non-zero before listening; zero secret leakage | **PASS** — exit code `!= 0`, sentinel secret absent from `stdout`/`stderr` |
