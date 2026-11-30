import crypto from 'node:crypto';
import express, { Express, NextFunction, Request, Response } from 'express';
import multer from 'multer';
import {
  assertProductionAuthConfiguration,
  AuthRequest,
  createAuthMiddleware,
  TokenVerifier,
  verifyFirebaseIdToken,
} from '../middleware/auth.ts';
import {
  assertOrgMembership,
  beginDocumentProcessingRetry,
  createIdempotentExportBatch,
  createOrganizationForUser,
  createPendingDocumentRecord,
  createUnitConversionRule,
  deleteOrganizationDocumentRecord,
  deleteUnitConversionRule,
  enforceOrganizationQuotas,
  ensureUserAndOrganizations,
  finalizeDocumentExtraction,
  getDocumentProcessingJob,
  getDocumentStorageInfo,
  getOrganizationAiCostAndPerformanceAnalytics,
  getOrganizationDashboardMetrics,
  getOrganizationDocument,
  getOrganizationExportBatch,
  getOrganizationPipelineSnapshot,
  getOrgGovernanceSettings,
  hasDuplicateHashInOrg,
  listOrganizationAuditLogs,
  listOrganizationDocuments,
  listOrganizationExceptions,
  listOrganizationExportBatches,
  listOrganizationMatchResults,
  listOrganizationProcessingJobs,
  listOrganizationUnitConversions,
  logExportAuditEntry,
  markDocumentProcessingFailed,
  recomputeOrganizationMatching,
  reconcileExportBatch,
  recordAiUsageLog,
  recordHumanReviewDecision,
  resolveOrganizationException,
  saveVendorVerificationRecord,
  updateExtractionAudited,
  updateOrgGovernanceSettings,
} from '../db/repository.ts';
import { checkDatabaseHealth } from '../db/index.ts';
import {
  getDistributedOrganizationMetricsSnapshot,
  recordDistributedTelemetryEvent,
} from '../db/telemetryRepository.ts';
import {
  classifyGeminiError,
  extractStructuredDocument,
  GeminiExtractionError,
  verifyVendorWithSearch,
} from './geminiService.ts';
import {
  computeSha256,
  deleteArchivedDocument,
  generateDocumentSignedUrl,
  getStorageBackend,
  MAX_DOCUMENT_SIZE_BYTES,
  readImmutableDocument,
  saveImmutableDocument,
  StorageBackend,
  StorageError,
} from './storageService.ts';
import { scanUploadedDocumentSecurity } from './documentSecurity.ts';
import {
  createConfiguredJobDispatcher,
  JobDispatcher,
  ProcessingJobWorker,
} from './jobWorker.ts';
import { getQboSandboxConfig } from './qboConnector.ts';
import { logEvent } from './logger.ts';
import { evaluateOperationalAlerts, metricsCollector } from './observabilityMetrics.ts';
import { assertOrgPermission } from '../lib/rbac.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { DEFAULT_TOLERANCE, ThreeWayToleranceConfig } from '../lib/threeWayMatch.ts';
import {
  buildVerifiedAccountingCsv,
  buildVerifiedAccountingJson,
} from '../lib/exportFormatter.ts';
import { tryParseDecimal } from '../lib/decimal.ts';
import { DocumentType, ExceptionReviewStatus, ExtractionRecord } from '../types/ap.ts';
import {
  ShadowDocumentCategory,
  ShadowDocumentProvenance,
  ShadowHumanGroundTruth,
  ShadowSourceOrigin,
} from '../lib/shadowPilot.ts';
import { DesignPartnerOnboardingRecord } from '../lib/pilotActivation.ts';
import { ShadowPilotWorkspaceStore } from './shadowPilotStore.ts';

export interface AppDependencies {
  tokenVerifier?: TokenVerifier;
  storageBackend?: StorageBackend;
  shadowPilotStore?: ShadowPilotWorkspaceStore;
  extractDocumentFn?: typeof extractStructuredDocument;
  verifyVendorFn?: typeof verifyVendorWithSearch;
  jobWorker?: ProcessingJobWorker;
  jobDispatcher?: JobDispatcher;
  jobTimeoutMs?: number;
  jobRetryBaseDelayMs?: number;
  autoRetryOnAsyncFailure?: boolean;
}

const VALID_DOC_TYPES = new Set<DocumentType>(['invoice', 'purchase_order', 'packing_slip']);
const VALID_EXCEPTION_STATUSES = new Set<ExceptionReviewStatus>([
  'open',
  'in_review',
  'resolved',
  'overridden',
  'rejected',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_DOCUMENT_SIZE_BYTES,
    files: 1,
  },
});

