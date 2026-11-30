import fs from 'node:fs';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, PoolConfig } from 'pg';
import * as schema from './schema.ts';
import { logEvent } from '../server/logger.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export function buildDatabasePoolConfig(): PoolConfig {
  const sslMode = (process.env.SQL_SSL_MODE ?? 'disable').trim().toLowerCase();
  const sslCaPath = (process.env.SQL_SSL_CA_PATH ?? '').trim();

  let ssl: PoolConfig['ssl'] = undefined;
  if (sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full') {
    ssl = {
      rejectUnauthorized: sslMode === 'verify-ca' || sslMode === 'verify-full',
      ...(sslCaPath ? { ca: fs.readFileSync(sslCaPath, 'utf8') } : {}),
    };
  }

  const statementTimeoutMs = Number(process.env.SQL_STATEMENT_TIMEOUT_MS || 30_000);
  const idleInTxTimeoutMs = Number(process.env.SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS || 60_000);
  const optionsParts: string[] = ['-c timezone=UTC'];
  if (Number.isFinite(statementTimeoutMs) && statementTimeoutMs > 0) {
    optionsParts.push(`-c statement_timeout=${Math.floor(statementTimeoutMs)}`);
  }
  if (Number.isFinite(idleInTxTimeoutMs) && idleInTxTimeoutMs > 0) {
    optionsParts.push(`-c idle_in_transaction_session_timeout=${Math.floor(idleInTxTimeoutMs)}`);
  }

  return {
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    user: process.env.SQL_USER,
    password: process.env.SQL_PASSWORD,
    database: process.env.SQL_DB_NAME,
    max: Math.max(1, Number(process.env.SQL_POOL_MAX || 15)),
    idleTimeoutMillis: Math.max(1000, Number(process.env.SQL_IDLE_TIMEOUT_MS || 30_000)),
    connectionTimeoutMillis: Math.max(
      1000,
      Number(process.env.SQL_CONNECTION_TIMEOUT_MS || 15_000),
    ),
    query_timeout: Math.max(1000, Number(process.env.SQL_QUERY_TIMEOUT_MS || 30_000)),
    ...(ssl ? { ssl } : {}),
    ...(optionsParts.length > 0 ? { options: optionsParts.join(' ') } : {}),
  };
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool(buildDatabasePoolConfig());

    global._postgresPool.on('error', (err) => {
      logEvent('alert', 'postgres_pool_idle_error', {
        errorCode: (err as { code?: string })?.code ?? 'PG_POOL_ERROR',
        message: err.message,
      });
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });

export type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export function getDatabasePoolStats(): {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  maxConnections: number;
} {
  return {
    totalCount: pool.totalCount,
    idleCount: pool.idleCount,
    waitingCount: pool.waitingCount,
    maxConnections: Math.max(1, Number(process.env.SQL_POOL_MAX || 15)),
  };
}

export async function closeDatabasePool(): Promise<void> {
  if (global._postgresPool) {
    await global._postgresPool.end();
    global._postgresPool = undefined;
  }
}

/**
 * Executes all organization-scoped queries inside a PostgreSQL transaction with
 * transaction-local `app.current_org_id` configured via `set_config(..., true)`.
 *
 * PostgreSQL Row-Level Security (RLS) policies on every tenant table enforce that
 * `organization_id = NULLIF(current_setting('app.current_org_id', true), '')::integer`,
 * providing database-engine-level cross-tenant isolation even if a WHERE clause is omitted.
 */
export async function withOrgRlsContext<T>(
  organizationId: number,
  fn: (tx: DbTransaction) => Promise<T>,
): Promise<T> {
  if (!Number.isInteger(organizationId) || organizationId <= 0) {
    throw new Error('Invalid organization ID for RLS context.');
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_org_id', ${String(organizationId)}, true)`);
    return fn(tx);
  });
}

export async function checkDatabaseHealth(): Promise<{
  ok: boolean;
  latencyMs: number;
  pool: { totalCount: number; idleCount: number; waitingCount: number; maxConnections: number };
  error?: string;
}> {
  const startedAt = Date.now();
  try {
    await db.execute(sql`SELECT 1 AS ok`);
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      pool: getDatabasePoolStats(),
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Database connectivity check failed';
    logEvent('alert', 'database_health_check_failed', {
      durationMs: Date.now() - startedAt,
      message: msg,
    });
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      pool: getDatabasePoolStats(),
      error: msg,
    };
  }
}
