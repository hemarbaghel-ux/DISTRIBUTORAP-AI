/**
 * Phase 4.7.1 Workstream 3 — Distributed PostgreSQL Telemetry & Metrics Repository
 *
 * Replaces process-local in-memory counters with tenant-isolated, restart-durable,
 * idempotency-deduplicated PostgreSQL queries across `operational_telemetry_events`,
 * `ai_usage_logs`, `processing_jobs`, and `shadow_pilot_documents`.
 */
import { sql } from 'drizzle-orm';
import { getDatabasePoolStats, withOrgRlsContext } from './index.ts';
import { operationalTelemetryEvents } from './schema.ts';
import { estimateAiUsageCostUsd } from '../lib/aiCostModel.ts';
import { OperationalMetricsSnapshot } from '../server/observabilityMetrics.ts';

export type TelemetryCategory = 'api_request' | 'security_denial' | 'upload' | 'reconciliation';

export async function recordDistributedTelemetryEvent(params: {
  organizationId: number;
  eventCategory: TelemetryCategory;
  eventCode: string;
  statusCode?: number;
  durationMs?: number;
  idempotencyKey?: string | null;
}): Promise<void> {
  if (!Number.isInteger(params.organizationId) || params.organizationId <= 0) return;

  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx
      .insert(operationalTelemetryEvents)
      .values({
        organizationId: params.organizationId,
        eventCategory: params.eventCategory,
        eventCode: params.eventCode.slice(0, 80),
        statusCode: params.statusCode ?? null,
        durationMs: params.durationMs !== undefined ? Math.max(0, Math.round(params.durationMs)) : null,
        idempotencyKey: params.idempotencyKey ? params.idempotencyKey.slice(0, 140) : null,
      })
      .onConflictDoNothing();
  });
}

