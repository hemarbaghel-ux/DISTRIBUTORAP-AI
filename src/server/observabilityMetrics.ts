/**
 * Phase 4.7 Workstream D — Production Observability Metrics & Local Alert Evaluation
 *
 * Aggregates aggregate-only (non-PII, non-tenant-leaking) counters for:
 *  - API request counts, 5xx rates, latency percentiles, timeouts
 *  - AI extraction success/failure, retries, provider timeouts, token/cost totals
 *  - Document pipeline upload success/failures, orphans, queue depth, DLQ, reconciliation failures
 *  - Security denials (RLS 42501, cross-tenant 403, auth 401, retention locks 409)
 *
 * Includes a deterministic local alert rule evaluator matching GCP Cloud Monitoring policies.
 */

export interface OperationalMetricsSnapshot {
  collectedAt: string;
  api: {
    requestCount: number;
    error4xxCount: number;
    error5xxCount: number;
    timeoutCount: number;
    error5xxRate: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
  };
  ai: {
    extractionAttemptCount: number;
    extractionSuccessCount: number;
    extractionFailureCount: number;
    successRate: number;
    retryCount: number;
    providerTimeoutCount: number;
    totalTokens: number;
    estimatedCostUsd: number;
  };
  pipeline: {
    uploadSuccessCount: number;
    uploadFailureCount: number;
    reconcileRunCount: number;
    reconcileFailureCount: number;
    orphanCleanedTotal: number;
    staleUploadsObserved: number;
    queueDepth: number;
    deadLetterJobsCount: number;
    avgProcessingDurationMs: number;
  };
  security: {
    rls42501Count: number;
    crossTenantDenialCount: number;
    authFailureCount: number;
    retentionDenialCount: number;
  };
  database: {
    poolTotalCount: number;
    poolIdleCount: number;
    poolWaitingCount: number;
    poolMaxConnections: number;
    poolSaturationRatio: number;
    lastBackupAgeMinutes: number | null;
    lastBackupFailed: boolean;
  };
}

export interface AlertEvaluationResult {
  alertId: string;
  severity: 'critical' | 'high' | 'warning';
  firing: boolean;
  summary: string;
  observedValue: number | string;
  threshold: number | string;
}

class OperationalMetricsRegistry {
  private apiRequests = 0;
  private api4xx = 0;
  private api5xx = 0;
  private apiTimeouts = 0;
  private apiLatencies: number[] = [];

  private aiAttempts = 0;
  private aiSuccesses = 0;
  private aiFailures = 0;
  private aiRetries = 0;
  private aiTimeouts = 0;
  private aiTokens = 0;
  private aiCostUsd = 0;

  private uploadSuccess = 0;
  private uploadFailure = 0;
  private reconcileRuns = 0;
  private reconcileFailures = 0;
  private orphansCleaned = 0;
  private processingDurations: number[] = [];

  private rls42501 = 0;
  private crossTenantDenials = 0;
  private authFailures = 0;
  private retentionDenials = 0;

  recordApiRequest(statusCode: number, durationMs: number, timedOut = false): void {
    this.apiRequests += 1;
    if (statusCode >= 500) this.api5xx += 1;
    else if (statusCode >= 400) this.api4xx += 1;
    if (timedOut || statusCode === 504 || statusCode === 408) this.apiTimeouts += 1;
    this.apiLatencies.push(Math.max(0, durationMs));
    if (this.apiLatencies.length > 500) this.apiLatencies.shift();
  }

  recordAiExtraction(params: {
    success: boolean;
    attempts: number;
    timedOut?: boolean;
    totalTokens?: number;
    estimatedCostUsd?: number;
  }): void {
    this.aiAttempts += 1;
    if (params.success) this.aiSuccesses += 1;
    else this.aiFailures += 1;
    this.aiRetries += Math.max(0, params.attempts - 1);
    if (params.timedOut) this.aiTimeouts += 1;
    this.aiTokens += Math.max(0, params.totalTokens ?? 0);
    this.aiCostUsd += Math.max(0, params.estimatedCostUsd ?? 0);
  }

  recordUploadOutcome(success: boolean): void {
    if (success) this.uploadSuccess += 1;
    else this.uploadFailure += 1;
  }

  recordReconciliation(params: { success: boolean; cleanedCount?: number }): void {
    this.reconcileRuns += 1;
    if (!params.success) this.reconcileFailures += 1;
    this.orphansCleaned += Math.max(0, params.cleanedCount ?? 0);
  }

