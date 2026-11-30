# DistributorAP AI — Enterprise Readiness & Shadow Pilot Audit (Phase 4.4)

This audit evaluates production readiness across the nine operational domains required prior to onboarding live external supplier documents in shadow mode. Findings reflect only code paths and tests directly verified in this repository.

## 1. Document Retention
- **Current Implementation**: Every archived source file stores an explicit `retentionUntil` ISO timestamp (enforced in both `LocalDevStorageBackend` and `GcsStorageBackend` inside `src/server/storageService.ts`, and persisted on PostgreSQL `documents.retention_until`). Shadow Pilot workspace artifacts enforce identical `retentionUntil` locks in `src/server/shadowPilotStore.ts`.
- **Verification**: `src/tests/storage.test.ts` and `src/tests/documentIntelligenceBenchmark.test.ts` verify immutable writes (`ifGenerationMatch: 0` / `{ flag: 'wx' }`), SHA-256 verification on read, and refusal (`RETENTION_LOCK_ACTIVE`) before retention expiry.
- **Remaining Limitation**: GCS Object Retention Lock policies at the cloud bucket layer require provisioning the dedicated GCS bucket with bucket-level retention/uniform access after billing approval (`docs/CLOUD_SQL_SETUP.md`).

## 2. Access Controls (Authentication, RBAC & RLS)
- **Current Implementation**: Firebase ID token verification with strict `iss`, `aud`, `exp`, and `checkRevoked: true` enforcement (`src/middleware/auth.ts`), role-based permissions (`src/lib/rbac.ts`), and transaction-local PostgreSQL 18.7 Row-Level Security (`withOrgRlsContext` across all 23 tenant tables using non-superuser, `NOBYPASSRLS` role `ai_studio_app_user`).
- **Verification**: `src/tests/firebaseAuthValidation.test.ts`, `src/tests/authenticatedSecurity.test.ts`, and `src/tests/rlsPoolIsolation.test.ts` verify 401 rejections, cross-tenant HTTP isolation, RBAC gating (`viewer`, `ap_clerk`, `ap_reviewer`, `controller`, `admin`), and connection-pool (`max=1`) context reset after `COMMIT` and `ROLLBACK`.
- **Remaining Limitation**: Shadow Pilot endpoints (`shadowPilotStore.ts`) currently persist isolated JSON + local binary artifacts on disk (`workspace/shadow-pilot/`) rather than Cloud SQL tables; multi-instance horizontal scaling of Shadow Pilot requires migrating `shadowPilotStore.ts` to GCS + PostgreSQL shadow tables if multiple API replicas run concurrently.

## 3. Audit History
- **Current Implementation**: All extraction edits, human review decisions, exceptions, vendor verifications, export batches, and governance updates write immutable rows to `audit_logs` inside the same database transaction (`src/db/repository.ts`). Raw AI snapshots (`originalSnapshot` / `rawAiExtraction`) are preserved separately from human edits and verified ground truth.
- **Verification**: Audited via `src/tests/authenticatedE2e.test.ts` and `src/tests/dbSecurityAndRollback.test.ts` (verifying atomic rollback of audit + document writes on failure).

## 4. Error Recovery & Resiliency
- **Current Implementation**: Per-attempt `35s` and total `75s` deadlines, `Retry-After` jittered exponential backoff on transient `429`/`503`/timeouts, automatic configured fallback from `gemini-4-hydrogen` to `gemini-3.1-flash-lite`, client-disconnect `AbortSignal` propagation, async job queue claiming with dead-letter state and admin retry (`src/server/jobWorker.ts`, `src/server/geminiService.ts`).
- **Verification**: `src/tests/extractionPipelineHardening.test.ts` and `src/tests/backgroundWorker.test.ts`.
- **Remaining Limitation**: Upstream preview quotas (`gemini-4-hydrogen` free-tier RPD) produced a `63.6%` failure/timeout rate in our 11-doc comparison sample without fallback; production SLAs require provisioned paid-tier Gemini API quotas or keeping `gemini-3.1-flash-lite` fallback enabled.

## 5. Data Deletion Workflows
- **Current Implementation**: Admin-only `DELETE /api/orgs/:orgId/documents/:docId` and `DELETE /api/orgs/:orgId/shadow-pilot/documents/:shadowDocId` (`delete_document` RBAC permission), blocked while `retentionUntil` is active, logging an immutable deletion audit record after unlink.
- **Remaining Limitation**: Bulk GDPR/CCPA tenant offboarding cascade scripts should be scheduled via admin maintenance runbooks once multi-tenant production billing begins.

## 6. Processing Observability
- **Current Implementation**: Structured JSON logging with secret redaction (`src/server/logger.ts`), per-organization persisted `ai_usage_logs`, and `GET /api/orgs/:orgId/ai-analytics` (latency avg/p50/p95, token breakdowns, fallback counts, estimated USD cost per document).
- **Remaining Limitation**: Cloud Monitoring alerting webhooks (e.g., error-rate spikes or P95 latency alerts) are not yet wired externally.

## 7. Organization Usage Limits
- **Current Implementation**: Per-organization configurable daily document ingestion limit and daily AI token budget (`enforceOrganizationQuotas` in `src/db/repository.ts`, PATCHable by org admins via `/api/orgs/:orgId/governance`).

## 8. Export Governance
- **Current Implementation**: Export endpoints (`src/lib/exportFormatter.ts`, `src/server/createApp.ts`) filter strictly to human-verified documents (`status === 'verified'`), neutralize CSV spreadsheet formula injection (`=`, `+`, `-`, `@`), and enforce idempotent `export_batches` keys + dual-approval requirements above configured dollar thresholds.
- **Shadow Pilot Safeguard**: Shadow Pilot evaluation explicitly disables autonomous posting (`autonomousPostingEnabled: false`) and keeps shadow documents out of production `export_batches`.

## 9. Database Backup & Recovery
- **Current Implementation**: PostgreSQL backup and restoration runbook documented in `docs/RECOVERY_RUNBOOK.md` and exercised cleanly by `scripts/backup-restore-verify.ts` against PostgreSQL 18.7 (`pg_dump` / `pg_restore` verification).
- **Remaining Limitation**: Automated scheduled Cloud SQL PITR verification remains pending GCP billing enablement (`docs/CLOUD_SQL_SETUP.md`).
