import { assertProductionAuthConfiguration } from '../middleware/auth.ts';
import { getStorageBackend } from './storageService.ts';

export type RuntimeConfigErrorCode =
  | 'DB_CONFIG_ERROR'
  | 'PROJECT_CONFIG_ERROR';

export class RuntimeConfigError extends Error {
  readonly code: RuntimeConfigErrorCode;

  constructor(code: RuntimeConfigErrorCode, message: string) {
    super(message);
    this.name = 'RuntimeConfigError';
    this.code = code;
  }
}

const VALID_GCP_PROJECT_ID_RE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const APPROVED_GCP_PROJECTS = new Set(['distributorap-ai']);
const DISALLOWED_GCP_PROJECTS = new Set(['chrome-index-0knl3', 'float-ai-82239']);

/**
 * Validates Option A built-in PostgreSQL authentication parameters for production/staging.
 * Fails closed without interpolating SQL_PASSWORD or secret values.
 */
export function assertProductionDatabaseConfiguration(): void {
  const host = (process.env.SQL_HOST ?? '').trim();
  const dbName = (process.env.SQL_DB_NAME ?? '').trim();
  const user = (process.env.SQL_USER ?? '').trim();
  const password = (process.env.SQL_PASSWORD ?? '').trim();

  if (!host) {
    throw new RuntimeConfigError(
      'DB_CONFIG_ERROR',
      'SQL_HOST is required in staging/production (Cloud SQL Unix socket or private endpoint).',
    );
  }
  if (!dbName) {
    throw new RuntimeConfigError(
      'DB_CONFIG_ERROR',
      'SQL_DB_NAME is required in staging/production.',
    );
  }
  if (!user) {
    throw new RuntimeConfigError(
      'DB_CONFIG_ERROR',
      'SQL_USER is required in staging/production (least-privilege runtime role).',
    );
  }
  if (!password) {
    throw new RuntimeConfigError(
      'DB_CONFIG_ERROR',
      'SQL_PASSWORD is required in staging/production for built-in PostgreSQL authentication.',
    );
  }
}

/**
 * Validates GCP project consistency across deployment variables so out-of-scope projects
 * or split project references cannot slip into staging or production configuration.
 */
export function assertStagingProjectConfiguration(): void {
  const observedProjects: Array<{ source: string; projectId: string }> = [];

  const expectedGcpProject = (process.env.EXPECTED_GCP_PROJECT_ID ?? '').trim();
  if (!expectedGcpProject) {
    throw new RuntimeConfigError(
      'PROJECT_CONFIG_ERROR',
      'EXPECTED_GCP_PROJECT_ID is required in staging/production (expected: distributorap-ai).',
    );
  }
  observedProjects.push({ source: 'EXPECTED_GCP_PROJECT_ID', projectId: expectedGcpProject });

  const gcsProject = (process.env.GCS_PROJECT_ID ?? '').trim();
  if (gcsProject) {
    observedProjects.push({ source: 'GCS_PROJECT_ID', projectId: gcsProject });
  }

  const sqlHost = (process.env.SQL_HOST ?? '').trim();
  const cloudSqlMatch = /^\/cloudsql\/([a-z0-9-]+):([a-z0-9-]+):([a-z0-9-]+)$/.exec(sqlHost);
  if (sqlHost.startsWith('/cloudsql/') && !cloudSqlMatch) {
    throw new RuntimeConfigError(
      'PROJECT_CONFIG_ERROR',
      'Invalid Cloud SQL Unix socket path format in SQL_HOST.',
    );
  }
  if (cloudSqlMatch) {
    observedProjects.push({ source: 'SQL_HOST', projectId: cloudSqlMatch[1] });
  }

  const queuePath = (process.env.CLOUD_TASKS_QUEUE_PATH ?? '').trim();
  if (queuePath) {
    const queueMatch = /^projects\/([a-z0-9-]+)\/locations\/([a-z0-9-]+)\/queues\/([a-zA-Z0-9_-]+)$/.exec(
      queuePath,
    );
    if (!queueMatch) {
      throw new RuntimeConfigError(
        'PROJECT_CONFIG_ERROR',
        'Invalid CLOUD_TASKS_QUEUE_PATH format.',
      );
    }
    observedProjects.push({ source: 'CLOUD_TASKS_QUEUE_PATH', projectId: queueMatch[1] });
  }

  const handlerUrl = (process.env.CLOUD_TASKS_HANDLER_URL ?? '').trim();
  if (handlerUrl && !/^https:\/\/[^/\s]+/i.test(handlerUrl)) {
    throw new RuntimeConfigError(
      'PROJECT_CONFIG_ERROR',
      'CLOUD_TASKS_HANDLER_URL must be a valid HTTPS URL in staging/production.',
    );
  }
  const oidcEmail = (process.env.CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL ?? '').trim();
  if (oidcEmail) {
    const saMatch = /^[a-z0-9-]+@([a-z0-9-]+)\.iam\.gserviceaccount\.com$/i.exec(oidcEmail);
    if (!saMatch) {
      throw new RuntimeConfigError(
        'PROJECT_CONFIG_ERROR',
        'Invalid CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL format.',
      );
    }
    observedProjects.push({ source: 'CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL', projectId: saMatch[1] });
  }

  for (const item of observedProjects) {
    if (!VALID_GCP_PROJECT_ID_RE.test(item.projectId)) {
      throw new RuntimeConfigError(
        'PROJECT_CONFIG_ERROR',
        `Invalid GCP project identifier in ${item.source}.`,
      );
    }
    if (DISALLOWED_GCP_PROJECTS.has(item.projectId) || !APPROVED_GCP_PROJECTS.has(item.projectId)) {
      throw new RuntimeConfigError(
        'PROJECT_CONFIG_ERROR',
        `${item.source} must match an approved DistributorAP AI project (expected: distributorap-ai).`,
      );
    }
  }

  if (expectedGcpProject) {
    for (const item of observedProjects) {
      if (item.projectId !== expectedGcpProject) {
        throw new RuntimeConfigError(
          'PROJECT_CONFIG_ERROR',
          `Project mismatch: ${item.source} does not match EXPECTED_GCP_PROJECT_ID.`,
        );
      }
    }
  } else if (observedProjects.length > 1) {
    const distinct = new Set(observedProjects.map((x) => x.projectId));
    if (distinct.size > 1) {
      throw new RuntimeConfigError(
        'PROJECT_CONFIG_ERROR',
        'Conflicting GCP project IDs configured across Cloud SQL, GCS, or Cloud Tasks settings.',
      );
    }
  }
}

/**
 * Full fail-closed production startup gate: validates GCS storage, Firebase auth project,
 * Cloud SQL built-in auth config, and GCP project consistency prior to listening.
 */
export function assertProductionRuntimeConfiguration() {
  const storage = getStorageBackend();
  if (process.env.NODE_ENV === 'production') {
    assertProductionAuthConfiguration();
    assertProductionDatabaseConfiguration();
    assertStagingProjectConfiguration();
  }
  return storage;
}
