# PHASE 4.7 — Production Monitoring, Structured Logging & Alert Definitions

---

## 1. Structured JSON Logging Standard ([logger.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/logger.ts))

Every backend event emits a single-line JSON log containing:
- `timestamp`, `level` (`info` | `warn` | `error` | `alert`), `environment`, `service` (`distributor-ap-api`)
- `event`, `requestId`, `correlationId`, `organizationId`, `actorUid`, `operation`, `route`, `method`, `statusCode`, `resultStatus`, `durationMs`, `errorCode`
- Strict secret/PII scrubbing (`redactSecretsInText` & `sanitizeMetadata`) stripping:
  - API keys (`AIza...`, `AQ...`, active `GEMINI_API_KEY`, `WORKER_SHARED_SECRET`)
  - Bearer / OAuth / session tokens
  - Signed URL credentials (`X-Goog-Signature=...`, `Signature=...`, `GoogleAccessId=...`, and any `signedUrl` key)
  - Raw SSN-patterned tokens (`NNN-NN-NNNN`), tax IDs, bank account / routing keys

---

## 2. Metrics Collected ([observabilityMetrics.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/observabilityMetrics.ts)) & `GET /api/orgs/:orgId/metrics`

Org-authorized admins/readers receive aggregate API, AI, DB pool, and org-scoped pipeline snapshots (never exposing cross-tenant metrics or sensitive invoice/PII fields):
- **API:** `requestCount`, `error4xxCount`, `error5xxCount`, `timeoutCount`, `error5xxRate`, `avgLatencyMs`, `p95LatencyMs`
- **AI Extraction:** `extractionAttemptCount`, `extractionSuccessCount`, `extractionFailureCount`, `successRate`, `retryCount`, `providerTimeoutCount`, `totalTokens`, `estimatedCostUsd`
- **Document Pipeline:** `uploadSuccessCount`, `uploadFailureCount`, `reconcileRunCount`, `reconcileFailureCount`, `orphanCleanedTotal`, `staleUploadsObserved`, org-scoped `queueDepth` & `deadLetterJobsCount`, `avgProcessingDurationMs`
- **Security & Database:** `rls42501Count`, `crossTenantDenialCount`, `authFailureCount`, `retentionDenialCount`, `poolTotalCount`, `poolIdleCount`, `poolWaitingCount`, `poolMaxConnections`, `poolSaturationRatio`

---

## 3. Alert Policies & Local Evaluator (`evaluateOperationalAlerts`)

| Alert ID | Severity | Condition | Operational Response |
| --- | --- | --- | --- |
| `REPEATED_PG_RLS_42501` | `critical` | `rls42501Count >= 2` | Investigate cross-tenant probing or missing `withOrgRlsContext` wrapper immediately |
| `HIGH_API_5XX_RATE` | `critical` | `requestCount >= 10 && error5xxRate > 0.05` | Check `/api/health/ready`, PostgreSQL/GCS availability, and latest Cloud Run revision |
| `ELEVATED_AI_PROVIDER_FAILURES` | `high` | `aiAttempts >= 5 && failureRate > 0.15` | Verify Gemini quota/latency; async retry & `dead_letter` queue protect pending docs |
| `STALE_UPLOADS_DETECTED` | `high` | `staleUploadsObserved > 0` | Run `POST /api/orgs/:orgId/shadow-pilot/reconcile-uploads` |
| `PROCESSING_QUEUE_BACKLOG` | `warning` | `queueDepth > 50 OR deadLetterJobsCount > 0` | Inspect worker scaling & dead-letter reasons |
| `RECONCILIATION_FAILURES` | `high` | `reconcileFailureCount > 0` | Check storage backend deletion permissions / transient errors |
| `BACKUP_OVERDUE_OR_FAILED` | `critical` | `lastBackupFailed OR backupAge > 1500m` | Verify Cloud SQL automated backup schedule & run `backup-restore-verify.ts` |
| `DB_POOL_EXHAUSTION` | `critical` | `poolWaitingCount > 0 OR saturation >= 0.85` | Check long-running queries / increase `SQL_POOL_MAX` safely below DB `max_connections` |
| `ABNORMAL_CROSS_TENANT_DENIALS` | `high` | `crossTenantDenialCount >= 5` | Audit offending `actorUid` & consider Firebase token revocation |
