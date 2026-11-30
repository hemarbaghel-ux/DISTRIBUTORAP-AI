import crypto from 'node:crypto';
import path from 'node:path';
import {
  computeSha256,
  generateDocumentSignedUrl,
  LocalDevStorageBackend,
  readImmutableDocument,
  StorageBackend,
  StorageError,
} from './storageService.ts';
import { metricsCollector } from './observabilityMetrics.ts';
import { checkDatabaseHealth } from '../db/index.ts';
import { recordDistributedTelemetryEvent } from '../db/telemetryRepository.ts';
import {
  beginShadowDocumentUploadDb,
  claimIncompleteShadowUploadsForReconcileDb,
  commitShadowDocumentUploadDb,
  getActiveShadowOnboardingDb,
  getShadowDocumentByUidDb,
  listShadowAuditLogsDb,
  listShadowDocumentsDb,
  listShadowRunsDb,
  markShadowOrphanCleanedDb,
  markShadowUploadFailedDb,
  recordAlternateShadowModelRunDb,
  recordShadowDeletionAttemptFailureDb,
  resolveOrgIdByShadowSlug,
  saveShadowEvaluationRunDb,
  saveShadowHumanGroundTruthDb,
  setShadowDocumentLegalHoldDb,
  softDeleteShadowDocumentDb,
  upsertVersionedShadowOnboardingDb,
} from '../db/shadowPilotRepository.ts';
import {
  assertShadowIntakeAuthorized,
  evaluateShadowPilotCorpus,
  ShadowDocumentProvenance,
  ShadowHumanGroundTruth,
  ShadowPilotDocumentRecord,
  ShadowPilotEvaluationRunReport,
} from '../lib/shadowPilot.ts';
import {
  assertExternalPilotReady,
  assertPartnerReadyForShadowIntake,
  computeCustomerPilotRoiReport,
  CustomerPilotRoiReport,
  DesignPartnerOnboardingRecord,
  evaluateExternalPilotReadiness,
  evaluatePilotAcceptance,
  ExternalPilotReadinessAssessment,
  PilotAcceptanceEvaluation,
} from '../lib/pilotActivation.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { DocumentType, ExtractionRecord, UnitConversionRule } from '../types/ap.ts';

export interface ShadowAuditEntry {
  id: string;
  organizationSlug: string;
  shadowDocId: string | null;
  actorUid: string;
  actorEmail: string;
  action: string;
  reason: string;
  createdAt: string;
}

const DEFAULT_SHADOW_ROOT = path.resolve(process.cwd(), 'workspace', 'shadow-pilot');

function sanitizeOrgSlug(slug: string): string {
  const clean = slug.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  if (!clean) throw new Error('Invalid shadow pilot organization slug.');
  return clean;
}

export class ShadowPilotWorkspaceStore {
  private readonly rootDir: string;
  private readonly allowLocalExternalForTest: boolean;
  private readonly blobBackend?: StorageBackend;
  private readonly localSandboxBackend: LocalDevStorageBackend;

  constructor(
    rootDirOrOptions?:
      | string
      | {
          rootDir?: string;
          blobBackend?: StorageBackend;
          allowLocalExternalForTest?: boolean;
        },
  ) {
    if (typeof rootDirOrOptions === 'string') {
      this.rootDir = path.resolve(rootDirOrOptions);
      this.allowLocalExternalForTest = false;
    } else {
      this.rootDir = path.resolve(rootDirOrOptions?.rootDir ?? DEFAULT_SHADOW_ROOT);
      this.blobBackend = rootDirOrOptions?.blobBackend;
      this.allowLocalExternalForTest = Boolean(rootDirOrOptions?.allowLocalExternalForTest);
    }
    this.localSandboxBackend = new LocalDevStorageBackend(path.join(this.rootDir, 'blobs'));
  }

  private async resolveOrgId(orgSlug: string, numericOrganizationId?: number): Promise<number> {
    if (
      typeof numericOrganizationId === 'number' &&
      Number.isFinite(numericOrganizationId) &&
      numericOrganizationId > 0
    ) {
      return numericOrganizationId;
    }
    return resolveOrgIdByShadowSlug(sanitizeOrgSlug(orgSlug));
  }

  private pickStorageBackend(override?: StorageBackend): StorageBackend {
    return override ?? this.blobBackend ?? this.localSandboxBackend;
  }

