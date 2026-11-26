import { Request, Response, NextFunction } from 'express';
import { DecodedIdToken } from 'firebase-admin/auth';
import firebaseConfig from '../../firebase-applet-config.json';
import { adminAuth } from '../lib/firebase-admin.ts';
import { logEvent } from '../server/logger.ts';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
  requestId?: string;
}

export type TokenVerifier = (token: string) => Promise<DecodedIdToken>;

export type AuthErrorCode =
  | 'TOKEN_EXPIRED'
  | 'TOKEN_REVOKED'
  | 'TOKEN_INVALID_ISSUER'
  | 'TOKEN_INVALID_AUDIENCE'
  | 'TOKEN_REVOCATION_UNAVAILABLE'
  | 'TOKEN_INVALID';

export class AuthVerificationError extends Error {
  readonly code: AuthErrorCode;

  constructor(code: AuthErrorCode, message: string) {
    super(message);
    this.name = 'AuthVerificationError';
    this.code = code;
  }
}

export function getExpectedFirebaseProjectId(): string {
  return (process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId || '').trim();
}

/**
 * Validates standard Firebase ID token claims (`iss`, `aud`, `exp`, `uid`) as an explicit
 * defense-in-depth layer alongside Firebase Admin SDK cryptographic verification.
 */
export function assertFirebaseTokenClaims(
  decoded: DecodedIdToken,
  expectedProjectId: string = getExpectedFirebaseProjectId(),
  nowSeconds: number = Math.floor(Date.now() / 1000),
): void {
  if (!decoded || !decoded.uid || typeof decoded.uid !== 'string') {
    throw new AuthVerificationError('TOKEN_INVALID', 'Unauthorized: Invalid token payload.');
  }

  if (typeof decoded.exp === 'number' && decoded.exp <= nowSeconds) {
    throw new AuthVerificationError('TOKEN_EXPIRED', 'Unauthorized: Token has expired.');
  }

  if (expectedProjectId) {
    const expectedIssuer = `https://securetoken.google.com/${expectedProjectId}`;
    if (decoded.iss !== undefined && decoded.iss !== expectedIssuer) {
      throw new AuthVerificationError(
        'TOKEN_INVALID_ISSUER',
        'Unauthorized: Token issuer does not match configured Firebase project.',
      );
    }
    if (decoded.aud !== undefined && decoded.aud !== expectedProjectId) {
      throw new AuthVerificationError(
        'TOKEN_INVALID_AUDIENCE',
        'Unauthorized: Token audience does not match configured Firebase project.',
      );
    }
  }
}

export function isStrictRevocationRequired(): boolean {
  if (process.env.REQUIRE_STRICT_FIREBASE_REVOCATION === 'true') return true;
  if (process.env.REQUIRE_STRICT_FIREBASE_REVOCATION === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

/**
 * Production Firebase ID token verifier enforcing cryptographic signature checks,
 * expiration checks, issuer/audience validation, and revocation checks (`checkRevoked = true`).
 * Fails closed in production when Identity Toolkit revocation lookup is unavailable.
 */
export const verifyFirebaseIdToken: TokenVerifier = async (token: string) => {
  try {
    const decoded = await adminAuth.verifyIdToken(token, true);
    assertFirebaseTokenClaims(decoded);
    return decoded;
  } catch (error: unknown) {
    if (error instanceof AuthVerificationError) {
      throw error;
    }
    const firebaseCode = (error as { code?: string })?.code ?? '';
    if (firebaseCode === 'auth/id-token-expired') {
      throw new AuthVerificationError('TOKEN_EXPIRED', 'Unauthorized: Token has expired.');
    }
    if (firebaseCode === 'auth/id-token-revoked') {
      throw new AuthVerificationError('TOKEN_REVOKED', 'Unauthorized: Token has been revoked.');
    }
    if (firebaseCode === 'auth/internal-error' || firebaseCode === 'app/invalid-credential') {
      if (isStrictRevocationRequired()) {
        throw new AuthVerificationError(
          'TOKEN_REVOCATION_UNAVAILABLE',
          'Unauthorized: Firebase revocation verification service unavailable.',
        );
      }
      // Development-only fallback when sandbox IAM cannot reach Identity Toolkit user lookup:
      // still strictly verifies cryptographic signature, expiration, issuer, and audience.
      try {
        const decoded = await adminAuth.verifyIdToken(token, false);
        assertFirebaseTokenClaims(decoded);
        return decoded;
      } catch (fallbackErr: unknown) {
        if (fallbackErr instanceof AuthVerificationError) {
          throw fallbackErr;
        }
        const fbCode = (fallbackErr as { code?: string })?.code ?? '';
        if (fbCode === 'auth/id-token-expired') {
          throw new AuthVerificationError('TOKEN_EXPIRED', 'Unauthorized: Token has expired.');
        }
        throw new AuthVerificationError('TOKEN_INVALID', 'Unauthorized: Invalid token.');
      }
    }
    throw new AuthVerificationError('TOKEN_INVALID', 'Unauthorized: Invalid token.');
  }
};

export function createAuthMiddleware(
  verifier: TokenVerifier = verifyFirebaseIdToken,
  options?: { expectedProjectId?: string },
) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        error: 'Unauthorized: Missing Bearer token',
        code: 'TOKEN_MISSING',
      });
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      return res.status(401).json({
        error: 'Unauthorized: Empty token',
        code: 'TOKEN_MISSING',
      });
    }

    try {
      const decodedToken = await verifier(token);
      assertFirebaseTokenClaims(
        decodedToken,
        options?.expectedProjectId ?? getExpectedFirebaseProjectId(),
      );
      req.user = decodedToken;
      return next();
    } catch (error: unknown) {
      if (error instanceof AuthVerificationError) {
        logEvent('warn', 'auth_token_rejected', {
          requestId: req.requestId,
          errorCode: error.code,
          message: error.message,
        });
        return res.status(401).json({ error: error.message, code: error.code });
      }
      logEvent('warn', 'auth_token_verification_failed', {
        requestId: req.requestId,
        errorCode: 'TOKEN_INVALID',
        message: error instanceof Error ? error.message : 'Token verification failed',
      });
      return res.status(401).json({ error: 'Unauthorized: Invalid token', code: 'TOKEN_INVALID' });
    }
  };
}

export const requireAuth = createAuthMiddleware(verifyFirebaseIdToken);
