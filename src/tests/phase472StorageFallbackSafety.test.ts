/**
 * Phase 4.7.2 Workstream D — Production Storage Fallback Safety Matrix Tests
 *
 * Verifies every row of the required production & non-production storage backend matrix:
 *  1. NODE_ENV=production, no GCS_BUCKET_NAME -> fail closed (STORAGE_CONFIG_ERROR)
 *  2. NODE_ENV=production, ALLOW_LOCAL_STORAGE_FALLBACK=true (with or without bucket) -> fail closed
 *  3. NODE_ENV=production, STORAGE_BACKEND=local -> fail closed
 *  4. NODE_ENV=production, invalid or partial GCS config -> fail closed
 *  5. NODE_ENV=production, valid GCS config -> GcsStorageBackend (no local fallback)
 *  6. NODE_ENV=development, local default -> LocalDevStorageBackend
 *  7. NODE_ENV=test, local backend explicit/default -> LocalDevStorageBackend
 *  8. NODE_ENV=development/test, STORAGE_BACKEND=gcs without valid GCS_BUCKET_NAME -> fail closed
 *  9. Startup validation in `createApp` + `server.ts` fails closed without leaking credentials
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createApp } from '../server/createApp.ts';
import {
  createConfiguredStorageBackend,
  GcsStorageBackend,
  getStorageBackend,
  LocalDevStorageBackend,
  setStorageBackendForTesting,
  StorageError,
} from '../server/storageService.ts';

const STORAGE_ENV_KEYS = [
  'NODE_ENV',
  'GCS_BUCKET_NAME',
  'GCS_BUCKET_LOCATION',
  'GCS_PROJECT_ID',
  'STORAGE_BACKEND',
  'ALLOW_LOCAL_STORAGE_FALLBACK',
] as const;

function withStorageEnv(overrides: Partial<Record<(typeof STORAGE_ENV_KEYS)[number], string>>, fn: () => void) {
  const prev: Record<string, string | undefined> = {};
  for (const key of STORAGE_ENV_KEYS) {
    prev[key] = process.env[key];
    delete process.env[key];
  }
  setStorageBackendForTesting(null);
  try {
    for (const [k, v] of Object.entries(overrides)) {
      if (v !== undefined) process.env[k] = v;
    }
    fn();
  } finally {
    setStorageBackendForTesting(null);
    for (const key of STORAGE_ENV_KEYS) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

test('Matrix Row 1: NODE_ENV=production without GCS_BUCKET_NAME fails closed', () => {
  withStorageEnv({ NODE_ENV: 'production' }, () => {
    assert.throws(
      () => createConfiguredStorageBackend(),
      (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
    );
  });
});

test('Matrix Row 2: NODE_ENV=production with ALLOW_LOCAL_STORAGE_FALLBACK=true fails closed (with or without bucket)', () => {
  withStorageEnv(
    { NODE_ENV: 'production', ALLOW_LOCAL_STORAGE_FALLBACK: 'true' },
    () => {
      assert.throws(
        () => createConfiguredStorageBackend(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
      );
    },
  );
  withStorageEnv(
    {
      NODE_ENV: 'production',
      ALLOW_LOCAL_STORAGE_FALLBACK: 'true',
      GCS_BUCKET_NAME: 'distributorap-prod-docs',
      STORAGE_BACKEND: 'gcs',
    },
    () => {
      assert.throws(
        () => createConfiguredStorageBackend(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
      );
    },
  );
});

test('Matrix Row 3: NODE_ENV=production with STORAGE_BACKEND=local fails closed even when GCS_BUCKET_NAME is set', () => {
  withStorageEnv(
    {
      NODE_ENV: 'production',
      STORAGE_BACKEND: 'local',
      GCS_BUCKET_NAME: 'distributorap-prod-docs',
    },
    () => {
      assert.throws(
        () => createConfiguredStorageBackend(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
      );
    },
  );
});

test('Matrix Row 4: NODE_ENV=production with invalid or partial GCS config fails closed', () => {
  const invalidConfigs: Array<Record<string, string>> = [
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'gs://distributorap-prod-docs' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'UpperCaseBucket' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'ab' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: '192.168.1.1' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'distributorap..docs' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: '   ' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'distributorap-prod-docs', STORAGE_BACKEND: 's3' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'distributorap-prod-docs', GCS_BUCKET_LOCATION: '   ' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'distributorap-prod-docs', GCS_BUCKET_LOCATION: 'asia southeast1' },
    { NODE_ENV: 'production', GCS_BUCKET_NAME: 'distributorap-prod-docs', GCS_PROJECT_ID: '   ' },
  ];

  for (const cfg of invalidConfigs) {
    withStorageEnv(cfg, () => {
      assert.throws(
        () => createConfiguredStorageBackend(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
        `Expected fail-closed STORAGE_CONFIG_ERROR for ${JSON.stringify(cfg)}`,
      );
    });
  }
});

test('Matrix Row 5: NODE_ENV=production with valid GCS config returns GcsStorageBackend cleanly', () => {
  withStorageEnv(
    {
      NODE_ENV: 'production',
      GCS_BUCKET_NAME: 'distributorap-prod-docs',
      GCS_BUCKET_LOCATION: 'asia-southeast1',
      STORAGE_BACKEND: 'gcs',
      ALLOW_LOCAL_STORAGE_FALLBACK: 'false',
    },
    () => {
      const backend = createConfiguredStorageBackend();
      assert.ok(backend instanceof GcsStorageBackend);
      assert.equal(backend.provider, 'gcs');
      assert.equal(backend.bucketName, 'distributorap-prod-docs');
    },
  );
});

test('Matrix Row 6: NODE_ENV=development uses LocalDevStorageBackend by default', () => {
  withStorageEnv({ NODE_ENV: 'development' }, () => {
    const backend = createConfiguredStorageBackend();
    assert.ok(backend instanceof LocalDevStorageBackend);
    assert.equal(backend.provider, 'local_dev');
  });
});

test('Matrix Row 7: NODE_ENV=test uses LocalDevStorageBackend explicitly or by default', () => {
  withStorageEnv({ NODE_ENV: 'test', STORAGE_BACKEND: 'local' }, () => {
    const backend = createConfiguredStorageBackend();
    assert.ok(backend instanceof LocalDevStorageBackend);
    assert.equal(backend.provider, 'local_dev');
  });
});

test('Matrix Row 8: NODE_ENV=development/test with STORAGE_BACKEND=gcs and missing bucket fails closed', () => {
  for (const envName of ['development', 'test']) {
    withStorageEnv({ NODE_ENV: envName, STORAGE_BACKEND: 'gcs' }, () => {
      assert.throws(
        () => createConfiguredStorageBackend(),
        (err: unknown) => err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR',
      );
    });
  }
});

test('Startup fail-closed: createApp & server.ts abort in production on unsafe fallback and never leak secrets', () => {
  const sentinelSecret = 'UltraSecretDbOrApiToken!98765';
  const prevSqlPass = process.env.SQL_PASSWORD;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.SQL_PASSWORD = sentinelSecret;
  process.env.GEMINI_API_KEY = sentinelSecret;

  try {
    withStorageEnv(
      { NODE_ENV: 'production', ALLOW_LOCAL_STORAGE_FALLBACK: 'true' },
      () => {
        let caughtMsg = '';
        assert.throws(
          () => createApp(),
          (err: unknown) => {
            caughtMsg = err instanceof Error ? err.message : String(err);
            return err instanceof StorageError && err.code === 'STORAGE_CONFIG_ERROR';
          },
        );
        assert.equal(caughtMsg.includes(sentinelSecret), false);
      },
    );

    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'server.ts'],
      {
        cwd: process.cwd(),
        shell: false,
        encoding: 'utf8',
        timeout: 45_000,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          ALLOW_LOCAL_STORAGE_FALLBACK: 'true',
          GCS_BUCKET_NAME: '',
          STORAGE_BACKEND: 'local',
          PORT: '0',
          SQL_PASSWORD: sentinelSecret,
          GEMINI_API_KEY: sentinelSecret,
        },
      },
    );
    assert.equal(child.error, undefined, `server.ts subprocess error: ${String(child.error)}`);
    assert.notEqual(child.status, 0, 'server.ts MUST fail closed with non-zero exit code');
    const combinedOutput = `${child.stdout ?? ''}\n${child.stderr ?? ''}`;
    assert.equal(
      combinedOutput.includes(sentinelSecret),
      false,
      'Startup failure output must never contain secret values',
    );
    assert.match(combinedOutput, /ALLOW_LOCAL_STORAGE_FALLBACK|STORAGE_CONFIG_ERROR|server_startup_failed/);
  } finally {
    setStorageBackendForTesting(null);
    if (prevSqlPass === undefined) delete process.env.SQL_PASSWORD;
    else process.env.SQL_PASSWORD = prevSqlPass;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    void getStorageBackend;
  }
});