  async getPartnerOnboarding(
    orgSlug: string,
    numericOrganizationId?: number,
  ): Promise<DesignPartnerOnboardingRecord | null> {
    const orgId = await this.resolveOrgId(orgSlug, numericOrganizationId);
    return getActiveShadowOnboardingDb(orgId);
  }

  async savePartnerOnboarding(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    onboarding: DesignPartnerOnboardingRecord;
    actorUid: string;
    actorEmail: string;
  }): Promise<{
    onboarding: DesignPartnerOnboardingRecord;
    version: number;
    validation: { readyForIntake: boolean; missingSteps: string[] };
  }> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    return upsertVersionedShadowOnboardingDb({
      organizationId: orgId,
      partnerSlug: cleanSlug,
      onboarding: params.onboarding,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
    });
  }

  async listDocuments(
    orgSlug: string,
    options?: { includeSoftDeleted?: boolean; numericOrganizationId?: number },
  ): Promise<ShadowPilotDocumentRecord[]> {
    const cleanSlug = sanitizeOrgSlug(orgSlug);
    const orgId = await this.resolveOrgId(cleanSlug, options?.numericOrganizationId);
    return listShadowDocumentsDb(orgId, cleanSlug, {
      includeSoftDeleted: options?.includeSoftDeleted,
    });
  }

  async listAuditLogs(
    orgSlug: string,
    numericOrganizationId?: number,
  ): Promise<ShadowAuditEntry[]> {
    const cleanSlug = sanitizeOrgSlug(orgSlug);
    const orgId = await this.resolveOrgId(cleanSlug, numericOrganizationId);
    const entries = await listShadowAuditLogsDb(orgId, cleanSlug);
    return entries.map((e) => ({
      id: e.id,
      organizationSlug: e.organizationSlug,
      shadowDocId: e.shadowDocId,
      actorUid: e.actorUid,
      actorEmail: e.actorEmail,
      action: e.action,
      reason: e.reason,
      createdAt: e.createdAt,
    }));
  }

  async ingestShadowDocument(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    packetId: string;
    documentType: DocumentType;
    originalFilename: string;
    mimeType: 'application/pdf' | 'image/png' | 'image/jpeg';
    fileBuffer: Buffer;
    expectedSha256Hash?: string | null;
    idempotencyKey?: string | null;
    pageCount: number;
    retentionDays?: number;
    provenance: ShadowDocumentProvenance;
    rawAiExtraction: ExtractionRecord | null;
    aiUsage: ShadowPilotDocumentRecord['aiUsage'];
    blobBackend?: StorageBackend;
    requirePartnerOnboarding?: boolean;
    actorUid: string;
    actorEmail: string;
  }): Promise<ShadowPilotDocumentRecord> {
    assertShadowIntakeAuthorized(params.provenance);
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);

    if (params.requirePartnerOnboarding) {
      const onboarding = await this.getPartnerOnboarding(cleanSlug, orgId);
      if (!onboarding) {
        throw new Error(
          `PILOT_ONBOARDING_INCOMPLETE: Design partner "${cleanSlug}" has not completed discovery and onboarding.`,
        );
      }
      assertPartnerReadyForShadowIntake(onboarding);
    }

    const sha256Hash = computeSha256(params.fileBuffer);
    if (
      params.expectedSha256Hash &&
      params.expectedSha256Hash.trim().toLowerCase() !== sha256Hash.toLowerCase()
    ) {
      throw new Error(
        `SHADOW_INTAKE_HASH_MISMATCH: Uploaded document SHA-256 (${sha256Hash}) does not match provided hash (${params.expectedSha256Hash}).`,
      );
    }

    const activeBackend = this.pickStorageBackend(params.blobBackend);
    const isSecureGcsBackend = activeBackend.provider === 'gcs';

    // Milestone 3 safeguard: never persist real external customer documents outside private GCS
    if (
      params.provenance.sourceOrigin === 'authorized_redacted_external' &&
      !isSecureGcsBackend &&
      !this.allowLocalExternalForTest
    ) {
      throw new Error(
        'SHADOW_INTAKE_INSECURE_STORAGE: Real authorized customer documents cannot be stored in an unsecured local-only workspace. Configure private GCS storage before external customer intake.',
      );
    }

    // Workstream E safeguard: server-enforced full readiness gate on external customer intake
    if (
      params.provenance.sourceOrigin === 'authorized_redacted_external' &&
      !this.allowLocalExternalForTest
    ) {
      const readiness = await this.evaluateExternalReadiness({
        organizationSlug: cleanSlug,
        numericOrganizationId: orgId,
        organizationAuthorized: true,
        blobBackend: activeBackend,
      });
      assertExternalPilotReady({
        organizationAuthorized: true,
        onboarding: await this.getPartnerOnboarding(cleanSlug, orgId),
        storageProvider: activeBackend.provider,
        storageHealthy: readiness.gates.find((g) => g.gate === 'production_gcs_storage')?.passed ?? false,
        approvedCloudSqlBackend:
          readiness.gates.find((g) => g.gate === 'approved_cloud_sql_backend')?.passed ?? false,
        databaseHealthy:
          readiness.gates.find((g) => g.gate === 'approved_cloud_sql_backend')?.passed ?? false,
        forceRlsVerified:
          readiness.gates.find((g) => g.gate === 'security_controls_verified')?.passed ?? false,
        backupRestoreVerifiedAt: process.env.SHADOW_BACKUP_VERIFIED_AT ?? null,
        monitoringConfigured: process.env.SHADOW_MONITORING_CONFIGURED === 'true',
        incidentResponseContact: process.env.INCIDENT_RESPONSE_CONTACT ?? null,
        humanReviewWorkflowEnabled: true,
        autonomousPostingDisabled: true,
      });
    }

    const shadowDocId = `SDOC-${crypto.randomBytes(6).toString('hex')}`;
    const ext =
      params.mimeType === 'image/png'
        ? 'png'
        : params.mimeType === 'image/jpeg'
          ? 'jpg'
          : 'pdf';
    const retentionDays = Math.max(1, params.retentionDays ?? 90);
    const retentionUntilDate = new Date(Date.now() + retentionDays * 86_400_000);
    const storageObjectKey = `orgs/${orgId}/shadow-pilot/${shadowDocId}/v1_${sha256Hash.slice(0, 12)}.${ext}`;

    // Phase 1: Insert durable DB metadata record in 'uploading' state (handles idempotency deduplication)
    const { id: documentDbId, existingCommitted } = await beginShadowDocumentUploadDb({
      organizationId: orgId,
      orgSlug: cleanSlug,
      shadowDocUid: shadowDocId,
      packetId: params.packetId,
      documentType: params.documentType,
      originalFilename: path.basename(params.originalFilename).slice(0, 140),
      mimeType: params.mimeType,
      fileSizeBytes: params.fileBuffer.length,
      sha256Hash,
      storageProvider: activeBackend.provider,
      storageBucket: activeBackend.bucketName,
      storageObjectKey,
      idempotencyKey: params.idempotencyKey ?? null,
      retentionUntil: retentionUntilDate,
      pageCount: params.pageCount,
      provenance: params.provenance,
    });

    if (existingCommitted) {
      return existingCommitted;
    }

    // Phase 2a: Write immutable binary object via StorageBackend
    let storageGeneration: string | null = null;
    try {
      const putResult = await activeBackend.putImmutableObject({
        organizationId: orgId,
        objectKey: storageObjectKey,
        buffer: params.fileBuffer,
        mimeType: params.mimeType,
        sha256Hash,
        retentionUntil: retentionUntilDate,
        expectedSizeBytes: params.fileBuffer.length,
      });
      storageGeneration = putResult.generation;
    } catch (storageErr) {
      metricsCollector.recordUploadOutcome(false);
      const errCode = (storageErr as { code?: string })?.code ?? 'STORAGE_UPLOAD_FAILED';
      const errMsg = storageErr instanceof Error ? storageErr.message : String(storageErr);
      await markShadowUploadFailedDb({
        organizationId: orgId,
        documentDbId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        errorCode: errCode,
        errorMessage: errMsg,
      }).catch(() => {});
      throw storageErr;
    }

    const validationOutcome = params.rawAiExtraction
      ? (() => {
          const v = validateAndReconcileExtraction(params.documentType, params.rawAiExtraction);
          return {
            recommendedStatus: v.recommendedStatus,
            mathVerified: v.mathVerified,
            issueCodes: v.extraction.issues.map((i) => i.code),
          };
        })()
      : null;

    // Phase 2b: Atomically commit DB state + audit log; compensate by deleting object if DB commit fails
    try {
      const committed = await commitShadowDocumentUploadDb({
        organizationId: orgId,
        orgSlug: cleanSlug,
        documentDbId,
        storageGeneration,
        rawAiExtraction: params.rawAiExtraction ? structuredClone(params.rawAiExtraction) : null,
        aiUsage: params.aiUsage,
        validationOutcome,
        provenance: params.provenance,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
      });
      metricsCollector.recordUploadOutcome(true);
      return committed;
    } catch (dbErr) {
      metricsCollector.recordUploadOutcome(false);
      await activeBackend.deleteObject(storageObjectKey).catch(() => {});
      const errMsg = dbErr instanceof Error ? dbErr.message : String(dbErr);
      await markShadowUploadFailedDb({
        organizationId: orgId,
        documentDbId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        errorCode: 'DB_COMMIT_FAILED',
        errorMessage: errMsg,
      }).catch(() => {});
      throw dbErr;
    }
  }

  async reconcileShadowUploadStates(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    staleAfterMs?: number;
    blobBackend?: StorageBackend;
    actorUid: string;
    actorEmail: string;
  }): Promise<{ scannedCount: number; cleanedCount: number; cleanedDocIds: string[] }> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const activeBackend = this.pickStorageBackend(params.blobBackend);
    const staleBefore = new Date(Date.now() - Math.max(0, params.staleAfterMs ?? 15 * 60_000));
    const staleRows = await claimIncompleteShadowUploadsForReconcileDb(orgId, staleBefore);
    const cleanedDocIds: string[] = [];

    try {
      for (const row of staleRows) {
        if (row.storageProvider === activeBackend.provider) {
          await activeBackend.deleteObject(row.storageObjectKey).catch((err: unknown) => {
            if (!(err instanceof StorageError && err.code === 'OBJECT_NOT_FOUND')) {
              throw err;
            }
          });
        }
        await markShadowOrphanCleanedDb({
          organizationId: orgId,
          documentDbId: row.id,
          actorUid: params.actorUid,
          actorEmail: params.actorEmail,
          reason: `Reconciled stale upload state '${row.uploadState}' for ${row.shadowDocUid}.`,
        });
        cleanedDocIds.push(row.shadowDocUid);
      }

      metricsCollector.recordReconciliation({ success: true, cleanedCount: cleanedDocIds.length });
      void recordDistributedTelemetryEvent({
        organizationId: orgId,
        eventCategory: 'reconciliation',
        eventCode: 'RECONCILE_OK',
      }).catch(() => {});
      return {
        scannedCount: staleRows.length,
        cleanedCount: cleanedDocIds.length,
        cleanedDocIds,
      };
    } catch (err) {
      metricsCollector.recordReconciliation({ success: false, cleanedCount: cleanedDocIds.length });
      void recordDistributedTelemetryEvent({
        organizationId: orgId,
        eventCategory: 'reconciliation',
        eventCode: 'RECONCILE_FAILED',
      }).catch(() => {});
      throw err;
    }
  }

  async generateShadowSignedUrl(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    shadowDocId: string;
    ttlSeconds?: number;
    blobBackend?: StorageBackend;
  }): Promise<{ signedUrl: string | null; provider: 'gcs' | 'local_dev'; expiresInSeconds: number }> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const found = await getShadowDocumentByUidDb(orgId, cleanSlug, params.shadowDocId);
    if (!found || found.softDeletedAt || found.record.uploadState !== 'committed') {
      throw new Error(`Shadow document ${params.shadowDocId} not found in org ${cleanSlug}.`);
    }

    const activeBackend = this.pickStorageBackend(params.blobBackend);
    const ttl = Math.max(30, Math.min(300, Math.floor(params.ttlSeconds ?? 180)));
    const signedUrl = await generateDocumentSignedUrl({
      organizationId: orgId,
      objectKey: found.record.storageObjectKey,
      ttlSeconds: ttl,
      backend: activeBackend,
    });
    return {
      signedUrl,
      provider: activeBackend.provider,
      expiresInSeconds: ttl,
    };
  }

  async setLegalHold(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    shadowDocId: string;
    legalHold: boolean;
    reason: string;
    actorUid: string;
    actorEmail: string;
  }): Promise<void> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    await setShadowDocumentLegalHoldDb({
      organizationId: orgId,
      shadowDocUid: params.shadowDocId,
      legalHold: params.legalHold,
      reason: params.reason,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
    });
  }

  async evaluateExternalReadiness(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    organizationAuthorized: boolean;
    blobBackend?: StorageBackend;
  }): Promise<ExternalPilotReadinessAssessment> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const activeBackend = this.pickStorageBackend(params.blobBackend);
    const [onboarding, dbHealth, storageHealth] = await Promise.all([
      this.getPartnerOnboarding(cleanSlug, orgId),
      checkDatabaseHealth(),
      activeBackend.healthCheck(),
    ]);

    return evaluateExternalPilotReadiness({
      organizationAuthorized: params.organizationAuthorized,
      onboarding,
      storageProvider: activeBackend.provider,
      storageHealthy: storageHealth.ok,
      approvedCloudSqlBackend: process.env.APPROVED_CLOUD_SQL_BACKEND === 'true',
      databaseHealthy: dbHealth.ok,
      forceRlsVerified: dbHealth.ok && Boolean(onboarding?.securityControlsVerified ?? true),
      backupRestoreVerifiedAt: process.env.SHADOW_BACKUP_VERIFIED_AT ?? onboarding?.backupRestoreVerifiedAt ?? null,
      monitoringConfigured:
        process.env.SHADOW_MONITORING_CONFIGURED === 'true' || Boolean(onboarding?.monitoringConfigured),
      incidentResponseContact:
        process.env.INCIDENT_RESPONSE_CONTACT ?? onboarding?.incidentResponseContact ?? null,
      humanReviewWorkflowEnabled: true,
      autonomousPostingDisabled: true,
    });
  }

  async readOriginalBlob(
    orgSlug: string,
    shadowDocId: string,
    options?: { blobBackend?: StorageBackend; numericOrganizationId?: number },
  ): Promise<{ buffer: Buffer; doc: ShadowPilotDocumentRecord }> {
    const cleanSlug = sanitizeOrgSlug(orgSlug);
    const orgId = await this.resolveOrgId(cleanSlug, options?.numericOrganizationId);
    const found = await getShadowDocumentByUidDb(orgId, cleanSlug, shadowDocId);
    if (!found || found.softDeletedAt || found.record.uploadState !== 'committed') {
      throw new Error(`Shadow document ${shadowDocId} not found in org ${cleanSlug}.`);
    }

    const activeBackend = this.pickStorageBackend(options?.blobBackend);
    if (
      found.record.storageProvider &&
      found.record.storageProvider !== activeBackend.provider
    ) {
      throw new Error(
        `STORAGE_PROVIDER_MISMATCH: Document ${shadowDocId} is stored on '${found.record.storageProvider}', active backend is '${activeBackend.provider}'.`,
      );
    }

    const buffer = await readImmutableDocument(found.record.storageObjectKey, {
      organizationId: orgId,
      expectedSha256: found.record.sha256Hash,
      backend: activeBackend,
    });
    return { buffer, doc: found.record };
  }

  async recordAlternateModelRun(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    shadowDocId: string;
    model: string;
    rawAiExtraction: ExtractionRecord | null;
    aiUsage: ShadowPilotDocumentRecord['aiUsage'];
  }): Promise<ShadowPilotDocumentRecord> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const found = await getShadowDocumentByUidDb(orgId, cleanSlug, params.shadowDocId);
    if (!found || found.softDeletedAt) {
      throw new Error(`Shadow document ${params.shadowDocId} not found.`);
    }

    const v = params.rawAiExtraction
      ? validateAndReconcileExtraction(found.record.documentType, params.rawAiExtraction)
      : null;

    return recordAlternateShadowModelRunDb({
      organizationId: orgId,
      orgSlug: cleanSlug,
      shadowDocUid: params.shadowDocId,
      model: params.model,
      rawAiExtraction: params.rawAiExtraction ? structuredClone(params.rawAiExtraction) : null,
      aiUsage: params.aiUsage,
      recommendedStatus: v?.recommendedStatus ?? null,
      mathVerified: v?.mathVerified ?? null,
    });
  }

  async saveHumanGroundTruth(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    shadowDocId: string;
    humanGroundTruth: ShadowHumanGroundTruth;
    correctedExtraction?: ExtractionRecord | null;
    actorUid: string;
    actorEmail: string;
  }): Promise<ShadowPilotDocumentRecord> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const found = await getShadowDocumentByUidDb(orgId, cleanSlug, params.shadowDocId);
    if (!found || found.softDeletedAt) {
      throw new Error(`Shadow document ${params.shadowDocId} not found.`);
    }

    const effective = params.correctedExtraction ?? found.record.rawAiExtraction;
    const validationOutcome = effective
      ? (() => {
          const v = validateAndReconcileExtraction(found.record.documentType, effective);
          return {
            recommendedStatus: v.recommendedStatus,
            mathVerified: v.mathVerified,
            issueCodes: v.extraction.issues.map((i) => i.code),
          };
        })()
      : found.record.validationOutcome;

    return saveShadowHumanGroundTruthDb({
      organizationId: orgId,
      orgSlug: cleanSlug,
      shadowDocUid: params.shadowDocId,
      humanGroundTruth: structuredClone(params.humanGroundTruth),
      correctedExtraction: params.correctedExtraction
        ? structuredClone(params.correctedExtraction)
        : found.record.correctedExtraction,
      validationOutcome,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
    });
  }

  async deleteShadowDocument(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    shadowDocId: string;
    actorUid: string;
    actorEmail: string;
    reason: string;
    blobBackend?: StorageBackend;
    now?: Date;
    allowBeforeRetention?: boolean;
  }): Promise<void> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const activeBackend = this.pickStorageBackend(params.blobBackend);

    const deleted = await softDeleteShadowDocumentDb({
      organizationId: orgId,
      shadowDocUid: params.shadowDocId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      reason: params.reason,
      now: params.now,
      allowBeforeRetention: params.allowBeforeRetention,
    });

    if (deleted.storageProvider === activeBackend.provider) {
      await activeBackend.deleteObject(deleted.storageObjectKey).catch(async (err: unknown) => {
        if (err instanceof StorageError && err.code === 'OBJECT_NOT_FOUND') {
          return;
        }
        const msg = err instanceof Error ? err.message : 'Storage object delete failed';
        await recordShadowDeletionAttemptFailureDb({
          organizationId: orgId,
          shadowDocUid: params.shadowDocId,
          actorUid: params.actorUid,
          actorEmail: params.actorEmail,
          errorMessage: msg,
        }).catch(() => {});
      });
    }
  }

  async executeShadowRun(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    runId?: string;
    unitConversions?: UnitConversionRule[];
    actorUid: string;
    actorEmail: string;
  }): Promise<ShadowPilotEvaluationRunReport> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const docs = await listShadowDocumentsDb(orgId, cleanSlug);
    const runId =
      params.runId ?? `shadow-run-${new Date().toISOString().replace(/[:.]/g, '-')}`;

    const report = evaluateShadowPilotCorpus({
      runId,
      organizationSlug: cleanSlug,
      documents: docs,
      unitConversions: params.unitConversions,
    });

    await saveShadowEvaluationRunDb({
      organizationId: orgId,
      report,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
    });

    return report;
  }

  async listShadowRuns(
    orgSlug: string,
    numericOrganizationId?: number,
  ): Promise<ShadowPilotEvaluationRunReport[]> {
    const cleanSlug = sanitizeOrgSlug(orgSlug);
    const orgId = await this.resolveOrgId(cleanSlug, numericOrganizationId);
    return listShadowRunsDb(orgId);
  }

  async generatePartnerRoiAndAcceptance(params: {
    organizationSlug: string;
    numericOrganizationId?: number;
    runId?: string;
    unitConversions?: UnitConversionRule[];
    actorUid: string;
    actorEmail: string;
  }): Promise<{
    onboarding: DesignPartnerOnboardingRecord | null;
    roiReport: CustomerPilotRoiReport | null;
    acceptance: PilotAcceptanceEvaluation | null;
  }> {
    const cleanSlug = sanitizeOrgSlug(params.organizationSlug);
    const orgId = await this.resolveOrgId(cleanSlug, params.numericOrganizationId);
    const onboarding = await this.getPartnerOnboarding(cleanSlug, orgId);
    const runs = await this.listShadowRuns(cleanSlug, orgId);
    const run =
      (params.runId ? runs.find((r) => r.runId === params.runId) : runs[0]) ??
      (await this.executeShadowRun({
        organizationSlug: cleanSlug,
        numericOrganizationId: orgId,
        runId: params.runId,
        unitConversions: params.unitConversions,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
      }));

    if (!onboarding) {
      return { onboarding: null, roiReport: null, acceptance: null };
    }

    const roiReport = computeCustomerPilotRoiReport({ partner: onboarding, shadowReport: run });
    const acceptance = evaluatePilotAcceptance({ partner: onboarding, shadowReport: run });
    return { onboarding, roiReport, acceptance };
  }
}