  recordJobDuration(durationMs: number): void {
    this.processingDurations.push(Math.max(0, durationMs));
    if (this.processingDurations.length > 200) this.processingDurations.shift();
  }

  recordSecurityDenial(kind: 'rls_42501' | 'cross_tenant' | 'auth' | 'retention'): void {
    if (kind === 'rls_42501') this.rls42501 += 1;
    else if (kind === 'cross_tenant') this.crossTenantDenials += 1;
    else if (kind === 'auth') this.authFailures += 1;
    else this.retentionDenials += 1;
  }

  snapshot(external?: {
    queueDepth?: number;
    deadLetterJobsCount?: number;
    staleUploadsObserved?: number;
    poolTotalCount?: number;
    poolIdleCount?: number;
    poolWaitingCount?: number;
    poolMaxConnections?: number;
    lastBackupAgeMinutes?: number | null;
    lastBackupFailed?: boolean;
  }): OperationalMetricsSnapshot {
    const sorted = [...this.apiLatencies].sort((a, b) => a - b);
    const avgLatencyMs =
      sorted.length > 0 ? Math.round(sorted.reduce((s, v) => s + v, 0) / sorted.length) : 0;
    const p95Idx = sorted.length > 0 ? Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95)) : 0;
    const avgProcMs =
      this.processingDurations.length > 0
        ? Math.round(
            this.processingDurations.reduce((s, v) => s + v, 0) / this.processingDurations.length,
          )
        : 0;
    const poolTotal = external?.poolTotalCount ?? 0;
    const poolMax = Math.max(1, external?.poolMaxConnections ?? 15);

    return {
      collectedAt: new Date().toISOString(),
      api: {
        requestCount: this.apiRequests,
        error4xxCount: this.api4xx,
        error5xxCount: this.api5xx,
        timeoutCount: this.apiTimeouts,
        error5xxRate: this.apiRequests > 0 ? this.api5xx / this.apiRequests : 0,
        avgLatencyMs,
        p95LatencyMs: sorted[p95Idx] ?? 0,
      },
      ai: {
        extractionAttemptCount: this.aiAttempts,
        extractionSuccessCount: this.aiSuccesses,
        extractionFailureCount: this.aiFailures,
        successRate: this.aiAttempts > 0 ? this.aiSuccesses / this.aiAttempts : 1,
        retryCount: this.aiRetries,
        providerTimeoutCount: this.aiTimeouts,
        totalTokens: this.aiTokens,
        estimatedCostUsd: Number(this.aiCostUsd.toFixed(6)),
      },
      pipeline: {
        uploadSuccessCount: this.uploadSuccess,
        uploadFailureCount: this.uploadFailure,
        reconcileRunCount: this.reconcileRuns,
        reconcileFailureCount: this.reconcileFailures,
        orphanCleanedTotal: this.orphansCleaned,
        staleUploadsObserved: external?.staleUploadsObserved ?? 0,
        queueDepth: external?.queueDepth ?? 0,
        deadLetterJobsCount: external?.deadLetterJobsCount ?? 0,
        avgProcessingDurationMs: avgProcMs,
      },
      security: {
        rls42501Count: this.rls42501,
        crossTenantDenialCount: this.crossTenantDenials,
        authFailureCount: this.authFailures,
        retentionDenialCount: this.retentionDenials,
      },
      database: {
        poolTotalCount: poolTotal,
        poolIdleCount: external?.poolIdleCount ?? 0,
        poolWaitingCount: external?.poolWaitingCount ?? 0,
        poolMaxConnections: poolMax,
        poolSaturationRatio: poolTotal / poolMax,
        lastBackupAgeMinutes: external?.lastBackupAgeMinutes ?? null,
        lastBackupFailed: Boolean(external?.lastBackupFailed),
      },
    };
  }

  resetForTesting(): void {
    this.apiRequests = 0;
    this.api4xx = 0;
    this.api5xx = 0;
    this.apiTimeouts = 0;
    this.apiLatencies = [];
    this.aiAttempts = 0;
    this.aiSuccesses = 0;
    this.aiFailures = 0;
    this.aiRetries = 0;
    this.aiTimeouts = 0;
    this.aiTokens = 0;
    this.aiCostUsd = 0;
    this.uploadSuccess = 0;
    this.uploadFailure = 0;
    this.reconcileRuns = 0;
    this.reconcileFailures = 0;
    this.orphansCleaned = 0;
    this.processingDurations = [];
    this.rls42501 = 0;
    this.crossTenantDenials = 0;
    this.authFailures = 0;
    this.retentionDenials = 0;
  }
}

