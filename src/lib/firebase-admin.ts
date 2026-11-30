import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json';

function resolveInitialFirebaseProjectId(): string | undefined {
  const explicit = (process.env.FIREBASE_PROJECT_ID ?? '').trim();
  if (explicit) return explicit;
  if (process.env.NODE_ENV === 'production') {
    // Do not implicitly bind production to legacy applet config.
    return undefined;
  }
  return (firebaseConfig.projectId || '').trim() || undefined;
}

if (!getApps().length) {
  const projectId = resolveInitialFirebaseProjectId();
  initializeApp(projectId ? { projectId } : {});
}

export const adminAuth = getAuth();
