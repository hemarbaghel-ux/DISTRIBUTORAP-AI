import { FirebaseApp, getApps, initializeApp } from 'firebase/app';
import { Auth, getAuth, GoogleAuthProvider } from 'firebase/auth';

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

export class FirebaseClientConfigError extends Error {
  readonly code = 'FIREBASE_CLIENT_CONFIG_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'FirebaseClientConfigError';
  }
}

const APPROVED_FIREBASE_CLIENT_PROJECTS = new Set(['distributorap-ai']);
const DISALLOWED_LEGACY_PROJECTS = new Set(['chrome-index-0knl3', 'float-ai-82239']);

type EnvValue = string | boolean | undefined;
export type FirebaseClientEnv = Record<string, EnvValue>;

function readDefaultClientEnv(): FirebaseClientEnv {
  const metaEnv = (import.meta as unknown as { env?: FirebaseClientEnv }).env ?? {};
  const procEnv = typeof process !== 'undefined' && process.env ? (process.env as FirebaseClientEnv) : {};
  return { ...procEnv, ...metaEnv };
}

function readStr(env: FirebaseClientEnv, key: string): string {
  const raw = env[key];
  return typeof raw === 'string' ? raw.trim() : '';
}

function containsLegacyProjectReference(value: string): boolean {
  const lower = value.toLowerCase();
  for (const legacy of DISALLOWED_LEGACY_PROJECTS) {
    if (lower.includes(legacy)) return true;
  }
  return false;
}

/**
 * Resolves Firebase Web SDK configuration strictly from explicit environment variables.
 * Never falls back to legacy applet config (`chrome-index-0knl3`) and
 * rejects missing, legacy, unapproved, or client/server-divergent project IDs.
 */
export function resolveFirebaseClientConfig(
  env: FirebaseClientEnv = readDefaultClientEnv(),
): FirebaseClientConfig {
  const projectId = readStr(env, 'VITE_FIREBASE_PROJECT_ID');
  const apiKey = readStr(env, 'VITE_FIREBASE_API_KEY');
  const authDomain = readStr(env, 'VITE_FIREBASE_AUTH_DOMAIN');
  const appId = readStr(env, 'VITE_FIREBASE_APP_ID');
  const storageBucket = readStr(env, 'VITE_FIREBASE_STORAGE_BUCKET');
  const messagingSenderId = readStr(env, 'VITE_FIREBASE_MESSAGING_SENDER_ID');

  if (!projectId) {
    throw new FirebaseClientConfigError(
      'VITE_FIREBASE_PROJECT_ID is required. Legacy applet config fallback is disabled.',
    );
  }
  if (DISALLOWED_LEGACY_PROJECTS.has(projectId) || !APPROVED_FIREBASE_CLIENT_PROJECTS.has(projectId)) {
    throw new FirebaseClientConfigError(
      `VITE_FIREBASE_PROJECT_ID "${projectId}" is not permitted; expected "distributorap-ai".`,
    );
  }

  for (const crossKey of ['VITE_EXPECTED_GCP_PROJECT_ID', 'EXPECTED_GCP_PROJECT_ID', 'FIREBASE_PROJECT_ID']) {
    const crossVal = readStr(env, crossKey);
    if (crossVal && crossVal !== projectId) {
      throw new FirebaseClientConfigError(
        `Client VITE_FIREBASE_PROJECT_ID (${projectId}) diverges from ${crossKey} (${crossVal}).`,
      );
    }
  }

  if (!apiKey || !authDomain || !appId) {
    throw new FirebaseClientConfigError(
      'Incomplete Firebase client configuration: VITE_FIREBASE_API_KEY, VITE_FIREBASE_AUTH_DOMAIN, and VITE_FIREBASE_APP_ID are required.',
    );
  }

  if (
    containsLegacyProjectReference(authDomain) ||
    (storageBucket && containsLegacyProjectReference(storageBucket))
  ) {
    throw new FirebaseClientConfigError(
      'Firebase client authDomain or storageBucket references a disallowed legacy project.',
    );
  }

  return {
    apiKey,
    authDomain,
    projectId,
    appId,
    ...(storageBucket ? { storageBucket } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
  };
}

let cachedClient:
  | { app: FirebaseApp; auth: Auth; googleAuthProvider: GoogleAuthProvider; config: FirebaseClientConfig }
  | null = null;

/**
 * Lazily validates environment configuration and returns the initialized Firebase Web Auth
 * client strictly bound to `distributorap-ai`. Fails closed if unconfigured or misconfigured.
 */
export function getFirebaseClientAuth(env?: FirebaseClientEnv): {
  app: FirebaseApp;
  auth: Auth;
  googleAuthProvider: GoogleAuthProvider;
  config: FirebaseClientConfig;
} {
  if (!env && cachedClient) {
    return cachedClient;
  }
  const config = resolveFirebaseClientConfig(env);
  const existing = getApps().find((a) => a.name === '[DEFAULT]');
  const app = existing ?? initializeApp(config);
  const auth = getAuth(app);
  const googleAuthProvider = new GoogleAuthProvider();
  const bundle = { app, auth, googleAuthProvider, config };
  if (!env) {
    cachedClient = bundle;
  }
  return bundle;
}
