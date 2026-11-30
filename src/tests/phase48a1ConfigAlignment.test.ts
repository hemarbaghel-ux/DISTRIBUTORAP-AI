/**
 * Phase 4.8A.1 Section 10 — Firebase Project Alignment, Cloud SQL Auth, Staging Project & GCS Guards
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import {
  assertFirebaseTokenClaims,
  assertProductionAuthConfiguration,
  AuthVerificationError,
  createAuthMiddleware,
  getExpectedFirebaseProjectId,
} from '../middleware/auth.ts';
import { createApp } from '../server/createApp.ts';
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
    const result = fn();
    if (result && typeof (result as Promise<void>).then === 'function') {
      return (result as Promise<void>).finally(restore);
    }
    restore();
    return;
  } catch (err) {
    restore();
    throw err;
  }
}

test('Section 10.1: Missing FIREBASE_PROJECT_ID in production never falls back to legacy applet config and fails closed', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      GCS_BUCKET_NAME: 'distributorap-staging-docs-1040942213871',
      STORAGE_BACKEND: 'gcs',
      ALLOW_LOCAL_STORAGE_FALLBACK: 'false',
    },
    () => {
      assert.equal(getExpectedFirebaseProjectId(), '');
      assert.throws(
        () => assertProductionAuthConfiguration(),
        (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
      );
      assert.throws(
        () =>
          assertFirebaseTokenClaims({
            uid: 'u1',
            aud: 'chrome-index-0knl3',
            iss: 'https://securetoken.google.com/chrome-index-0knl3',
            exp: Math.floor(Date.now() / 1000) + 600,
          } as DecodedIdToken),
        (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
      );
      assert.throws(
        () => createApp(),
        (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
      );
    },
  );
});

test('Section 10.2: Incorrect or out-of-scope FIREBASE_PROJECT_ID is rejected cleanly', () => {
  for (const badId of ['chrome-index-0knl3', 'float-ai-82239', 'BadCapsProject', 'ab']) {
    withEnv(
      { NODE_ENV: 'production', FIREBASE_PROJECT_ID: badId },
      () => {
        assert.throws(
          () => assertProductionAuthConfiguration(),
          (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
        );
      },
    );
  }

  withEnv(
    {
      NODE_ENV: 'production',
      FIREBASE_PROJECT_ID: 'other-valid-proj',
      EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
    },
    () => {
      assert.throws(
        () => assertProductionAuthConfiguration(),
        (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
      );
    },
  );
});

test('Section 10.3: Token issuer and audience mismatch rejected cleanly against distributorap-ai', async () => {
  await withEnv(
    { NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'distributorap-ai' },
    async () => {
      const baseClaims: DecodedIdToken = {
        uid: 'u-distributorap',
        email: 'ops@distributorap.local',
        aud: 'distributorap-ai',
        iss: 'https://securetoken.google.com/distributorap-ai',
        sub: 'u-distributorap',
        auth_time: Math.floor(Date.now() / 1000) - 60,
        iat: Math.floor(Date.now() / 1000) - 60,
        exp: Math.floor(Date.now() / 1000) + 3600,
        firebase: { identities: {}, sign_in_provider: 'password' },
      };

      const callWithClaims = async (tok: DecodedIdToken) => {
        const app = express();
        app.get('/t', createAuthMiddleware(async () => tok), (_req, res) => res.json({ ok: true }));
        const srv = http.createServer(app);
        await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
        try {
          const port = (srv.address() as AddressInfo).port;
          const res = await fetch(`http://127.0.0.1:${port}/t`, {
            headers: { Authorization: 'Bearer jwt' },
          });
          return { status: res.status, body: (await res.json()) as { code?: string } };
        } finally {
          await new Promise<void>((r) => srv.close(() => r()));
        }
      };

      const okRes = await callWithClaims(baseClaims);
      assert.equal(okRes.status, 200);

      const badIss = await callWithClaims({
        ...baseClaims,
        iss: 'https://securetoken.google.com/chrome-index-0knl3',
      });
      assert.equal(badIss.status, 401);
      assert.equal(badIss.body.code, 'TOKEN_INVALID_ISSUER');

      const badAud = await callWithClaims({
        ...baseClaims,
        aud: 'chrome-index-0knl3',
      });
      assert.equal(badAud.status, 401);
      assert.equal(badAud.body.code, 'TOKEN_INVALID_AUDIENCE');
    },
  );
});

test('Section 10.4: Missing Cloud SQL authentication configuration fails closed without leaking SQL_PASSWORD', () => {
  const sentinelSecret = 'SentinelSqlPassword#48A1!';
  for (const omitKey of ['SQL_HOST', 'SQL_DB_NAME', 'SQL_USER', 'SQL_PASSWORD'] as const) {
    withEnv(
      {
        NODE_ENV: 'production',
        SQL_HOST: '/cloudsql/distributorap-ai:asia-southeast1:distributorap-staging-pg18',
        SQL_DB_NAME: 'distributorap_staging',
        SQL_USER: 'ai_studio_app_user',
        SQL_PASSWORD: sentinelSecret,
        [omitKey]: '',
      },
      () => {
        let msg = '';
        assert.throws(
          () => assertProductionDatabaseConfiguration(),
          (err: unknown) => {
            msg = err instanceof Error ? err.message : String(err);
            return err instanceof RuntimeConfigError && err.code === 'DB_CONFIG_ERROR';
          },
        );
        assert.equal(msg.includes(sentinelSecret), false);
      },
    );
  }
});

test('Section 10.5: Invalid or inconsistent staging GCP project configuration fails closed', () => {
  const badProjectConfigs: Array<Partial<Record<(typeof ENV_KEYS)[number], string>>> = [
    {
      NODE_ENV: 'production',
      EXPECTED_GCP_PROJECT_ID: 'chrome-index-0knl3',
    },
    {
      NODE_ENV: 'production',
      EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
      GCS_PROJECT_ID: 'float-ai-82239',
    },
    {
      NODE_ENV: 'production',
      EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
      SQL_HOST: '/cloudsql/chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09',
    },
    {
      NODE_ENV: 'production',
      SQL_HOST: '/cloudsql/invalid-socket-format',
    },
    {
      NODE_ENV: 'production',
      EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
      CLOUD_TASKS_QUEUE_PATH: 'projects/other-proj/locations/asia-southeast1/queues/q1',
    },
  ];

  for (const cfg of badProjectConfigs) {
    withEnv(cfg, () => {
      assert.throws(
        () => assertStagingProjectConfiguration(),
        (err: unknown) => err instanceof RuntimeConfigError && err.code === 'PROJECT_CONFIG_ERROR',
      );
    });
  }
});

test('Section 10.6 & 10.7: Missing GCS or local fallback fails closed while valid distributorap-ai production config passes', () => {
  withEnv(
    {
      NODE_ENV: 'production',
      FIREBASE_PROJECT_ID: 'distributorap-ai',
      EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
      ALLOW_LOCAL_STORAGE_FALLBACK: 'true',
    },
    () => {
      assert.throws(
        () => assertProductionRuntimeConfiguration(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
      );
    },
  );

  withEnv(
    {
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
      SQL_PASSWORD: 'valid-nonempty-staging-password',
      CLOUD_TASKS_QUEUE_PATH: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs',
    },
    () => {
      const backend = assertProductionRuntimeConfiguration();
      assert.ok(backend instanceof GcsStorageBackend);
      assert.equal(backend.bucketName, 'distributorap-staging-docs-1040942213871');
    },
  );

  // Verify real server.ts aborts when FIREBASE_PROJECT_ID is omitted even if GCS_BUCKET_NAME is set
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: process.cwd(),
    shell: false,
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: '0',
      STORAGE_BACKEND: 'gcs',
      ALLOW_LOCAL_STORAGE_FALLBACK: 'false',
      GCS_BUCKET_NAME: 'distributorap-staging-docs-1040942213871',
      FIREBASE_PROJECT_ID: '',
    },
  });
  assert.equal(child.error, undefined);
  assert.notEqual(child.status, 0);
  assert.match(`${child.stdout ?? ''}\n${child.stderr ?? ''}`, /FIREBASE_PROJECT_ID|server_startup_failed/);
});
