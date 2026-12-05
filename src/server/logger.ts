export type LogLevel = 'info' | 'warn' | 'error' | 'alert';

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  event: string;
  environment: string;
  service: 'distributor-ap-api';
  requestId?: string;
  correlationId?: string;
  organizationId?: number | string;
  actorUid?: string;
  operation?: string;
  route?: string;
  method?: string;
  statusCode?: number;
  resultStatus?: string;
  durationMs?: number;
  errorCode?: string;
  message?: string;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_KEY_PATTERN =
  /^(?:.*[_-])?(access_?token|refresh_?token|id_?token|auth_?token|bearer_?token|csrf_?token|session_?token|token|password|secret|authorization|apikey|api_key|cookie|credential|signed_?url|signature|x_?goog_?signature|ssn|tax_?id|bank_?account|routing_?number)$/i;

/**
 * Redacts API keys, OAuth/AI Studio tokens, Bearer credentials, V4 GCS signed URL
 * signatures, and raw SSN/bank-like tokens from log strings.
 */
export function redactSecretsInText(input: string): string {
  let out = input
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:X-Goog-Signature|X-Goog-Credential|Signature|GoogleAccessId|AWSAccessKeyId)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/\b\d{3}-\d{2}-\d{4}\b/g, '[REDACTED_SSN]');

  const activeGeminiKey = process.env.GEMINI_API_KEY;
  if (activeGeminiKey && activeGeminiKey.length >= 8 && out.includes(activeGeminiKey)) {
    out = out.split(activeGeminiKey).join('[REDACTED_API_KEY]');
  }
  const workerSecret = process.env.WORKER_SHARED_SECRET;
  if (workerSecret && workerSecret.length >= 6 && out.includes(workerSecret)) {
    out = out.split(workerSecret).join('[REDACTED_SECRET]');
  }
  return out;
}

export function sanitizeMetadata(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = redactSecretsInText(v);
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeMetadata(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function buildStructuredLogEntry(
  level: LogLevel,
  event: string,
  details?: Omit<StructuredLogEntry, 'timestamp' | 'level' | 'event' | 'service' | 'environment'>,
): StructuredLogEntry {
  const correlationId = details?.correlationId ?? details?.requestId;
  return {
    timestamp: new Date().toISOString(),
    level,
    event,
    environment: (process.env.NODE_ENV ?? 'development').trim() || 'development',
    service: 'distributor-ap-api',
    ...(details?.requestId ? { requestId: details.requestId } : {}),
    ...(correlationId ? { correlationId } : {}),
    ...(details?.organizationId !== undefined ? { organizationId: details.organizationId } : {}),
    ...(details?.actorUid ? { actorUid: details.actorUid } : {}),
    ...(details?.operation ? { operation: details.operation } : {}),
    ...(details?.route ? { route: details.route } : {}),
    ...(details?.method ? { method: details.method } : {}),
    ...(details?.statusCode !== undefined ? { statusCode: details.statusCode } : {}),
    ...(details?.resultStatus ? { resultStatus: details.resultStatus } : {}),
    ...(details?.durationMs !== undefined ? { durationMs: details.durationMs } : {}),
    ...(details?.errorCode ? { errorCode: details.errorCode } : {}),
    ...(details?.message ? { message: redactSecretsInText(details.message) } : {}),
    ...(details?.metadata ? { metadata: sanitizeMetadata(details.metadata) } : {}),
  };
}

export function logEvent(
  level: LogLevel,
  event: string,
  details?: Omit<StructuredLogEntry, 'timestamp' | 'level' | 'event' | 'service' | 'environment'>,
): void {
  if (process.env.SUPPRESS_TEST_LOGS === '1' && level === 'info') {
    return;
  }

  const entry = buildStructuredLogEntry(level, event, details);
  const line = JSON.stringify(entry);
  if (level === 'error' || level === 'alert') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