export const metricsCollector = new OperationalMetricsRegistry();

/**
 * Evaluates all 9 Workstream D3 alert policies locally against a live metrics snapshot.
 */
export function evaluateOperationalAlerts(snapshot: OperationalMetricsSnapshot): AlertEvaluationResult[] {
  const aiFailureRate =
    snapshot.ai.extractionAttemptCount > 0
      ? snapshot.ai.extractionFailureCount / snapshot.ai.extractionAttemptCount
      : 0;

  return [
    {
      alertId: 'REPEATED_PG_RLS_42501',
      severity: 'critical',
      firing: snapshot.security.rls42501Count >= 2,
      summary: 'Repeated PostgreSQL 42501 RLS policy violations indicate cross-tenant write/query probing or missing tenant context.',
      observedValue: snapshot.security.rls42501Count,
      threshold: '>= 2',
    },
    {
      alertId: 'HIGH_API_5XX_RATE',
      severity: 'critical',
      firing: snapshot.api.requestCount >= 10 && snapshot.api.error5xxRate > 0.05,
      summary: 'HTTP 5xx error rate exceeds 5% threshold.',
      observedValue: Number(snapshot.api.error5xxRate.toFixed(4)),
      threshold: '> 0.05',
    },
    {
      alertId: 'ELEVATED_AI_PROVIDER_FAILURES',
      severity: 'high',
      firing: snapshot.ai.extractionAttemptCount >= 5 && aiFailureRate > 0.15,
      summary: 'Gemini extraction failure rate exceeds 15% over recent attempts.',
      observedValue: Number(aiFailureRate.toFixed(4)),
      threshold: '> 0.15',
    },
    {
      alertId: 'STALE_UPLOADS_DETECTED',
      severity: 'high',
      firing: snapshot.pipeline.staleUploadsObserved > 0,
      summary: 'Shadow Pilot documents stuck in uploading/upload_failed past stale threshold.',
      observedValue: snapshot.pipeline.staleUploadsObserved,
      threshold: '> 0',
    },
    {
      alertId: 'PROCESSING_QUEUE_BACKLOG',
      severity: 'warning',
      firing: snapshot.pipeline.queueDepth > 50 || snapshot.pipeline.deadLetterJobsCount > 0,
      summary: 'Async document queue depth exceeds 50 jobs or dead-letter jobs require operator triage.',
      observedValue: `queue=${snapshot.pipeline.queueDepth}, dlq=${snapshot.pipeline.deadLetterJobsCount}`,
      threshold: 'queue > 50 OR dlq > 0',
    },
    {
      alertId: 'RECONCILIATION_FAILURES',
      severity: 'high',
      firing: snapshot.pipeline.reconcileFailureCount > 0,
      summary: 'One or more orphan/upload reconciliation runs failed.',
      observedValue: snapshot.pipeline.reconcileFailureCount,
      threshold: '> 0',
    },
    {
      alertId: 'BACKUP_OVERDUE_OR_FAILED',
      severity: 'critical',
      firing:
        snapshot.database.lastBackupFailed ||
        (snapshot.database.lastBackupAgeMinutes !== null && snapshot.database.lastBackupAgeMinutes > 1500),
      summary: 'Cloud SQL backup failed or backup age exceeds 25 hours.',
      observedValue: snapshot.database.lastBackupFailed
        ? 'failed'
        : `${snapshot.database.lastBackupAgeMinutes ?? 'unverified'}m`,
      threshold: '<= 1500m & healthy',
    },
    {
      alertId: 'DB_POOL_EXHAUSTION',
      severity: 'critical',
      firing: snapshot.database.poolWaitingCount > 0 || snapshot.database.poolSaturationRatio >= 0.85,
      summary: 'PostgreSQL connection pool has waiting callers or >= 85% saturation.',
      observedValue: `waiting=${snapshot.database.poolWaitingCount}, sat=${snapshot.database.poolSaturationRatio.toFixed(2)}`,
      threshold: 'waiting > 0 OR sat >= 0.85',
    },
    {
      alertId: 'ABNORMAL_CROSS_TENANT_DENIALS',
      severity: 'high',
      firing: snapshot.security.crossTenantDenialCount >= 5,
      summary: 'Elevated cross-tenant access denials (HTTP 403 / storage prefix rejections).',
      observedValue: snapshot.security.crossTenantDenialCount,
      threshold: '>= 5',
    },
  ];
}
