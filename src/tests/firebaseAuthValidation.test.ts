/**
 * Milestone 4 — Firebase Auth Claim & Middleware Unit Tests (MOCK-BASED)
 *
 * NOTE: These are deterministic mock-based unit tests verifying claim validation,
 * middleware rejection codes, issuer/audience enforcement, and strict revocation policy.
 * Live Firebase Admin Identity Toolkit token revocation requires GCP project IAM on
 * `chrome-index-0knl3` and is tested separately via `scripts/verify-external-integrations.ts`.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test from 'node:test';
import express, { Express } from 'express';
import { DecodedIdToken } from 'firebase-admin/auth';
import {
  assertFirebaseTokenClaims,
  AuthVerificationError,
  createAuthMiddleware,
  isStrictRevocationRequired,
} from '../middleware/auth.ts';

const TEST_PROJECT = 'chrome-index-0knl3';

function buildToken(overrides: Partial<DecodedIdToken> = {}): DecodedIdToken {
  const now = Math.floor(Date.now() / 1000);
  return {
    uid: 'user-123',
    email: 'controller@distributor.test',
    aud: TEST_PROJECT,
    iss: `https://securetoken.google.com/${TEST_PROJECT}`,
    sub: 'user-123',
    auth_time: now - 60,
    iat: now - 60,
    exp: now + 3600,
    firebase: { identities: {}, sign_in_provider: 'password' },
    ...overrides,
  };
}

function createProtectedTestApp(verifier: (token: string) => Promise<DecodedIdToken>): Express {
  const app = express();
  app.get(
    '/protected',
    createAuthMiddleware(verifier, { expectedProjectId: TEST_PROJECT }),
    (req, res) => {
      const authReq = req as express.Request & { user?: DecodedIdToken };
      res.json({ uid: authReq.user?.uid });
    },
  );
  return app;
}

async function callProtected(app: Express, authHeader?: string) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    const headers: Record<string, string> = {};
    if (authHeader !== undefined) headers.Authorization = authHeader;
    const res = await fetch(`http://127.0.0.1:${port}/protected`, { headers });
    const body = await res.json();
    return { status: res.status, body };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Valid token with matching issuer, audience, and future expiration is accepted', async () => {
  const app = createProtectedTestApp(async () => buildToken());
  const res = await callProtected(app, 'Bearer valid-jwt');
  assert.equal(res.status, 200);
  assert.equal(res.body.uid, 'user-123');
});

test('Missing or empty Bearer token returns 401 TOKEN_MISSING', async () => {
  const app = createProtectedTestApp(async () => buildToken());
  const r1 = await callProtected(app);
  assert.equal(r1.status, 401);
  assert.equal(r1.body.code, 'TOKEN_MISSING');

  const r2 = await callProtected(app, 'Bearer   ');
  assert.equal(r2.status, 401);
  assert.equal(r2.body.code, 'TOKEN_MISSING');
});

test('Invalid / malformed token returns 401 TOKEN_INVALID', async () => {
  const app = createProtectedTestApp(async () => {
    throw new AuthVerificationError('TOKEN_INVALID', 'Unauthorized: Invalid token.');
  });
  const res = await callProtected(app, 'Bearer malformed');
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'TOKEN_INVALID');
});

test('Expired token returns 401 TOKEN_EXPIRED (both verifier error and exp claim check)', async () => {
  const app1 = createProtectedTestApp(async () => {
    throw new AuthVerificationError('TOKEN_EXPIRED', 'Unauthorized: Token has expired.');
  });
  const r1 = await callProtected(app1, 'Bearer expired');
  assert.equal(r1.status, 401);
  assert.equal(r1.body.code, 'TOKEN_EXPIRED');

  const app2 = createProtectedTestApp(async () =>
    buildToken({ exp: Math.floor(Date.now() / 1000) - 10 }),
  );
  const r2 = await callProtected(app2, 'Bearer past-exp');
  assert.equal(r2.status, 401);
  assert.equal(r2.body.code, 'TOKEN_EXPIRED');
});

test('Revoked token returns 401 TOKEN_REVOKED', async () => {
  const app = createProtectedTestApp(async () => {
    throw new AuthVerificationError('TOKEN_REVOKED', 'Unauthorized: Token has been revoked.');
  });
  const res = await callProtected(app, 'Bearer revoked');
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'TOKEN_REVOKED');
});

test('Invalid issuer claim returns 401 TOKEN_INVALID_ISSUER', async () => {
  const app = createProtectedTestApp(async () =>
    buildToken({ iss: 'https://securetoken.google.com/wrong-project' }),
  );
  const res = await callProtected(app, 'Bearer wrong-iss');
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'TOKEN_INVALID_ISSUER');
});

test('Incorrect audience claim returns 401 TOKEN_INVALID_AUDIENCE', async () => {
  const app = createProtectedTestApp(async () => buildToken({ aud: 'other-gcp-project' }));
  const res = await callProtected(app, 'Bearer wrong-aud');
  assert.equal(res.status, 401);
  assert.equal(res.body.code, 'TOKEN_INVALID_AUDIENCE');
});

test('assertFirebaseTokenClaims rejects missing uid and isStrictRevocationRequired fails closed in production', () => {
  assert.throws(
    () => assertFirebaseTokenClaims(buildToken({ uid: '' }), TEST_PROJECT),
    (err: unknown) => err instanceof AuthVerificationError && err.code === 'TOKEN_INVALID',
  );

  const prevEnv = process.env.NODE_ENV;
  const prevStrict = process.env.REQUIRE_STRICT_FIREBASE_REVOCATION;
  try {
    delete process.env.REQUIRE_STRICT_FIREBASE_REVOCATION;
    process.env.NODE_ENV = 'production';
    assert.equal(isStrictRevocationRequired(), true);

    process.env.NODE_ENV = 'development';
    assert.equal(isStrictRevocationRequired(), false);

    process.env.REQUIRE_STRICT_FIREBASE_REVOCATION = 'true';
    assert.equal(isStrictRevocationRequired(), true);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevStrict === undefined) delete process.env.REQUIRE_STRICT_FIREBASE_REVOCATION;
    else process.env.REQUIRE_STRICT_FIREBASE_REVOCATION = prevStrict;
  }
});