export async function getDistributedOrganizationMetricsSnapshot(
  organizationId: number,
  options?: { staleMinutes?: number; windowHours?: number },
): Promise<OperationalMetricsSnapshot> {
  const windowHours = Math.max(1, Math.min(720, Math.floor(options?.windowHours ?? 24)));
  const staleMinutes = Math.max(1, Math.floor(options?.staleMinutes ?? 15));
  const poolStats = getDatabasePoolStats();

  return withOrgRlsContext(organizationId, async (tx) => {
    const [telRes, aiRes, jobRes, shadowRes] = await Promise.all([
      tx.execute<{
        api_requests: number;
        api_4xx: number;
        api_5xx: number;
        api_timeouts: number;
        avg_latency_ms: number;
        p95_latency_ms: number;
        reconcile_runs: number;
        reconcile_failures: number;
        rls_42501: number;
        cross_tenant_denials: number;
        auth_failures: number;
        retention_denials: number;
      }>(sql`
        SELECT
          COUNT(*) FILTER (WHERE event_category = 'api_request')::int AS api_requests,
          COUNT(*) FILTER (WHERE event_category = 'api_request' AND status_code >= 400 AND status_code < 500)::int AS api_4xx,
          COUNT(*) FILTER (WHERE event_category = 'api_request' AND status_code >= 500)::int AS api_5xx,
          COUNT(*) FILTER (WHERE event_category = 'api_request' AND status_code IN (408, 504))::int AS api_timeouts,
          COALESCE(ROUND(AVG(duration_ms) FILTER (WHERE event_category = 'api_request')), 0)::int AS avg_latency_ms,
          COALESCE(ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE event_category = 'api_request' AND duration_ms IS NOT NULL)), 0)::int AS p95_latency_ms,
          COUNT(*) FILTER (WHERE event_category = 'reconciliation')::int AS reconcile_runs,
          COUNT(*) FILTER (WHERE event_category = 'reconciliation' AND event_code = 'RECONCILE_FAILED')::int AS reconcile_failures,
          COUNT(*) FILTER (WHERE event_category = 'security_denial' AND event_code = 'RLS_42501')::int AS rls_42501,
          COUNT(*) FILTER (WHERE event_category = 'security_denial' AND event_code = 'CROSS_TENANT_403')::int AS cross_tenant_denials,
          COUNT(*) FILTER (WHERE event_category = 'security_denial' AND event_code = 'AUTH_401')::int AS auth_failures,
          COUNT(*) FILTER (WHERE event_category = 'security_denial' AND event_code = 'RETENTION_409')::int AS retention_denials
        FROM operational_telemetry_events
        WHERE organization_id = ${organizationId}
          AND created_at >= NOW() - (${windowHours} * interval '1 hour')
      `),
      tx.execute<{
        attempts_total: number;
        success_count: number;
        failure_count: number;
        retries: number;
        timeouts: number;
        total_tokens: number;
        prompt_tokens: number;
        output_tokens: number;
        model: string | null;
      }>(sql`
        SELECT
          COUNT(*)::int AS attempts_total,
          COUNT(*) FILTER (WHERE status = 'success')::int AS success_count,
          COUNT(*) FILTER (WHERE status <> 'success')::int AS failure_count,
          COALESCE(SUM(GREATEST(attempts - 1, 0)), 0)::int AS retries,
          COUNT(*) FILTER (WHERE error_code ILIKE '%TIMEOUT%')::int AS timeouts,
          COALESCE(SUM(total_tokens), 0)::int AS total_tokens,
          COALESCE(SUM(prompt_tokens), 0)::int AS prompt_tokens,
          COALESCE(SUM(output_tokens), 0)::int AS output_tokens,
          MAX(model) AS model
        FROM ai_usage_logs
        WHERE organization_id = ${organizationId}
          AND created_at >= NOW() - (${windowHours} * interval '1 hour')
      `),
      tx.execute<{
        queue_depth: number;
        dlq_count: number;
        avg_proc_ms: number;
      }>(sql`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('queued', 'running', 'failed'))::int AS queue_depth,
          COUNT(*) FILTER (WHERE status = 'dead_letter')::int AS dlq_count,
          COALESCE(ROUND(AVG(EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000) FILTER (WHERE completed_at IS NOT NULL)), 0)::int AS avg_proc_ms
        FROM processing_jobs
        WHERE organization_id = ${organizationId}
      `),
      tx.execute<{
        committed_count: number;
        failed_count: number;
        orphan_cleaned_count: number;
        stale_count: number;
      }>(sql`
        SELECT
          COUNT(*) FILTER (WHERE upload_state IN ('committed', 'soft_deleted'))::int AS committed_count,
          COUNT(*) FILTER (WHERE upload_state = 'upload_failed')::int AS failed_count,
          COUNT(*) FILTER (WHERE upload_state = 'orphan_cleaned')::int AS orphan_cleaned_count,
          COUNT(*) FILTER (WHERE upload_state IN ('uploading', 'upload_failed') AND updated_at < NOW() - (${staleMinutes} * interval '1 minute'))::int AS stale_count
        FROM shadow_pilot_documents
        WHERE organization_id = ${organizationId}
      `),
    ]);

    const t = telRes.rows[0];
    const a = aiRes.rows[0];
    const j = jobRes.rows[0];
    const s = shadowRes.rows[0];

    const apiRequests = Number(t?.api_requests ?? 0);
    const api5xx = Number(t?.api_5xx ?? 0);
    const aiAttempts = Number(a?.attempts_total ?? 0);
    const aiSuccesses = Number(a?.success_count ?? 0);
    const estimatedCostUsd =
      aiAttempts > 0
        ? estimateAiUsageCostUsd({
            model: a?.model ?? 'gemini-3.1-flash-lite',
            promptTokens: Number(a?.prompt_tokens ?? 0),
            outputTokens: Number(a?.output_tokens ?? 0),
            totalTokens: Number(a?.total_tokens ?? 0),
          })
        : 0;

    return {
      collectedAt: new Date().toISOString(),
      api: {
        requestCount: apiRequests,
        error4xxCount: Number(t?.api_4xx ?? 0),
        error5xxCount: api5xx,
        timeoutCount: Number(t?.api_timeouts ?? 0),
        error5xxRate: apiRequests > 0 ? api5xx / apiRequests : 0,
        avgLatencyMs: Number(t?.avg_latency_ms ?? 0),
        p95LatencyMs: Number(t?.p95_latency_ms ?? 0),
      },
      ai: {
        extractionAttemptCount: aiAttempts,
        extractionSuccessCount: aiSuccesses,
        extractionFailureCount: Number(a?.failure_count ?? 0),
        successRate: aiAttempts > 0 ? aiSuccesses / aiAttempts : 1,
        retryCount: Number(a?.retries ?? 0),
        providerTimeoutCount: Number(a?.timeouts ?? 0),
        totalTokens: Number(a?.total_tokens ?? 0),
        estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
      },
      pipeline: {
        uploadSuccessCount: Number(s?.committed_count ?? 0),
        uploadFailureCount: Number(s?.failed_count ?? 0),
        reconcileRunCount: Number(t?.reconcile_runs ?? 0),
        reconcileFailureCount: Number(t?.reconcile_failures ?? 0),
        orphanCleanedTotal: Number(s?.orphan_cleaned_count ?? 0),
        staleUploadsObserved: Number(s?.stale_count ?? 0),
        queueDepth: Number(j?.queue_depth ?? 0),
        deadLetterJobsCount: Number(j?.dlq_count ?? 0),
        avgProcessingDurationMs: Number(j?.avg_proc_ms ?? 0),
      },
      security: {
        rls42501Count: Number(t?.rls_42501 ?? 0),
        crossTenantDenialCount: Number(t?.cross_tenant_denials ?? 0),
        authFailureCount: Number(t?.auth_failures ?? 0),
        retentionDenialCount: Number(t?.retention_denials ?? 0),
      },
      database: {
        poolTotalCount: poolStats.totalCount,
        poolIdleCount: poolStats.idleCount,
        poolWaitingCount: poolStats.waitingCount,
        poolMaxConnections: poolStats.maxConnections,
        poolSaturationRatio: poolStats.totalCount / Math.max(1, poolStats.maxConnections),
        lastBackupAgeMinutes: null,
        lastBackupFailed: false,
      },
    };
  });
}
