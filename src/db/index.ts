import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';
import { logEvent } from '../server/logger.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 15_000,
    });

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
  pool: { totalCount: number; idleCount: number; waitingCount: number };
  error?: string;
}> {
  const startedAt = Date.now();
  try {
    await db.execute(sql`SELECT 1 AS ok`);
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      pool: {
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
      },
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
      pool: {
        totalCount: pool.totalCount,
        idleCount: pool.idleCount,
        waitingCount: pool.waitingCount,
      },
      error: msg,
    };
  }
}
