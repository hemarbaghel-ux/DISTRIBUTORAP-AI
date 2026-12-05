import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const DISALLOWED_LEGACY_PROJECTS = new Set(['chrome-index-0knl3', 'float-ai-82239']);

function resolveInitialFirebaseProjectId(): string | undefined {
  const explicit = (process.env.FIREBASE_PROJECT_ID ?? '').trim();
  if (!explicit || DISALLOWED_LEGACY_PROJECTS.has(explicit)) {
    // Never initialize Admin SDK with a disallowed legacy project; startup gates fail closed cleanly.
    return undefined;
  }
  return explicit;
}

if (!getApps().length) {
  const projectId = resolveInitialFirebaseProjectId();
  initializeApp(projectId ? { projectId } : {});
}

export const adminAuth = getAuth();
