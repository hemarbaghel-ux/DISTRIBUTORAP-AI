/**
 * Phase 4.8A.5 — Firebase Client/Server Isolation, Legacy Applet Removal & Cloud Tasks REST API Tests
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  FirebaseClientConfigError,
  resolveFirebaseClientConfig,
} from '../lib/firebase.ts';
import {
  assertProductionAuthConfiguration,
  AuthVerificationError,
  getExpectedFirebaseProjectId,
} from '../middleware/auth.ts';
import {
  assertProductionRuntimeConfiguration,
  RuntimeConfigError,
} from '../server/runtimeConfigValidation.ts';
import {
  CloudTasksHttpJobDispatcher,
  createConfiguredJobDispatcher,
  InProcessJobDispatcher,
} from '../server/jobWorker.ts';
import { setStorageBackendForTesting } from '../server/storageService.ts';

const VALID_CLIENT_ENV = {
  VITE_FIREBASE_PROJECT_ID: 'distributorap-ai',
  VITE_EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
  VITE_FIREBASE_API_KEY: 'public-web-api-key-placeholder',
  VITE_FIREBASE_AUTH_DOMAIN: 'distributorap-ai.firebaseapp.com',
  VITE_FIREBASE_APP_ID: '1:1040942213871:web:690b20c915a5c4f24a491a',
};

const VALID_PROD_ENV = {
  NODE_ENV: 'production',
  EXPECTED_GCP_PROJECT_ID: 'distributorap-ai',
  FIREBASE_PROJECT_ID: 'distributorap-ai',
  VITE_FIREBASE_PROJECT_ID: 'distributorap-ai',
  STORAGE_BACKEND: 'gcs',
  ALLOW_LOCAL_STORAGE_FALLBACK: 'false',
  GCS_BUCKET_NAME: 'distributorap-staging-docs-1040942213871',
  GCS_BUCKET_LOCATION: 'asia-southeast1',
  GCS_PROJECT_ID: 'distributorap-ai',
  SQL_HOST: '/cloudsql/distributorap-ai:asia-southeast1:distributorap-staging-pg18',
  SQL_DB_NAME: 'distributorap_staging',
  SQL_USER: 'ai_studio_app_user',
  SQL_PASSWORD: 'valid-staging-password',
};

function withEnv(overrides: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(overrides)) {
    prev[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  setStorageBackendForTesting(null);
  const restore = () => {
    setStorageBackendForTesting(null);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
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

test('Workstream 1: No runtime source file imports or copies legacy firebase-applet-config.json', async () => {
  const root = process.cwd();
  for (const rel of ['src/lib/firebase.ts', 'src/lib/firebase-admin.ts', 'src/middleware/auth.ts', 'Dockerfile']) {
    const content = await fs.readFile(path.join(root, rel), 'utf8');
    assert.equal(
      content.includes('firebase-applet-config.json'),
      false,
      `${rel} must not reference legacy firebase-applet-config.json`,
    );
  }
});

test('Workstream 1: Missing or incomplete Firebase client config fails closed with no legacy fallback', () => {
  assert.throws(
    () => resolveFirebaseClientConfig({}),
    (err: unknown) => err instanceof FirebaseClientConfigError && err.code === 'FIREBASE_CLIENT_CONFIG_ERROR',
  );

  for (const omit of ['VITE_FIREBASE_API_KEY', 'VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_APP_ID'] as const) {
    const partial = { ...VALID_CLIENT_ENV, [omit]: '' };
    assert.throws(
      () => resolveFirebaseClientConfig(partial),
      (err: unknown) => err instanceof FirebaseClientConfigError,
    );
  }

  withEnv({ NODE_ENV: 'development', FIREBASE_PROJECT_ID: undefined }, () => {
    assert.equal(getExpectedFirebaseProjectId(), '');
  });
});

test('Workstream 1: Legacy project IDs and legacy authDomains are rejected on client and server', () => {
  for (const badId of ['chrome-index-0knl3', 'float-ai-82239', 'arbitrary-project-id']) {
    assert.throws(
      () =>
        resolveFirebaseClientConfig({
          ...VALID_CLIENT_ENV,
          VITE_FIREBASE_PROJECT_ID: badId,
          VITE_EXPECTED_GCP_PROJECT_ID: badId,
        }),
      (err: unknown) => err instanceof FirebaseClientConfigError,
    );
  }

  assert.throws(
    () =>
      resolveFirebaseClientConfig({
        ...VALID_CLIENT_ENV,
        VITE_FIREBASE_AUTH_DOMAIN: 'chrome-index-0knl3.firebaseapp.com',
      }),
    (err: unknown) => err instanceof FirebaseClientConfigError,
  );
});

test('Workstream 1: Intended distributorap-ai client config succeeds and client/server divergence fails closed', () => {
  const cfg = resolveFirebaseClientConfig(VALID_CLIENT_ENV);
  assert.equal(cfg.projectId, 'distributorap-ai');
  assert.equal(cfg.authDomain, 'distributorap-ai.firebaseapp.com');

  assert.throws(
    () =>
      resolveFirebaseClientConfig({
        ...VALID_CLIENT_ENV,
        FIREBASE_PROJECT_ID: 'other-project',
      }),
    (err: unknown) => err instanceof FirebaseClientConfigError,
  );

  withEnv(
    {
      ...VALID_PROD_ENV,
      FIREBASE_PROJECT_ID: 'distributorap-ai',
      VITE_FIREBASE_PROJECT_ID: 'chrome-index-0knl3',
    },
    () => {
      assert.throws(
        () => assertProductionAuthConfiguration(),
        (err: unknown) => err instanceof AuthVerificationError && err.code === 'AUTH_CONFIG_ERROR',
      );
    },
  );
});

test('Workstream 4: CloudTasksHttpJobDispatcher enqueues via Cloud Tasks REST API v2 with Bearer + OIDC + base64 payload', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify({ name: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs/tasks/t1' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const dispatcher = new CloudTasksHttpJobDispatcher({
    queuePath: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs',
    handlerUrl: 'https://distributorap-staging-api-xyz-as.a.run.app/',
    sharedSecret: 'test-worker-secret',
    oidcServiceAccountEmail: 'distributorap-staging-run@distributorap-ai.iam.gserviceaccount.com',
    accessTokenProvider: async () => 'fake-oauth-access-token',
    fetchFn: fakeFetch,
  });

  await dispatcher.dispatch(
    {
      organizationId: 42,
      jobId: 99,
      documentId: 77,
      actorUid: 'uid-admin',
      actorEmail: 'admin@distributor.test',
      isDuplicateHash: true,
      delayMs: 5_000,
    },
    async () => {
      throw new Error('Local runner callback must NOT execute in Cloud Tasks mode');
    },
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    'https://cloudtasks.googleapis.com/v2/projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs/tasks',
  );
  assert.equal(calls[0].init.method, 'POST');
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer fake-oauth-access-token');

  const body = JSON.parse(String(calls[0].init.body)) as {
    task: {
      scheduleTime?: string;
      httpRequest: {
        httpMethod: string;
        url: string;
        headers: Record<string, string>;
        body: string;
        oidcToken?: { serviceAccountEmail: string; audience: string };
      };
    };
  };

  assert.ok(body.task.scheduleTime);
  assert.equal(body.task.httpRequest.httpMethod, 'POST');
  assert.equal(
    body.task.httpRequest.url,
    'https://distributorap-staging-api-xyz-as.a.run.app/api/internal/jobs/99/execute',
  );
  assert.equal(body.task.httpRequest.headers['X-Worker-Secret'], 'test-worker-secret');
  assert.deepEqual(body.task.httpRequest.oidcToken, {
    serviceAccountEmail: 'distributorap-staging-run@distributorap-ai.iam.gserviceaccount.com',
    audience: 'https://distributorap-staging-api-xyz-as.a.run.app',
  });

  const decodedPayload = JSON.parse(Buffer.from(body.task.httpRequest.body, 'base64').toString('utf8'));
  assert.deepEqual(decodedPayload, {
    organizationId: 42,
    actorUid: 'uid-admin',
    actorEmail: 'admin@distributor.test',
    isDuplicateHash: true,
  });
});

test('Workstream 4: Cloud Tasks fails closed on partial/invalid config or non-2xx API error', async () => {
  // Unset -> InProcessJobDispatcher
  withEnv(
    {
      CLOUD_TASKS_QUEUE_PATH: undefined,
      CLOUD_TASKS_HANDLER_URL: undefined,
      CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL: undefined,
      WORKER_SHARED_SECRET: undefined,
    },
    () => {
      assert.ok(createConfiguredJobDispatcher() instanceof InProcessJobDispatcher);
    },
  );

  // Partial config -> throws instead of silent fallback
  withEnv(
    {
      NODE_ENV: 'production',
      CLOUD_TASKS_QUEUE_PATH: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs',
      CLOUD_TASKS_HANDLER_URL: '',
      WORKER_SHARED_SECRET: 'secret',
    },
    () => {
      assert.throws(() => createConfiguredJobDispatcher(), /CLOUD_TASKS_HANDLER_URL/);
    },
  );

  withEnv(
    {
      NODE_ENV: 'production',
      CLOUD_TASKS_QUEUE_PATH: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs',
      CLOUD_TASKS_HANDLER_URL: 'http://insecure.example.com',
      WORKER_SHARED_SECRET: 'secret',
    },
    () => {
      assert.throws(() => createConfiguredJobDispatcher(), /HTTPS/);
    },
  );

  withEnv(
    {
      ...VALID_PROD_ENV,
      CLOUD_TASKS_HANDLER_URL: 'http://insecure.example.com',
    },
    () => {
      assert.throws(
        () => assertProductionRuntimeConfiguration(),
        (err: unknown) => err instanceof RuntimeConfigError && err.code === 'PROJECT_CONFIG_ERROR',
      );
    },
  );

  const failingDispatcher = new CloudTasksHttpJobDispatcher({
    queuePath: 'projects/distributorap-ai/locations/asia-southeast1/queues/distributorap-staging-jobs',
    handlerUrl: 'https://distributorap-staging-api.example.com',
    sharedSecret: 'secret',
    accessTokenProvider: async () => 'tok',
    fetchFn: async () => new Response('Forbidden', { status: 403 }),
  });
  await assert.rejects(
    () =>
      failingDispatcher.dispatch(
        { organizationId: 1, jobId: 2, documentId: 3, actorUid: 'u', actorEmail: 'e' },
        async () => {},
      ),
    /HTTP 403/,
  );
});
