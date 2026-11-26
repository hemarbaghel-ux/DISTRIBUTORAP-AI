export type LogLevel = 'info' | 'warn' | 'error' | 'alert';

export interface StructuredLogEntry {
  timestamp: string;
  level: LogLevel;
  event: string;
  service: 'distributor-ap-api';
  requestId?: string;
  organizationId?: number | string;
  actorUid?: string;
  route?: string;
  method?: string;
  statusCode?: number;
  durationMs?: number;
  errorCode?: string;
  message?: string;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_KEYS = /token|password|secret|authorization|apikey|api_key|cookie|credential/i;

function sanitizeMetadata(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEYS.test(k)) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeMetadata(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function logEvent(
  level: LogLevel,
  event: string,
  details?: Omit<StructuredLogEntry, 'timestamp' | 'level' | 'event' | 'service'>,
): void {
  if (process.env.SUPPRESS_TEST_LOGS === '1' && level === 'info') {
    return;
  }

  const entry: StructuredLogEntry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    service: 'distributor-ap-api',
    ...(details?.requestId ? { requestId: details.requestId } : {}),
    ...(details?.organizationId !== undefined ? { organizationId: details.organizationId } : {}),
    ...(details?.actorUid ? { actorUid: details.actorUid } : {}),
    ...(details?.route ? { route: details.route } : {}),
    ...(details?.method ? { method: details.method } : {}),
    ...(details?.statusCode !== undefined ? { statusCode: details.statusCode } : {}),
    ...(details?.durationMs !== undefined ? { durationMs: details.durationMs } : {}),
    ...(details?.errorCode ? { errorCode: details.errorCode } : {}),
    ...(details?.message ? { message: details.message } : {}),
    ...(details?.metadata ? { metadata: sanitizeMetadata(details.metadata) } : {}),
  };

  const line = JSON.stringify(entry);
  if (level === 'error' || level === 'alert') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