function parsePositiveInt(raw: string): number | null {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function parseDocType(raw: unknown): DocumentType {
  if (typeof raw === 'string' && VALID_DOC_TYPES.has(raw as DocumentType)) {
    return raw as DocumentType;
  }
  return 'invoice';
}

function parseTolerances(raw: unknown): ThreeWayToleranceConfig {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const validStr = (val: unknown, fallback: string) =>
    typeof val === 'string' && tryParseDecimal(val) !== null ? val.trim() : fallback;
  return {
    unitPriceTolerance: validStr(obj.unitPriceTolerance, DEFAULT_TOLERANCE.unitPriceTolerance),
    quantityTolerance: validStr(obj.quantityTolerance, DEFAULT_TOLERANCE.quantityTolerance),
    taxTolerance: validStr(obj.taxTolerance, DEFAULT_TOLERANCE.taxTolerance ?? '0.02'),
    freightTolerance: validStr(obj.freightTolerance, DEFAULT_TOLERANCE.freightTolerance ?? '0.00'),
  };
}

function handleApiError(req: AuthRequest, res: Response, error: unknown, fallbackMessage: string) {
  const orgMatch = /^\/api\/orgs\/(\d+)\b/.exec(req.originalUrl);
  const telemetryOrgId = orgMatch ? Number(orgMatch[1]) : null;

  if (error instanceof StorageError) {
    if (error.code === 'OBJECT_NOT_FOUND') {
      return res.status(404).json({ error: error.message, code: error.code });
    }
    if (error.code === 'CROSS_ORG_STORAGE_VIOLATION') {
      metricsCollector.recordSecurityDenial('cross_tenant');
      if (telemetryOrgId) {
        void recordDistributedTelemetryEvent({
          organizationId: telemetryOrgId,
          eventCategory: 'security_denial',
          eventCode: 'CROSS_TENANT_403',
          statusCode: 403,
          idempotencyKey: req.requestId ? `sec:${req.requestId}:403` : null,
        }).catch(() => {});
      }
      return res.status(403).json({ error: error.message, code: error.code });
    }
    if (error.code === 'RETENTION_LOCKED' || error.code === 'OBJECT_ALREADY_EXISTS') {
      if (error.code === 'RETENTION_LOCKED') {
        metricsCollector.recordSecurityDenial('retention');
        if (telemetryOrgId) {
          void recordDistributedTelemetryEvent({
            organizationId: telemetryOrgId,
            eventCategory: 'security_denial',
            eventCode: 'RETENTION_409',
            statusCode: 409,
            idempotencyKey: req.requestId ? `sec:${req.requestId}:409` : null,
          }).catch(() => {});
        }
      }
      return res.status(409).json({ error: error.message, code: error.code });
    }
    if (error.code === 'INTEGRITY_MISMATCH') {
      return res.status(500).json({ error: error.message, code: error.code });
    }
    return res.status(503).json({ error: error.message, code: error.code });
  }

  if (error instanceof Error) {
    if (error.message === 'FORBIDDEN_ORG_ACCESS') {
      return res.status(403).json({
        error: 'Access denied to this organization.',
        code: 'FORBIDDEN_ORG_ACCESS',
      });
    }
    if (error.message.startsWith('INSUFFICIENT_ROLE:')) {
      const perm = error.message.slice('INSUFFICIENT_ROLE:'.length);
      return res.status(403).json({
        error: `Insufficient organization role permissions for action "${perm}".`,
        code: 'INSUFFICIENT_ROLE',
        requiredPermission: perm,
      });
    }
    if (error.message === 'DUAL_APPROVAL_DISTINCT_USER_REQUIRED') {
      return res.status(403).json({
        error:
          'High-value invoices require second approval from a different user with controller or admin role.',
        code: 'DUAL_APPROVAL_DISTINCT_USER_REQUIRED',
      });
    }
    if (error.message === 'DOCUMENT_NOT_FOUND' || error.message === 'EXCEPTION_NOT_FOUND' || error.message === 'EXPORT_BATCH_NOT_FOUND') {
      return res.status(404).json({ error: 'Requested record was not found.', code: error.message });
    }
    if (error.name === 'DuplicateExportError' || error.message.startsWith('DUPLICATE_EXPORT_PREVENTED')) {
      return res.status(409).json({
        error: error.message,
        code: 'DUPLICATE_EXPORT_PREVENTED',
      });
    }
    if (
      error.message === 'UNVERIFIED_DOCUMENTS_IN_EXPORT' ||
      error.message === 'NO_VERIFIED_DOCUMENTS_FOR_EXPORT' ||
      error.message === 'INVALID_IDEMPOTENCY_KEY'
    ) {
      return res.status(400).json({ error: error.message, code: error.message });
    }
    if (
      error.message === 'JOB_ALREADY_RUNNING' ||
      error.message === 'JOB_ALREADY_COMPLETED' ||
      error.message === 'JOB_DEAD_LETTERED' ||
      error.message === 'JOB_MAX_ATTEMPTS_REACHED'
    ) {
      return res.status(409).json({ error: error.message, code: error.message });
    }
  }

  const pgErrCode = (error as { code?: string; cause?: { code?: string } })?.cause?.code ??
    (error as { code?: string })?.code;
  if (pgErrCode === '42501') {
    metricsCollector.recordSecurityDenial('rls_42501');
    if (telemetryOrgId) {
      void recordDistributedTelemetryEvent({
        organizationId: telemetryOrgId,
        eventCategory: 'security_denial',
        eventCode: 'RLS_42501',
        statusCode: 500,
        idempotencyKey: req.requestId ? `sec:${req.requestId}:42501` : null,
      }).catch(() => {});
    }
  }

  logEvent('error', 'api_unhandled_error', {
    requestId: req.requestId,
    actorUid: req.user?.uid,
    route: req.originalUrl,
    method: req.method,
    message: error instanceof Error ? error.message : fallbackMessage,
  });

  return res.status(500).json({ error: fallbackMessage, code: 'INTERNAL_SERVER_ERROR' });
}

export function createApp(deps?: AppDependencies): Express {
  const app = express();
  const requireAuth = createAuthMiddleware(deps?.tokenVerifier ?? verifyFirebaseIdToken);
  const resolveStorage = () => deps?.storageBackend ?? getStorageBackend();
  if (!deps?.storageBackend && process.env.NODE_ENV === 'production') {
    // Enforce fail-closed production storage configuration at app creation time.
    resolveStorage();
  }
  if (!deps?.tokenVerifier && process.env.NODE_ENV === 'production') {
    assertProductionAuthConfiguration();
  }
  const shadowStore = deps?.shadowPilotStore ?? new ShadowPilotWorkspaceStore();
  const extractDocumentFn = deps?.extractDocumentFn ?? extractStructuredDocument;
  const verifyVendorFn = deps?.verifyVendorFn ?? verifyVendorWithSearch;
  const worker =
    deps?.jobWorker ??
    new ProcessingJobWorker({
      resolveStorage,
      extractDocumentFn,
      dispatcher: deps?.jobDispatcher ?? createConfiguredJobDispatcher(),
      timeoutMs: deps?.jobTimeoutMs,
      retryBaseDelayMs: deps?.jobRetryBaseDelayMs,
      autoRetryOnAsyncFailure: deps?.autoRetryOnAsyncFailure,
    });

  app.locals.jobWorker = worker;
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // Baseline security headers & request correlation ID
  app.use((req: AuthRequest, res: Response, next: NextFunction) => {
    const requestId = crypto.randomUUID();
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const startedAt = Date.now();
    res.on('finish', () => {
      if (req.originalUrl.startsWith('/api/')) {
        const durationMs = Date.now() - startedAt;
        const orgMatch = /^\/api\/orgs\/(\d+)\b/.exec(req.originalUrl);
        const telemetryOrgId = orgMatch ? Number(orgMatch[1]) : null;
        metricsCollector.recordApiRequest(res.statusCode, durationMs);
        if (telemetryOrgId) {
          void recordDistributedTelemetryEvent({
            organizationId: telemetryOrgId,
            eventCategory: 'api_request',
            eventCode: `${req.method}_${res.statusCode}`,
            statusCode: res.statusCode,
            durationMs,
            idempotencyKey: `req:${requestId}`,
          }).catch(() => {});
        }
        if (res.statusCode === 401) {
          metricsCollector.recordSecurityDenial('auth');
          if (telemetryOrgId) {
            void recordDistributedTelemetryEvent({
              organizationId: telemetryOrgId,
              eventCategory: 'security_denial',
              eventCode: 'AUTH_401',
              statusCode: 401,
              idempotencyKey: `sec:${requestId}:401`,
            }).catch(() => {});
          }
        } else if (res.statusCode === 403) {
          metricsCollector.recordSecurityDenial('cross_tenant');
          if (telemetryOrgId) {
            void recordDistributedTelemetryEvent({
              organizationId: telemetryOrgId,
              eventCategory: 'security_denial',
              eventCode: 'CROSS_TENANT_403',
              statusCode: 403,
              idempotencyKey: `sec:${requestId}:403`,
            }).catch(() => {});
          }
        }
        logEvent(res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info', 'http_request', {
          requestId,
          correlationId: requestId,
          actorUid: req.user?.uid,
          operation: `${req.method} ${req.route?.path ?? req.originalUrl}`,
          route: req.originalUrl,
          method: req.method,
          statusCode: res.statusCode,
          resultStatus: res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'denied' : 'ok',
          durationMs,
        });
      }
    });
    next();
  });

  // ==========================================================================
  // Health & Readiness Checks (Milestone 5)
  // ==========================================================================

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      service: 'distributor-ap-ai',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/health/ready', async (_req: Request, res: Response) => {
    const [database, storage] = await Promise.all([
      checkDatabaseHealth(),
      resolveStorage().healthCheck(),
    ]);
    const ready = database.ok && storage.ok;
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'degraded',
      timestamp: new Date().toISOString(),
      checks: {
        database,
        storage,
      },
    });
  });

  app.get('/api/orgs/:orgId/metrics', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const metrics = await getDistributedOrganizationMetricsSnapshot(orgId);
      const alerts = evaluateOperationalAlerts(metrics);
      res.json({
        organizationId: orgId,
        metricsSource: 'postgresql_distributed',
        metrics,
        alerts,
      });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to collect operational metrics.');
    }
  });

  // ==========================================================================
  // Stateless Preview Endpoints (Hardened with Pre-Processing Security Scan)
  // ==========================================================================

  app.post('/api/ai/analyze-document', upload.single('file'), async (req: AuthRequest, res: Response) => {
    const abortController = new AbortController();
    const onClientDisconnect = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onClientDisconnect);

    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({
          error: 'Please attach a PDF, PNG, JPG, or JPEG document.',
          code: 'FILE_REQUIRED',
          errorCategory: 'INVALID_DOCUMENT',
          upstreamStatus: null,
          retryable: false,
          requestId: req.requestId,
          attempts: 0,
        });
      }

      const scan = scanUploadedDocumentSecurity(file.buffer, file.mimetype);
      if (!scan.safe) {
        return res.status(400).json({
          error: scan.reason,
          code: scan.errorCode ?? 'UNSAFE_DOCUMENT',
          errorCategory: 'INVALID_DOCUMENT',
          upstreamStatus: null,
          retryable: false,
          requestId: req.requestId,
          attempts: 0,
        });
      }

      const documentType = parseDocType(req.body?.documentType);
      const sha256Hash = computeSha256(file.buffer);
      const outcome = await extractDocumentFn(
        file.buffer,
        file.mimetype,
        file.originalname,
        documentType,
        {
          abortSignal: abortController.signal,
        },
      );

      if (abortController.signal.aborted || res.writableEnded) {
        return;
      }

      res.json({
        requestId: req.requestId,
        sha256Hash,
        originalFilename: file.originalname,
        mimeType: file.mimetype,
        fileSizeBytes: file.size,
        documentType,
        status: outcome.recommendedStatus,
        processingStatus: 'completed',
        pageCount: scan.pageCount,
        securityFlags: scan.promptInjectionSignals,
        usage: outcome.usage,
        extraction: outcome.extraction,
      });
    } catch (error) {
      const classified = classifyGeminiError(error);
      const attempts = error instanceof GeminiExtractionError ? error.attempts : 1;

      logEvent(classified.errorCategory === 'CLIENT_ABORTED' ? 'warn' : 'error', 'preview_analyze_document_failed', {
        requestId: req.requestId,
        errorCode: classified.code,
        statusCode: classified.httpStatus,
        message: classified.message,
        metadata: {
          errorCategory: classified.errorCategory,
          upstreamStatus: classified.upstreamStatus,
          retryable: classified.retryable,
          attempts,
          model: error instanceof GeminiExtractionError ? error.model : undefined,
        },
      });

      if (res.writableEnded || res.headersSent) {
        return;
      }

      res.status(classified.httpStatus).json({
        error: classified.message,
        code: classified.code,
        errorCategory: classified.errorCategory,
        upstreamStatus: classified.upstreamStatus,
        retryable: classified.retryable,
        requestId: req.requestId,
        attempts,
      });
    } finally {
      res.off('close', onClientDisconnect);
    }
  });

  app.post('/api/ai/verify-vendor', async (req: AuthRequest, res: Response) => {
    try {
      const vendorName = typeof req.body?.vendorName === 'string' ? req.body.vendorName.trim() : '';
      if (!vendorName || vendorName.length > 200) {
        return res.status(400).json({ error: 'Valid vendorName is required.' });
      }
      const vendorAddress = typeof req.body?.vendorAddress === 'string' ? req.body.vendorAddress.trim() : null;
      const vendorTaxId = typeof req.body?.vendorTaxId === 'string' ? req.body.vendorTaxId.trim() : null;

      const result = await verifyVendorFn(vendorName, vendorAddress, vendorTaxId);
      res.json({
        vendorName,
        summary: result.summary,
        sources: result.sources,
        verifiedAt: new Date().toISOString(),
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Vendor verification search failed.';
      res.status(502).json({ error: msg, code: 'VENDOR_VERIFICATION_FAILED' });
    }
  });

  // ==========================================================================
  // Authenticated Multi-Tenant PostgreSQL API Routes (RLS + RBAC Enforced)
  // ==========================================================================

  app.get('/api/session', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const user = req.user!;
      const email = user.email ?? `${user.uid}@user.local`;
      const organizations = await ensureUserAndOrganizations(user.uid, email, user.name);
      res.json({
        user: {
          uid: user.uid,
          email,
          displayName: user.name ?? null,
        },
        organizations,
      });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to initialize session workspace.');
    }
  });

  app.post('/api/organizations', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
      if (!name || name.length < 2 || name.length > 120) {
        return res.status(400).json({
          error: 'Organization name must be between 2 and 120 characters.',
        });
      }
      const org = await createOrganizationForUser(req.user!.uid, name);
      res.status(201).json(org);
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to create organization.');
    }
  });

  // Live PostgreSQL Dashboard KPI Metrics
  app.get('/api/orgs/:orgId/dashboard', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const metrics = await getOrganizationDashboardMetrics(orgId);
      res.json({ metrics });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load dashboard metrics.');
    }
  });

  // Organization Governance Settings (Dual-Approval Threshold, Daily Quotas, Retention Policy)
  app.get('/api/orgs/:orgId/governance', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const governance = await getOrgGovernanceSettings(orgId);
      res.json({ governance });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load organization governance settings.');
    }
  });

  app.patch('/api/orgs/:orgId/governance', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'manage_governance');

      const dualApprovalThreshold =
        typeof req.body?.dualApprovalThreshold === 'string'
          ? req.body.dualApprovalThreshold
          : undefined;
      if (dualApprovalThreshold !== undefined && tryParseDecimal(dualApprovalThreshold) === null) {
        return res.status(400).json({ error: 'dualApprovalThreshold must be a valid decimal string.' });
      }

      const governance = await updateOrgGovernanceSettings({
        organizationId: orgId,
        dualApprovalThreshold,
        dailyIngestLimit:
          typeof req.body?.dailyIngestLimit === 'number' ? req.body.dailyIngestLimit : undefined,
        dailyTokenBudget:
          typeof req.body?.dailyTokenBudget === 'number' ? req.body.dailyTokenBudget : undefined,
        documentRetentionDays:
          typeof req.body?.documentRetentionDays === 'number'
            ? req.body.documentRetentionDays
            : undefined,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
      });

      res.json({ governance });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to update governance settings.');
    }
  });

  app.get('/api/orgs/:orgId/documents', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const docs = await listOrganizationDocuments(orgId);
      res.json({ documents: docs });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to fetch documents.');
    }
  });

  // Real Document Ingestion Pipeline:
  // RBAC -> Pre-processing security scan -> Org quota enforcement -> Private immutable storage ->
  // Idempotent processing job -> Decoupled ProcessingJobWorker (sync or async 202) ->
  // Immutable raw snapshot + deterministic 3-way match.
  app.post(
    '/api/orgs/:orgId/documents/ingest',
    requireAuth,
    upload.single('file'),
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'ingest_document');

        const file = req.file;
        if (!file) {
          return res.status(400).json({ error: 'Document file is required.', code: 'FILE_REQUIRED' });
        }

        const scan = scanUploadedDocumentSecurity(file.buffer, file.mimetype);
        if (!scan.safe) {
          logEvent('warn', 'document_security_scan_blocked', {
            requestId: req.requestId,
            organizationId: orgId,
            actorUid: req.user!.uid,
            errorCode: scan.errorCode,
            message: scan.reason,
          });
          return res.status(400).json({
            error: scan.reason,
            code: scan.errorCode ?? 'UNSAFE_DOCUMENT',
          });
        }

        const quota = await enforceOrganizationQuotas(orgId);
        if (!quota.allowed) {
          return res.status(429).json({
            error: quota.reason,
            code: 'QUOTA_EXCEEDED',
            ingestedLast24h: quota.ingestedLast24h,
            tokensLast24h: quota.tokensLast24h,
          });
        }

        const documentType = parseDocType(req.body?.documentType);
        const sha256 = computeSha256(file.buffer);
        const isDuplicate = await hasDuplicateHashInOrg(orgId, sha256);
        const idempotencyKey =
          req.header('idempotency-key')?.trim() ||
          (typeof req.body?.idempotencyKey === 'string' ? req.body.idempotencyKey.trim() : undefined);

        const processingMode =
          String(req.query.mode ?? req.header('x-processing-mode') ?? req.body?.mode ?? 'sync')
            .trim()
            .toLowerCase() === 'async'
            ? 'async'
            : 'sync';

        const maxAttemptsRaw = Number(req.body?.maxAttempts);
        const maxAttempts =
          Number.isInteger(maxAttemptsRaw) && maxAttemptsRaw >= 1 && maxAttemptsRaw <= 10
            ? maxAttemptsRaw
            : 3;

        const storage = resolveStorage();
        const stored = await saveImmutableDocument(orgId, file.buffer, file.mimetype, {
          backend: storage,
          retentionDays: quota.settings.documentRetentionDays,
        });

        const actorUid = req.user!.uid;
        const actorEmail = req.user!.email ?? req.user!.uid;

        const pending = await createPendingDocumentRecord({
          organizationId: orgId,
          documentType,
          originalFilename: file.originalname,
          mimeType: file.mimetype,
          fileSizeBytes: file.size,
          sha256Hash: stored.sha256Hash,
          storagePath: stored.objectKey,
          storageProvider: stored.provider,
          storageBucket: stored.bucket,
          storageGeneration: stored.generation,
          retentionUntil: stored.retentionUntil,
          pageCount: scan.pageCount,
          securityFlags: scan.promptInjectionSignals,
          idempotencyKey,
          initialJobStatus: 'queued',
          maxAttempts,
          actorUid,
          actorEmail,
        });

        if (pending.replayed) {
          const [existingDoc, existingJob] = await Promise.all([
            getOrganizationDocument(orgId, pending.documentId),
            getDocumentProcessingJob(orgId, pending.documentId),
          ]);
          return res.status(200).json({
            document: existingDoc,
            job: existingJob,
            isDuplicate,
            replayed: true,
          });
        }

        if (processingMode === 'async') {
          const [queuedDoc, queuedJob] = await Promise.all([
            getOrganizationDocument(orgId, pending.documentId),
            getDocumentProcessingJob(orgId, pending.documentId),
          ]);

          await worker.enqueueAsync({
            organizationId: orgId,
            jobId: pending.jobId,
            documentId: pending.documentId,
            actorUid,
            actorEmail,
            isDuplicateHash: isDuplicate,
          });

          return res.status(202).json({
            document: queuedDoc,
            job: queuedJob,
            processingMode: 'async',
            dispatcherMode: worker.dispatcher.mode,
            isDuplicate,
            replayed: false,
            securityFlags: scan.promptInjectionSignals,
          });
        }

        // Synchronous wait mode executes through the exact same atomic ProcessingJobWorker path
        const execResult = await worker.executeJob({
          organizationId: orgId,
          jobId: pending.jobId,
          actorUid,
          actorEmail,
          isDuplicateHash: isDuplicate,
          scheduleAutoRetry: false,
        });

        if (!execResult.executed || !execResult.document) {
          const errMsg = execResult.error ?? execResult.skipReason ?? 'Document extraction failed.';
          const classified = classifyGeminiError(new Error(errMsg));
          return res.status(classified.httpStatus).json({
            error: classified.message,
            code: classified.code,
            errorCategory: classified.errorCategory,
            upstreamStatus: classified.upstreamStatus,
            retryable: classified.retryable,
            requestId: req.requestId,
            attempts: execResult.job?.attemptCount ?? 1,
            documentId: pending.documentId,
            job: execResult.job,
          });
        }

        res.status(201).json({
          document: execResult.document,
          job: execResult.job,
          processingMode: 'sync',
          isDuplicate,
          replayed: false,
          securityFlags: scan.promptInjectionSignals,
        });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to ingest document.');
      }
    },
  );

  // Background Processing Job Visibility Endpoints (Strictly Org-Scoped + RBAC)
  app.get('/api/orgs/:orgId/jobs', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const jobs = await listOrganizationProcessingJobs(orgId);
      res.json({ jobs, dispatcherMode: worker.dispatcher.mode });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load processing jobs.');
    }
  });

  app.get(
    '/api/orgs/:orgId/documents/:docId/job',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const job = await getDocumentProcessingJob(orgId, docId);
        if (!job) {
          return res.status(404).json({ error: 'Processing job not found.', code: 'JOB_NOT_FOUND' });
        }
        res.json({ job, dispatcherMode: worker.dispatcher.mode });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to load document processing job.');
      }
    },
  );

  // Protected Internal Push Worker Endpoint (for Cloud Tasks / Pub/Sub push delivery)
  app.post('/api/internal/jobs/:jobId/execute', async (req: AuthRequest, res: Response) => {
    try {
      const expectedSecret = (process.env.WORKER_SHARED_SECRET ?? '').trim();
      if (!expectedSecret) {
        return res.status(503).json({
          error: 'Internal push worker endpoint is disabled because WORKER_SHARED_SECRET is unset.',
          code: 'WORKER_SECRET_NOT_CONFIGURED',
        });
      }

      const providedSecret = (req.header('x-worker-secret') ?? '').trim();
      const expectedBuf = Buffer.from(expectedSecret, 'utf8');
      const providedBuf = Buffer.from(providedSecret, 'utf8');
      if (
        expectedBuf.length !== providedBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, providedBuf)
      ) {
        return res.status(401).json({
          error: 'Unauthorized worker dispatch request.',
          code: 'WORKER_AUTH_FAILED',
        });
      }

      const jobId = parsePositiveInt(String(req.params.jobId));
      const orgId = parsePositiveInt(String(req.body?.organizationId ?? ''));
      if (!jobId || !orgId) {
        return res.status(400).json({ error: 'Valid jobId and organizationId are required.' });
      }

      const actorUid =
        typeof req.body?.actorUid === 'string' && req.body.actorUid.trim()
          ? req.body.actorUid.trim().slice(0, 128)
          : 'system-worker';
      const actorEmail =
        typeof req.body?.actorEmail === 'string' && req.body.actorEmail.trim()
          ? req.body.actorEmail.trim().slice(0, 200)
          : 'worker@distributorap.local';

      const result = await worker.executeJob({
        organizationId: orgId,
        jobId,
        actorUid,
        actorEmail,
        isDuplicateHash: Boolean(req.body?.isDuplicateHash),
        scheduleAutoRetry: false,
      });

      if (!result.executed) {
        const status = result.skipReason === 'JOB_NOT_FOUND' ? 404 : 409;
        return res.status(status).json({
          executed: false,
          code: result.skipReason,
          job: result.job,
        });
      }

      if (result.error) {
        return res.status(result.deadLettered ? 200 : 500).json({
          executed: true,
          deadLettered: Boolean(result.deadLettered),
          error: result.error,
          job: result.job,
        });
      }

      return res.json({
        executed: true,
        document: result.document,
        job: result.job,
      });
    } catch (error) {
      return handleApiError(req, res, error, 'Internal worker job execution failed.');
    }
  });

  // Safe retry of a failed processing job without creating duplicate documents or invoices
  app.post(
    '/api/orgs/:orgId/documents/:docId/retry',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'ingest_document');

        const actorUid = req.user!.uid;
        const actorEmail = req.user!.email ?? req.user!.uid;
        const existingJob = await getDocumentProcessingJob(orgId, docId);
        if (!existingJob) {
          // Fallback to legacy retry path if a document predates processing_jobs
          const retryInfo = await beginDocumentProcessingRetry({
            organizationId: orgId,
            documentId: docId,
            actorUid,
            actorEmail,
          });
          const storage = resolveStorage();
          const bytes = await readImmutableDocument(retryInfo.storagePath, {
            organizationId: orgId,
            expectedSha256: retryInfo.sha256Hash,
            backend: storage,
          });
          const outcome = await extractDocumentFn(
            bytes,
            retryInfo.mimeType,
            retryInfo.originalFilename,
            retryInfo.documentType,
          );
          await recordAiUsageLog({
            organizationId: orgId,
            documentId: docId,
            operation: 'extract_document',
            usage: outcome.usage,
            status: 'success',
          });
          const doc = await finalizeDocumentExtraction({
            organizationId: orgId,
            documentId: docId,
            documentType: retryInfo.documentType,
            status: outcome.recommendedStatus,
            actorUid,
            actorEmail,
            extraction: outcome.extraction,
          });
          return res.json({ document: doc, attemptCount: retryInfo.attemptCount });
        }

        const processingMode =
          String(req.query.mode ?? req.header('x-processing-mode') ?? 'sync')
            .trim()
            .toLowerCase() === 'async'
            ? 'async'
            : 'sync';

        if (processingMode === 'async') {
          if (existingJob.status === 'running') throw new Error('JOB_ALREADY_RUNNING');
          if (existingJob.status === 'completed') throw new Error('JOB_ALREADY_COMPLETED');
          if (existingJob.status === 'dead_letter') throw new Error('JOB_DEAD_LETTERED');
          if (existingJob.attemptCount >= existingJob.maxAttempts) {
            throw new Error('JOB_MAX_ATTEMPTS_REACHED');
          }

          await worker.enqueueAsync({
            organizationId: orgId,
            jobId: Number(existingJob.id),
            documentId: docId,
            actorUid,
            actorEmail,
          });

          return res.status(202).json({
            queued: true,
            job: existingJob,
            processingMode: 'async',
          });
        }

        const result = await worker.executeJob({
          organizationId: orgId,
          jobId: Number(existingJob.id),
          actorUid,
          actorEmail,
          scheduleAutoRetry: false,
        });

        if (!result.executed) {
          throw new Error(result.skipReason ?? 'JOB_ALREADY_RUNNING');
        }
        if (result.error || !result.document) {
          return res.status(500).json({
            error: result.error ?? 'Failed to retry document processing.',
            code: result.deadLettered ? 'JOB_DEAD_LETTERED' : 'RETRY_FAILED',
            job: result.job,
            deadLettered: Boolean(result.deadLettered),
          });
        }

        res.json({
          document: result.document,
          job: result.job,
          attemptCount: result.job?.attemptCount ?? existingJob.attemptCount + 1,
        });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to retry document processing.');
      }
    },
  );

  // Authenticated Original File Streaming (Enforces Org Ownership + SHA-256 Integrity Check)
  app.get(
    '/api/orgs/:orgId/documents/:docId/file',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const info = await getDocumentStorageInfo(orgId, docId);
        if (!info) return res.status(404).json({ error: 'Document not found.' });

        const storage = resolveStorage();
        const bytes = await readImmutableDocument(info.storagePath, {
          organizationId: orgId,
          expectedSha256: info.sha256Hash,
          backend: storage,
        });
        res.setHeader('Content-Type', info.mimeType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader(
          'Content-Disposition',
          `inline; filename="${info.originalFilename.replace(/[^a-zA-Z0-9._-]/g, '_')}"`,
        );
        res.send(bytes);
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to retrieve original document.');
      }
    },
  );

  // Short-lived Signed URL for Private GCS Access (with authenticated stream fallback)
  app.get(
    '/api/orgs/:orgId/documents/:docId/signed-url',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const info = await getDocumentStorageInfo(orgId, docId);
        if (!info) return res.status(404).json({ error: 'Document not found.' });

        const storage = resolveStorage();
        const signedUrl = await generateDocumentSignedUrl({
          organizationId: orgId,
          objectKey: info.storagePath,
          ttlSeconds: 300,
          backend: storage,
        });

        res.json({
          signedUrl,
          expiresInSeconds: 300,
          provider: storage.provider,
          fallbackStreamPath: `/api/orgs/${orgId}/documents/${docId}/file`,
        });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to generate document access URL.');
      }
    },
  );

  // Retention-Protected Admin Document Deletion
  app.delete(
    '/api/orgs/:orgId/documents/:docId',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'delete_document');

        const info = await getDocumentStorageInfo(orgId, docId);
        if (!info) return res.status(404).json({ error: 'Document not found.' });

        const storage = resolveStorage();
        await deleteArchivedDocument({
          organizationId: orgId,
          objectKey: info.storagePath,
          retentionUntil: info.retentionUntil,
          backend: storage,
        });

        await deleteOrganizationDocumentRecord({
          organizationId: orgId,
          documentId: docId,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
          reason: 'Admin deleted document after retention expiry',
        });

        res.json({ deleted: true });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to delete document.');
      }
    },
  );

  app.patch(
    '/api/orgs/:orgId/documents/:docId/extraction',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'edit_extraction');

        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (reason.length < 3) {
          return res.status(400).json({
            error: 'An audit reason (at least 3 characters) is required for every financial modification.',
          });
        }

        const existing = await getOrganizationDocument(orgId, docId);
        if (!existing) return res.status(404).json({ error: 'Document not found.' });

        const incoming = req.body?.extraction as ExtractionRecord | undefined;
        if (!incoming) {
          return res.status(400).json({ error: 'Updated extraction payload is required.' });
        }

        const merged: ExtractionRecord = {
          ...existing.extraction,
          ...incoming,
          fieldEvidence: existing.extraction.fieldEvidence,
        };

        const validated = validateAndReconcileExtraction(existing.documentType, merged);

        const updated = await updateExtractionAudited({
          organizationId: orgId,
          documentId: docId,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
          reason,
          updatedExtraction: validated.extraction,
          nextStatus: validated.recommendedStatus,
        });

        res.json({ document: updated });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to update extraction.');
      }
    },
  );

  // Human Review & Dual-Approval Governance Endpoint
  app.post(
    '/api/orgs/:orgId/documents/:docId/review',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'approve_document');

        const decision = req.body?.decision;
        if (decision !== 'verified' && decision !== 'exception' && decision !== 'rejected') {
          return res.status(400).json({ error: 'Invalid review decision.' });
        }
        const notes = typeof req.body?.notes === 'string' ? req.body.notes.trim() : '';

        const existing = await getOrganizationDocument(orgId, docId);
        if (!existing) return res.status(404).json({ error: 'Document not found.' });

        const hasCritical = existing.extraction.issues.some((i) => i.severity === 'critical');
        if (decision === 'verified' && (hasCritical || !existing.extraction.mathVerified) && notes.length < 8) {
          return res.status(400).json({
            error:
              'Unresolved math or missing-field exceptions exist. Fix the discrepancy or enter a detailed human override justification (min 8 chars).',
          });
        }
        if ((decision === 'exception' || decision === 'rejected') && notes.length < 3) {
          return res.status(400).json({ error: 'Please provide a reason note for flagging or rejecting.' });
        }

        const result = await recordHumanReviewDecision({
          organizationId: orgId,
          documentId: docId,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
          actorRole: role,
          decision,
          notes: notes || 'Human AP reviewer verified against source document.',
        });

        res.json({
          document: result.document,
          approvalStage: result.approvalStage,
          dualApprovalRequired: result.dualApprovalRequired,
        });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to record review decision.');
      }
    },
  );

  app.post(
    '/api/orgs/:orgId/documents/:docId/verify-vendor',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const docId = parsePositiveInt(String(req.params.docId));
        if (!orgId || !docId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const doc = await getOrganizationDocument(orgId, docId);
        if (!doc) return res.status(404).json({ error: 'Document not found.' });
        if (!doc.extraction.vendorName) {
          return res.status(400).json({ error: 'Vendor name is required before running verification search.' });
        }

        const result = await verifyVendorFn(
          doc.extraction.vendorName,
          doc.extraction.vendorAddress,
          doc.extraction.vendorTaxId,
        );

        await recordAiUsageLog({
          organizationId: orgId,
          documentId: docId,
          operation: 'verify_vendor',
          usage: result.usage,
          status: 'success',
        }).catch(() => {});

        await saveVendorVerificationRecord({
          organizationId: orgId,
          documentId: docId,
          vendorName: doc.extraction.vendorName,
          summary: result.summary,
          sources: result.sources,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });

        res.json({
          vendorVerification: {
            vendorName: doc.extraction.vendorName,
            summary: result.summary,
            sources: result.sources,
            verifiedAt: new Date().toISOString(),
            verifiedByEmail: req.user!.email ?? req.user!.uid,
          },
        });
      } catch (error) {
        return handleApiError(req, res, error, 'Vendor verification failed.');
      }
    },
  );

  // ==========================================================================
  // Three-Way Matching, Unit Conversions & Exception Queue Endpoints
  // ==========================================================================

  app.get('/api/orgs/:orgId/matching', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const results = await listOrganizationMatchResults(orgId);
      res.json({ matchResults: results });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load match results.');
    }
  });

  app.get('/api/orgs/:orgId/ai-analytics', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const rawDays = typeof req.query.days === 'string' ? Number(req.query.days) : 30;
      const days = Number.isFinite(rawDays) && rawDays >= 1 ? rawDays : 30;
      const analytics = await getOrganizationAiCostAndPerformanceAnalytics(orgId, { days });
      res.json({ analytics });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load AI cost and performance analytics.');
    }
  });

  // ==========================================================================
  // Phase 4.4 — Isolated Shadow Pilot Evaluation Endpoints (Non-Posting)
  // ==========================================================================

  app.get('/api/orgs/:orgId/shadow-pilot/workspace', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const shadowOrgSlug = `shadow-org-${orgId}`;
      const [documents, runs, auditLogs] = await Promise.all([
        shadowStore.listDocuments(shadowOrgSlug, { numericOrganizationId: orgId }),
        shadowStore.listShadowRuns(shadowOrgSlug, orgId),
        shadowStore.listAuditLogs(shadowOrgSlug, orgId),
      ]);
      res.json({
        evaluationMode: 'shadow_pilot',
        autonomousPostingEnabled: false,
        organizationId: orgId,
        shadowOrgSlug,
        documents,
        runs,
        auditLogs,
      });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load shadow pilot evaluation workspace.');
    }
  });

  app.post(
    '/api/orgs/:orgId/shadow-pilot/ingest',
    requireAuth,
    upload.single('file'),
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'ingest_document');

        if (!req.file || req.file.buffer.length === 0) {
          return res.status(400).json({ error: 'No uploaded document file found.' });
        }

        const documentType = parseDocType(req.body?.documentType);
        const packetId =
          typeof req.body?.packetId === 'string' && req.body.packetId.trim()
            ? req.body.packetId.trim().slice(0, 80)
            : `SHD-PKT-${Date.now()}`;
        const modelOverride =
          typeof req.body?.modelOverride === 'string' && req.body.modelOverride.trim()
            ? req.body.modelOverride.trim()
            : undefined;

        const provenance: ShadowDocumentProvenance = {
          sourceOrigin:
            req.body?.sourceOrigin === 'authorized_redacted_external'
              ? 'authorized_redacted_external'
              : ('internal_sandbox_fixture' as ShadowSourceOrigin),
          authorizationAttested:
            req.body?.authorizationAttested === true || req.body?.authorizationAttested === 'true',
          redactionAttested:
            req.body?.redactionAttested === true || req.body?.redactionAttested === 'true',
          dpaReference: typeof req.body?.dpaReference === 'string' ? req.body.dpaReference.trim() || null : null,
          authorizedBy:
            typeof req.body?.authorizedBy === 'string' && req.body.authorizedBy.trim()
              ? req.body.authorizedBy.trim()
              : (req.user!.email ?? req.user!.uid),
          responsibleReviewer:
            typeof req.body?.responsibleReviewer === 'string' && req.body.responsibleReviewer.trim()
              ? req.body.responsibleReviewer.trim()
              : (req.user!.email ?? req.user!.uid),
          participatingOrgLabel:
            typeof req.body?.participatingOrgLabel === 'string' && req.body.participatingOrgLabel.trim()
              ? req.body.participatingOrgLabel.trim()
              : `org-${orgId}`,
          supplierAlias:
            typeof req.body?.supplierAlias === 'string' && req.body.supplierAlias.trim()
              ? req.body.supplierAlias.trim()
              : 'Redacted Supplier',
          documentCategory: (typeof req.body?.documentCategory === 'string' && req.body.documentCategory.trim()
            ? req.body.documentCategory.trim()
            : 'clean_digital') as ShadowDocumentCategory,
          layoutNotes: typeof req.body?.layoutNotes === 'string' ? req.body.layoutNotes.trim() : undefined,
        };

        const scan = scanUploadedDocumentSecurity(req.file.buffer, req.file.mimetype);
        if (!scan.safe) {
          return res.status(400).json({
            error: scan.reason ?? 'Document rejected by security pre-scan.',
            code: scan.errorCode ?? 'MALFORMED_DOCUMENT',
          });
        }

        const quotaCheck = await enforceOrganizationQuotas(orgId);
        if (!quotaCheck.allowed) {
          return res.status(429).json({
            error: quotaCheck.reason ?? 'Organization daily ingestion or token quota exceeded.',
            code: 'ORG_QUOTA_EXCEEDED',
          });
        }

        const shadowOrgSlug = `shadow-org-${orgId}`;
        const normalizedMime = (
          req.file.mimetype.toLowerCase() === 'image/jpg' ? 'image/jpeg' : req.file.mimetype.toLowerCase()
        ) as 'application/pdf' | 'image/png' | 'image/jpeg';

        let rawAiExtraction: ExtractionRecord | null = null;
        let aiUsage: {
          model: string;
          fallbackUsed: boolean;
          attempts: number;
          latencyMs: number;
          promptTokens: number;
          outputTokens: number;
          thoughtsTokens: number;
          cachedTokens: number;
          totalTokens: number;
          status: 'success' | 'error';
          errorCode: string | null;
        } = {
          model: modelOverride ?? 'gemini-4-hydrogen',
          fallbackUsed: false,
          attempts: 1,
          latencyMs: 0,
          promptTokens: 0,
          outputTokens: 0,
          thoughtsTokens: 0,
          cachedTokens: 0,
          totalTokens: 0,
          status: 'error',
          errorCode: null,
        };

        try {
          const outcome = await extractDocumentFn(
            req.file.buffer,
            normalizedMime,
            req.file.originalname,
            documentType,
            { modelOverride },
          );
          rawAiExtraction = outcome.extraction;
          aiUsage = {
            model: outcome.usage.model,
            fallbackUsed: outcome.usage.fallbackUsed ?? false,
            attempts: outcome.usage.attempts,
            latencyMs: outcome.usage.latencyMs,
            promptTokens: outcome.usage.promptTokens,
            outputTokens: outcome.usage.outputTokens,
            thoughtsTokens: outcome.usage.thoughtsTokens ?? 0,
            cachedTokens: outcome.usage.cachedTokens ?? 0,
            totalTokens: outcome.usage.totalTokens,
            status: 'success',
            errorCode: null,
          };
          await recordAiUsageLog({
            organizationId: orgId,
            documentId: null,
            operation: 'extract_document',
            usage: outcome.usage,
            status: 'success',
          }).catch(() => {});
        } catch (err) {
          const classified = classifyGeminiError(err);
          aiUsage = {
            ...aiUsage,
            status: 'error',
            errorCode: classified.code,
          };
        }

        const doc = await shadowStore.ingestShadowDocument({
          organizationSlug: shadowOrgSlug,
          numericOrganizationId: orgId,
          packetId,
          documentType,
          originalFilename: req.file.originalname,
          mimeType: normalizedMime,
          fileBuffer: req.file.buffer,
          expectedSha256Hash:
            typeof req.body?.expectedSha256Hash === 'string'
              ? req.body.expectedSha256Hash.trim() || null
              : null,
          idempotencyKey:
            typeof req.header('idempotency-key') === 'string' && req.header('idempotency-key')?.trim()
              ? req.header('idempotency-key')!.trim()
              : typeof req.body?.idempotencyKey === 'string'
                ? req.body.idempotencyKey.trim() || null
                : null,
          pageCount: scan.pageCount ?? 1,
          provenance,
          rawAiExtraction,
          aiUsage,
          blobBackend: resolveStorage(),
          requirePartnerOnboarding:
            req.body?.requirePartnerOnboarding === true ||
            req.body?.requirePartnerOnboarding === 'true',
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });

        res.status(201).json({
          shadowDocument: doc,
          evaluationMode: 'shadow_pilot',
          autonomousPostingBlocked: true,
        });
      } catch (error: unknown) {
        if (
          error instanceof Error &&
          error.message.startsWith('EXTERNAL_PILOT_READINESS_BLOCKED:')
        ) {
          return res
            .status(403)
            .json({ error: error.message, code: 'EXTERNAL_PILOT_READINESS_BLOCKED' });
        }
        if (
          error instanceof Error &&
          (error.message.startsWith('SHADOW_INTAKE_') ||
            error.message.startsWith('PILOT_ONBOARDING_INCOMPLETE:'))
        ) {
          return res.status(400).json({ error: error.message, code: error.message.split(':')[0] });
        }
        return handleApiError(req, res, error, 'Shadow pilot document intake failed.');
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/shadow-pilot/readiness',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const readiness = await shadowStore.evaluateExternalReadiness({
          organizationSlug: `shadow-org-${orgId}`,
          numericOrganizationId: orgId,
          organizationAuthorized: true,
          blobBackend: resolveStorage(),
        });
        res.json({ organizationId: orgId, readiness });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to evaluate external pilot readiness.');
      }
    },
  );

  app.get(
    '/api/orgs/:orgId/shadow-pilot/documents/:shadowDocId/signed-url',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const result = await shadowStore.generateShadowSignedUrl({
          organizationSlug: `shadow-org-${orgId}`,
          numericOrganizationId: orgId,
          shadowDocId: String(req.params.shadowDocId),
          blobBackend: resolveStorage(),
        });
        res.json(result);
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('not found')) {
          return res.status(404).json({ error: error.message });
        }
        return handleApiError(req, res, error, 'Failed to generate shadow signed URL.');
      }
    },
  );

  app.put(
    '/api/orgs/:orgId/shadow-pilot/documents/:shadowDocId/legal-hold',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'manage_governance');

        const legalHold = req.body?.legalHold === true;
        const reason =
          typeof req.body?.reason === 'string' && req.body.reason.trim()
            ? req.body.reason.trim()
            : 'Governance compliance hold update';

        await shadowStore.setLegalHold({
          organizationSlug: `shadow-org-${orgId}`,
          numericOrganizationId: orgId,
          shadowDocId: String(req.params.shadowDocId),
          legalHold,
          reason,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });
        res.json({ updated: true, legalHold });
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('not found')) {
          return res.status(404).json({ error: error.message });
        }
        return handleApiError(req, res, error, 'Failed to update legal hold status.');
      }
    },
  );

  app.put(
    '/api/orgs/:orgId/shadow-pilot/documents/:shadowDocId/ground-truth',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'edit_extraction');

        const shadowDocId = String(req.params.shadowDocId);
        const humanGroundTruth = req.body?.humanGroundTruth as ShadowHumanGroundTruth | undefined;
        if (!humanGroundTruth || !humanGroundTruth.workload) {
          return res.status(400).json({
            error: 'humanGroundTruth with workload timing metadata is required.',
          });
        }

        const updated = await shadowStore.saveHumanGroundTruth({
          organizationSlug: `shadow-org-${orgId}`,
          numericOrganizationId: orgId,
          shadowDocId,
          humanGroundTruth,
          correctedExtraction: (req.body?.correctedExtraction as ExtractionRecord | null) ?? null,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });

        res.json({ shadowDocument: updated });
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes('not found')) {
          return res.status(404).json({ error: error.message });
        }
        return handleApiError(req, res, error, 'Failed to save human-verified ground truth.');
      }
    },
  );

  app.post('/api/orgs/:orgId/shadow-pilot/runs', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'run_matching');

      const unitConversions = await listOrganizationUnitConversions(orgId);
      const report = await shadowStore.executeShadowRun({
        organizationSlug: `shadow-org-${orgId}`,
        numericOrganizationId: orgId,
        runId: typeof req.body?.runId === 'string' ? req.body.runId.trim() || undefined : undefined,
        unitConversions,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
      });
      res.status(201).json({ report });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to execute shadow pilot evaluation run.');
    }
  });

  app.post(
    '/api/orgs/:orgId/shadow-pilot/reconcile-uploads',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'manage_governance');

        const staleAfterMs =
          typeof req.body?.staleAfterMs === 'number' && Number.isFinite(req.body.staleAfterMs)
            ? Math.max(0, req.body.staleAfterMs)
            : undefined;

        const reconciliation = await shadowStore.reconcileShadowUploadStates({
          organizationSlug: `shadow-org-${orgId}`,
          numericOrganizationId: orgId,
          staleAfterMs,
          blobBackend: resolveStorage(),
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });
        res.json({ reconciliation });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to reconcile shadow upload states.');
      }
    },
  );

  app.delete(
    '/api/orgs/:orgId/shadow-pilot/documents/:shadowDocId',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'delete_document');

        await shadowStore.deleteShadowDocument({
          organizationSlug: `shadow-org-${orgId}`,
          numericOrganizationId: orgId,
          shadowDocId: String(req.params.shadowDocId),
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
          reason: typeof req.body?.reason === 'string' ? req.body.reason : 'Admin deletion request',
          blobBackend: resolveStorage(),
        });
        res.json({ deleted: true });
      } catch (error: unknown) {
        if (error instanceof Error && error.message.startsWith('LEGAL_HOLD_ACTIVE:')) {
          metricsCollector.recordSecurityDenial('retention');
          return res.status(409).json({ error: error.message, code: 'LEGAL_HOLD_ACTIVE' });
        }
        if (error instanceof Error && error.message.startsWith('RETENTION_LOCK_ACTIVE:')) {
          metricsCollector.recordSecurityDenial('retention');
          return res.status(409).json({ error: error.message, code: 'RETENTION_LOCK_ACTIVE' });
        }
        if (error instanceof Error && error.message.includes('not found')) {
          return res.status(404).json({ error: error.message });
        }
        return handleApiError(req, res, error, 'Failed to delete shadow pilot document.');
      }
    },
  );

  app.get('/api/orgs/:orgId/shadow-pilot/onboarding', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const onboarding = await shadowStore.getPartnerOnboarding(`shadow-org-${orgId}`, orgId);
      res.json({ onboarding });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load partner onboarding record.');
    }
  });

  app.put('/api/orgs/:orgId/shadow-pilot/onboarding', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'manage_governance');

      const incoming = req.body?.onboarding as DesignPartnerOnboardingRecord | undefined;
      if (!incoming || !incoming.checklist) {
        return res.status(400).json({ error: 'Onboarding payload with checklist is required.' });
      }

      const result = await shadowStore.savePartnerOnboarding({
        organizationSlug: `shadow-org-${orgId}`,
        numericOrganizationId: orgId,
        onboarding: incoming,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
      });
      res.json(result);
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to update partner onboarding record.');
    }
  });

  app.get('/api/orgs/:orgId/shadow-pilot/roi-and-acceptance', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const unitConversions = await listOrganizationUnitConversions(orgId);
      const data = await shadowStore.generatePartnerRoiAndAcceptance({
        organizationSlug: `shadow-org-${orgId}`,
        numericOrganizationId: orgId,
        runId: typeof req.query.runId === 'string' ? req.query.runId : undefined,
        unitConversions,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
      });
      res.json(data);
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to generate customer ROI and acceptance scorecard.');
    }
  });

  app.post('/api/orgs/:orgId/matching/run', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'run_matching');

      const tolerances = parseTolerances(req.body?.tolerances);
      const results = await recomputeOrganizationMatching(orgId, tolerances, {
        uid: req.user!.uid,
        email: req.user!.email ?? req.user!.uid,
      });

      res.json({ matchResults: results });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to execute three-way matching.');
    }
  });

  app.get('/api/orgs/:orgId/exceptions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const category = typeof req.query.category === 'string' ? req.query.category : undefined;
      const reviewStatus = typeof req.query.reviewStatus === 'string' ? req.query.reviewStatus : undefined;

      const list = await listOrganizationExceptions(orgId, { category, reviewStatus });
      res.json({ exceptions: list });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load exceptions.');
    }
  });

  app.post(
    '/api/orgs/:orgId/exceptions/:exceptionId/resolve',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const exceptionId = parsePositiveInt(String(req.params.exceptionId));
        if (!orgId || !exceptionId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);

        const reviewStatus = req.body?.reviewStatus as ExceptionReviewStatus;
        if (!VALID_EXCEPTION_STATUSES.has(reviewStatus)) {
          return res.status(400).json({ error: 'Invalid exception review status.' });
        }

        assertOrgPermission(
          role,
          reviewStatus === 'overridden' ? 'override_exception' : 'resolve_exception',
        );

        const resolutionNotes =
          typeof req.body?.resolutionNotes === 'string' ? req.body.resolutionNotes.trim() : '';
        if (resolutionNotes.length < 4) {
          return res.status(400).json({
            error: 'Please enter resolution notes (at least 4 characters) for the audit trail.',
          });
        }

        const updated = await resolveOrganizationException({
          organizationId: orgId,
          exceptionId,
          reviewStatus,
          resolutionNotes,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });

        res.json({ exception: updated });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to update exception status.');
      }
    },
  );

  app.get('/api/orgs/:orgId/unit-conversions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const rules = await listOrganizationUnitConversions(orgId);
      res.json({ unitConversions: rules });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load unit conversions.');
    }
  });

  app.post('/api/orgs/:orgId/unit-conversions', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'manage_uom');

      const fromUom = typeof req.body?.fromUom === 'string' ? req.body.fromUom.trim() : '';
      const toUom = typeof req.body?.toUom === 'string' ? req.body.toUom.trim() : '';
      const multiplier = typeof req.body?.multiplier === 'string' ? req.body.multiplier.trim() : '';
      const sku = typeof req.body?.sku === 'string' && req.body.sku.trim() ? req.body.sku.trim() : null;

      if (!fromUom || !toUom || !multiplier) {
        return res.status(400).json({ error: 'fromUom, toUom, and positive multiplier are required.' });
      }

      const rule = await createUnitConversionRule({
        organizationId: orgId,
        sku,
        fromUom,
        toUom,
        multiplier,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
      });

      res.status(201).json({ unitConversion: rule });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === 'FORBIDDEN_ORG_ACCESS' || error.message.startsWith('INSUFFICIENT_ROLE:'))
      ) {
        return handleApiError(req, res, error, 'Access denied.');
      }
      const msg = error instanceof Error ? error.message : 'Failed to create unit conversion.';
      res.status(400).json({ error: msg });
    }
  });

  app.delete(
    '/api/orgs/:orgId/unit-conversions/:ruleId',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const ruleId = parsePositiveInt(String(req.params.ruleId));
        if (!orgId || !ruleId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'manage_uom');

        await deleteUnitConversionRule({
          organizationId: orgId,
          ruleId,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });

        res.json({ deleted: true });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to delete unit conversion.');
      }
    },
  );

  app.get('/api/orgs/:orgId/audit-logs', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const logs = await listOrganizationAuditLogs(orgId);
      res.json({ auditLogs: logs });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load audit trail.');
    }
  });

  // ==========================================================================
  // Accounting Export Governance & Reconciliation (Milestone 6)
  // ==========================================================================

  app.get('/api/orgs/:orgId/exports/qbo/status', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      res.json({ qbo: getQboSandboxConfig() });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to check QBO sandbox configuration.');
    }
  });

  app.get('/api/orgs/:orgId/exports/batches', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'read');

      const batches = await listOrganizationExportBatches(orgId);
      res.json({ batches });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to load export batches.');
    }
  });

  app.get(
    '/api/orgs/:orgId/exports/batches/:batchId',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const batchId = parsePositiveInt(String(req.params.batchId));
        if (!orgId || !batchId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'read');

        const batch = await getOrganizationExportBatch(orgId, batchId);
        if (!batch) {
          return res.status(404).json({ error: 'Export batch not found.' });
        }
        res.json({ batch });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to retrieve export batch.');
      }
    },
  );

  app.post('/api/orgs/:orgId/exports/batches', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'export_accounting');

      const format = req.body?.format === 'json' ? 'json' : 'csv';
      const rawKey = req.header('idempotency-key') || req.body?.idempotencyKey;
      const idempotencyKey =
        typeof rawKey === 'string' && rawKey.trim().length > 0
          ? rawKey.trim()
          : `batch-${crypto.randomUUID()}`;

      const documentIds = Array.isArray(req.body?.documentIds)
        ? req.body.documentIds
            .map((v: unknown) => Number(v))
            .filter((n: number) => Number.isInteger(n) && n > 0)
        : undefined;

      const { batch, replayed } = await createIdempotentExportBatch({
        organizationId: orgId,
        format,
        idempotencyKey,
        documentIds,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
      });

      res.status(replayed ? 200 : 201).json({ batch, replayed });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to create export batch.');
    }
  });

  app.post(
    '/api/orgs/:orgId/exports/batches/:batchId/reconcile',
    requireAuth,
    async (req: AuthRequest, res: Response) => {
      try {
        const orgId = parsePositiveInt(String(req.params.orgId));
        const batchId = parsePositiveInt(String(req.params.batchId));
        if (!orgId || !batchId) return res.status(400).json({ error: 'Invalid ID.' });
        const role = await assertOrgMembership(req.user!.uid, orgId);
        assertOrgPermission(role, 'reconcile_export');

        const status = req.body?.status === 'failed' ? 'failed' : 'reconciled';
        const externalSystemRef =
          typeof req.body?.externalSystemRef === 'string'
            ? req.body.externalSystemRef.trim().slice(0, 128)
            : null;
        const errorMessage =
          typeof req.body?.errorMessage === 'string'
            ? req.body.errorMessage.trim().slice(0, 500)
            : null;

        const batch = await reconcileExportBatch({
          organizationId: orgId,
          batchId,
          status,
          externalSystemRef,
          errorMessage,
          actorUid: req.user!.uid,
          actorEmail: req.user!.email ?? req.user!.uid,
        });

        res.json({ batch });
      } catch (error) {
        return handleApiError(req, res, error, 'Failed to reconcile export batch.');
      }
    },
  );

  // Backward-compatible direct export endpoints (now RBAC-gated)
  app.get('/api/orgs/:orgId/exports', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'export_accounting');

      const format = req.query.format === 'json' ? 'json' : 'csv';
      const allDocs = await listOrganizationDocuments(orgId);
      const verifiedDocs = allDocs.filter((d) => d.status === 'verified');

      await logExportAuditEntry({
        organizationId: orgId,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
        format,
        documentIds: verifiedDocs.map((d) => d.id),
      });

      if (format === 'json') {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.send(buildVerifiedAccountingJson(verifiedDocs));
      } else {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.send(buildVerifiedAccountingCsv(verifiedDocs));
      }
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to generate accounting export.');
    }
  });

  app.post('/api/orgs/:orgId/exports/log', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      const orgId = parsePositiveInt(String(req.params.orgId));
      if (!orgId) return res.status(400).json({ error: 'Invalid organization ID.' });
      const role = await assertOrgMembership(req.user!.uid, orgId);
      assertOrgPermission(role, 'export_accounting');

      const format = req.body?.format === 'json' ? 'json' : 'csv';
      const documentIds = Array.isArray(req.body?.documentIds)
        ? req.body.documentIds.map(String).slice(0, 500)
        : [];

      await logExportAuditEntry({
        organizationId: orgId,
        actorUid: req.user!.uid,
        actorEmail: req.user!.email ?? req.user!.uid,
        format,
        documentIds,
      });

      res.json({ logged: true });
    } catch (error) {
      return handleApiError(req, res, error, 'Failed to record export audit entry.');
    }
  });

  // Multer / upload error middleware returning clean JSON errors instead of HTML stack traces
  app.use((err: unknown, req: AuthRequest, res: Response, next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: 'Uploaded file exceeds the 15 MB limit.',
          code: 'FILE_TOO_LARGE',
          errorCategory: 'INVALID_DOCUMENT',
          upstreamStatus: null,
          retryable: false,
          requestId: req.requestId,
          attempts: 0,
        });
      }
      return res.status(400).json({
        error: `File upload error: ${err.message}`,
        code: 'UPLOAD_ERROR',
        errorCategory: 'INVALID_DOCUMENT',
        upstreamStatus: null,
        retryable: false,
        requestId: req.requestId,
        attempts: 0,
      });
    }
    return next(err);
  });

  return app;
}
