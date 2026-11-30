# PHASE 4.7.1 — Distributed Observability Audit

> **Scope:** Audited `src/server/observabilityMetrics.ts`, `GET /api/orgs/:orgId/metrics`, and cross-instance metric durability & tenant isolation. Zero paid external monitoring services were provisioned.

---

## Findings

### Finding OBS-01 — Process-Local In-Memory Counters Lost on Restart & Divergent Across Instances
- **Severity:** **High**
- **Evidence:** Pre-audit [observabilityMetrics.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/observabilityMetrics.ts) stored `apiRequests`, `api5xx`, `aiAttempts`, `rls42501`, and `crossTenantDenials` only inside an in-memory singleton (`metricsCollector`), which reset on every process restart and returned inconsistent counts across Instance A and Instance B.
- **Root Cause:** Single-process in-memory accumulator backing `/api/orgs/:orgId/metrics`.
- **Business Impact:** Cloud Run cold starts wipe security/5xx history, and two replicas splitting traffic fail to trigger threshold alerts (e.g., `1` `42501` violation on each replica never triggers `>= 2`).
- **Recommended Remediation:** Persist org-scoped API, security, upload, and reconciliation telemetry into a PostgreSQL RLS table (`operational_telemetry_events`) and aggregate with persisted `ai_usage_logs`, `processing_jobs`, and `shadow_pilot_documents`.
- **Implemented:** **Yes** — added `operational_telemetry_events` ([0006_phase_4_7_1_hardening.sql](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/migrations/0006_phase_4_7_1_hardening.sql)) + [telemetryRepository.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/db/telemetryRepository.ts), and switched `GET /api/orgs/:orgId/metrics` to `metricsSource: 'postgresql_distributed'`.
- **Verification Result:** Verified in `phase471TimezoneAndTelemetryAudit.test.ts` — events emitted on Instance A read identically from Instance B (`crossTenantDenialCount === 1`).

### Finding OBS-02 — Cross-Tenant Leakage Risk via Shared Global Process Counters in `/metrics`
- **Severity:** **High**
- **Evidence:** Previously, `GET /api/orgs/:orgId/metrics` returned `metricsCollector.snapshot()`, exposing global `apiRequests`, `ai.totalTokens`, and `security.crossTenantDenialCount` accumulated across all organizations to any single tenant's `'read'` caller.
- **Root Cause:** Process-global counters were unkeyed by `organizationId`.
- **Business Impact:** One organization could infer traffic spikes, token consumption, or security denial spikes occurring in other tenants.
- **Recommended Remediation:** Enforce `withOrgRlsContext(orgId)` + `FORCE ROW LEVEL SECURITY` on `operational_telemetry_events` and query only tenant-isolated PostgreSQL tables in `/api/orgs/:orgId/metrics`.
- **Implemented:** **Yes** — `getDistributedOrganizationMetricsSnapshot(orgId)` runs inside `withOrgRlsContext(orgId)` across `FORCE RLS` tables only. *(Note: `database.pool*` fields reflect node process connection pool health cleanly separated from tenant business counts.)*
- **Verification Result:** Verified in `phase471TimezoneAndTelemetryAudit.test.ts` — Org 2 receives `0` for all Org 1 security and request events.

### Finding OBS-03 — Duplicate Event Double-Counting Risk on Retries
- **Severity:** **Medium**
- **Evidence:** Without unique event keys, retried dispatch/telemetry calls could double-count security denials or requests.
- **Root Cause:** Append-only logs lacked deduplication keys.
- **Business Impact:** Inflated error rates or false-positive alert paging during transient retries.
- **Recommended Remediation:** Add partial unique index `op_telemetry_org_idemp_idx ON operational_telemetry_events (organization_id, idempotency_key)` with `.onConflictDoNothing()`, keyed by `req:${requestId}` / `sec:${requestId}:${code}`.
- **Implemented:** **Yes** — implemented in `0006` and `telemetryRepository.ts`.
- **Verification Result:** Verified in `phase471TimezoneAndTelemetryAudit.test.ts` — two concurrent calls with identical `idempotencyKey` count exactly once (`1`).

### Finding OBS-04 — Non-Blocking Write Guarantee & Zero-PII Rule
- **Severity:** **Info / Verified**
- **Evidence:** Telemetry emission in [createApp.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/createApp.ts) executes asynchronously post-response (`res.on('finish')` with `.catch(() => {})`) and stores only numeric/enum codes (`event_category`, `event_code`, `status_code`, `duration_ms`), zero raw documents, signed URLs, or PII.
- **Implemented:** **Yes**.
- **Verification Result:** Verified across all HTTP integration tests cleanly without impacting transactional rollbacks or ingest latency.
