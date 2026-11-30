/**
 * Phase 4.8A.3 Section 10 — Definitive Staging Target Restoration & Fail-Closed Configuration Tests
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import type { DecodedIdToken } from 'firebase-admin/auth';
import {
  assertProductionAuthConfiguration,
  AuthVerificationError,
  createAuthMiddleware,
} from '../middleware/auth.ts';
import {
  assertProductionDatabaseConfiguration,
  assertProductionRuntimeConfiguration,
  assertStagingProjectConfiguration,
  RuntimeConfigError,
} from '../server/runtimeConfigValidation.ts';
import {
  GcsStorageBackend,
  setStorageBackendForTesting,
  StorageError,
} from '../server/storageService.ts';

const ENV_KEYS = [
  'NODE_ENV',
  'FIREBASE_PROJECT_ID',
  'EXPECTED_GCP_PROJECT_ID',
  'GCS_BUCKET_NAME',
  'GCS_BUCKET_LOCATION',
  'GCS_PROJECT_ID',
  'STORAGE_BACKEND',
  'ALLOW_LOCAL_STORAGE_FALLBACK',
  'SQL_HOST',
  'SQL_DB_NAME',
  'SQL_USER',
  'SQL_PASSWORD',
  'CLOUD_TASKS_QUEUE_PATH',
] as const;

function withEnv(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>, fn: () => void | Promise<void>) {
  const prev: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) {
    prev[k] = process.env[k];
    delete process.env[k];
  }
  setStorageBackendForTesting(null);
  const restore = () => {
    setStorageBackendForTesting(null);
    for (const k of ENV_KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
  try {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) process.env[k] = v;
    }
    const res = fn();
    if (res && typeof (res as Promise<void>).then === 'function') {
      return (res as Promise<void>).finally(restore);
    }
    restore();
    return;
  } catch (err) {
    restore();
    throw err;
  }
}

const VALID_DISTRIBUTORAP_PROD_ENV: Partial<Record<(typeof ENV_KEYS)[number], string>> = {
  NODE_ENV: 'production',
  EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
  FIREBASE_PROJECT_ID: 'distributorap-ai',
  STORAGE_BACKEND: 'gcs',
  ALLOW_LOCAL_STORAGE_FALLBACK: 'false',
  GCS_BUCKET_NAME: 'distributorap-staging-docs-1040942213871',
  GCS_BUCKET_LOCATION: 'asia-southeast1',
  GCS_PROJECT_ID: 'distributorap-ai',
  SQL_HOST: '/cloudsql/distributorap-ai:asia-southeast1:distributorap-staging-pg18',
  SQL_DB_NAME: 'distributorap_staging',
  SQL_USER: 'ai_studio_app_user',
  SQL_PASSWORD: 'valid-staging-password',
  CLOUD_TASKS_QUEUE_PATH: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs',
};

test('Phase 4.8A.3 (1): distributorap-ai is accepted as the approved staging target', () => {
  withEnv(VALID_DISTRIBUTORAP_PROD_ENV, () => {
    assert.equal(assertProductionAuthConfiguration(), 'distributorap-ai');
    assert.doesNotThrow(() => assertProductionDatabaseConfiguration());
    assert.doesNotThrow(() => assertStagingProjectConfiguration());
    const backend = assertProductionRuntimeConfiguration();
    assert.ok(backend instanceof GcsStorageBackend);
    assert.equal(backend.bucketName, 'distributorap-staging-docs-1040942213871');
  });
});

test('Phase 4.8A.3 (2 & 3): chrome-index-0knl3 and float-ai-82239 are rejected as staging targets', () => {
  for (const rejected of ['chrome-index-0knl3', 'float-ai-82239'] as const) {
    withEnv(
      {
        ...VALID_DISTRIBUTORAP_PROD_ENV,
        EXPECTED_GCP_PROJECT_ID: rejected,
        FIREBASE_PROJECT_ID: rejected,
        GCS_PROJECT_ID: rejected,
        SQL_HOST: `/cloudsql/${rejected}:asia-southeast1:distributorap-staging-pg18`,
        CLOUD_TASKS_QUEUE_PATH: `projects/${rejected}/locations/asia-southeast1/queues/distributorap-staging-jobs`,
      },
      () => {
        assert.throws(
          () => assertProductionAuthConfiguration(),
          (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
        );
        assert.throws(
          () => assertStagingProjectConfiguration(),
          (err: unknown) => err instanceof RuntimeConfigError && err.code === 'PROJECT_CONFIG_ERROR',
        );
        assert.throws(
          () => assertProductionRuntimeConfiguration(),
          (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
        );
      },
    );
  }
});

test('Phase 4.8A.3 (4 & 5): Missing or arbitrary unapproved project configuration fails closed in production', () => {
  // Missing EXPECTED_GCP_PROJECT_ID fails closed
  withEnv(
    {
      ...VALID_DISTRIBUTORAP_PROD_ENV,
      EXPECTED_GCP_PROJECT_ID: '',
    },
    () => {
      assert.throws(
        () => assertStagingProjectConfiguration(),
        (err: unknown) => err instanceof RuntimeConfigError && err.code === 'PROJECT_CONFIG_ERROR',
      );
      assert.throws(
        () => assertProductionRuntimeConfiguration(),
        (err: unknown) => err instanceof RuntimeConfigError && err.code === 'PROJECT_CONFIG_ERROR',
      );
    },
  );

  // Arbitrary valid-format non-approved project fails closed even if internally consistent
  withEnv(
    {
      ...VALID_DISTRIBUTORAP_PROD_ENV,
      EXPECTED_GCP_PROJECT_ID: 'some-unapproved-proj',
      FIREBASE_PROJECT_ID: 'some-unapproved-proj',
      GCS_PROJECT_ID: 'some-unapproved-proj',
      SQL_HOST: '/cloudsql/some-unapproved-proj:asia-southeast1:pg18',
      CLOUD_TASKS_QUEUE_PATH: 'projects/some-unapproved-proj/locations/asia-southeast1/queues/q1',
    },
    () => {
      assert.throws(
        () => assertProductionAuthConfiguration(),
        (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
      );
      assert.throws(
        () => assertStagingProjectConfiguration(),
        (err: unknown) => err instanceof RuntimeConfigError && err.code === 'PROJECT_CONFIG_ERROR',
      );
    },
  );
});

test('Phase 4.8A.3 (6 & 7): Missing Firebase config fails closed and iss/aud mismatches are rejected', async () => {
  withEnv({ ...VALID_DISTRIBUTORAP_PROD_ENV, FIREBASE_PROJECT_ID: '' }, () => {
    assert.throws(
      () => assertProductionAuthConfiguration(),
      (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
    );
  });

  await withEnv(VALID_DISTRIBUTORAP_PROD_ENV, async () => {
    const validToken: DecodedIdToken = {
      uid: 'uid-staging-1',
      aud: 'distributorap-ai',
      iss: 'https://securetoken.google.com/distributorap-ai',
      sub: 'uid-staging-1',
      auth_time: Math.floor(Date.now() / 1000) - 30,
      iat: Math.floor(Date.now() / 1000) - 30,
      exp: Math.floor(Date.now() / 1000) + 3600,
      firebase: { identities: {}, sign_in_provider: 'password' },
    };

    const call = async (tok: DecodedIdToken) => {
      const app = express();
      app.get('/verify', createAuthMiddleware(async () => tok), (_req, res) => res.json({ ok: true }));
      const server = http.createServer(app);
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      try {
        const port = (server.address() as AddressInfo).port;
        const resp = await fetch(`http://127.0.0.1:${port}/verify`, {
          headers: { Authorization: 'Bearer jwt' },
        });
        return { status: resp.status, body: (await resp.json()) as { code?: string } };
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    };

    assert.equal((await call(validToken)).status, 200);
    const badIss = await call({ ...validToken, iss: 'https://securetoken.google.com/chrome-index-0knl3' });
    assert.equal(badIss.status, 401);
    assert.equal(badIss.body.code, 'TOKEN_INVALID_ISSUER');
    const badAud = await call({ ...validToken, aud: 'float-ai-82239' });
    assert.equal(badAud.status, 401);
    assert.equal(badAud.body.code, 'TOKEN_INVALID_AUDIENCE');
  });
});

test('Phase 4.8A.3 (8, 9 & 10): Missing database config, missing GCS config, and prod local fallback are rejected', () => {
  for (const missingDbKey of ['SQL_HOST', 'SQL_DB_NAME', 'SQL_USER', 'SQL_PASSWORD'] as const) {
    withEnv({ ...VALID_DISTRIBUTORAP_PROD_ENV, [missingDbKey]: '' }, () => {
      assert.throws(
        () => assertProductionRuntimeConfiguration(),
        (err: unknown) => err instanceof RuntimeConfigError && err.code === 'DB_CONFIG_ERROR',
      );
    });
  }

  withEnv({ ...VALID_DISTRIBUTORAP_PROD_ENV, GCS_BUCKET_NAME: '' }, () => {
    assert.throws(
      () => assertProductionRuntimeConfiguration(),
      (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
    );
  });

  withEnv(
    {
      ...VALID_DISTRIBUTORAP_PROD_ENV,
      STORAGE_BACKEND: 'local',
      ALLOW_LOCAL_STORAGE_FALLBACK: 'true',
    },
    () => {
      assert.throws(
        () => assertProductionRuntimeConfiguration(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
      );
    },
  );
});
