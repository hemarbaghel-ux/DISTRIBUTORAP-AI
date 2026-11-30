import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db, withOrgRlsContext } from './index.ts';
import {
  organizations,
  shadowPartnerOnboardings,
  shadowPilotAuditLogs,
  shadowPilotDocuments,
  shadowPilotRuns,
} from './schema.ts';
import {
  CustomerPilotRoiReport,
  DesignPartnerOnboardingRecord,
  PilotAcceptanceEvaluation,
  validateDesignPartnerOnboarding,
} from '../lib/pilotActivation.ts';
import {
  ShadowDocumentProvenance,
  ShadowHumanGroundTruth,
  ShadowPilotDocumentRecord,
  ShadowPilotEvaluationRunReport,
} from '../lib/shadowPilot.ts';
import { DocumentType, ExtractionRecord } from '../types/ap.ts';

export interface DbShadowAuditEntry {
  id: string;
  organizationSlug: string;
  shadowDocId: string | null;
  actorUid: string;
  actorEmail: string;
  action: string;
  reason: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export async function resolveOrgIdByShadowSlug(slugOrOrgId: string): Promise<number> {
  const m = /^shadow-org-(\d+)$/.exec(slugOrOrgId.trim());
  if (m) return Number(m[1]);
  const [row] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.slug, slugOrOrgId.trim()))
    .limit(1);
  if (!row) {
    throw new Error(`SHADOW_ORG_NOT_FOUND: No organization found for shadow slug "${slugOrOrgId}".`);
  }
  return row.id;
}

function rowToShadowDoc(
  r: typeof shadowPilotDocuments.$inferSelect,
  orgSlug: string,
): ShadowPilotDocumentRecord {
  return {
    shadowDocId: r.shadowDocUid,
    packetId: r.packetId,
    organizationSlug: orgSlug,
    documentType: r.documentType as DocumentType,
    originalFilename: r.originalFilename,
    mimeType: r.mimeType as ShadowPilotDocumentRecord['mimeType'],
    fileSizeBytes: r.fileSizeBytes,
    sha256Hash: r.sha256Hash,
    storageProvider: (r.storageProvider === 'gcs' ? 'gcs' : 'local_dev') as 'gcs' | 'local_dev',
    storageBucket: r.storageBucket ?? null,
    storageGeneration: r.storageGeneration ?? null,
    uploadState: r.uploadState as ShadowPilotDocumentRecord['uploadState'],
    storageObjectKey: r.storageObjectKey,
    retentionUntil: r.retentionUntil.toISOString(),
    pageCount: r.pageCount,
    provenance: r.provenanceJson as ShadowDocumentProvenance,
    evaluationMode: 'shadow_pilot',
    autonomousPostingBlocked: true,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    rawAiExtraction: (r.rawAiExtractionJson as ExtractionRecord | null) ?? null,
    aiUsage: (r.aiUsageJson as ShadowPilotDocumentRecord['aiUsage']) ?? null,
    correctedExtraction: (r.correctedExtractionJson as ExtractionRecord | null) ?? null,
    humanGroundTruth: (r.humanGroundTruthJson as ShadowHumanGroundTruth | null) ?? null,
    validationOutcome:
      (r.validationOutcomeJson as ShadowPilotDocumentRecord['validationOutcome']) ?? null,
    alternateModelRuns:
      (r.alternateModelRunsJson as ShadowPilotDocumentRecord['alternateModelRuns']) ?? undefined,
  };
}

export async function getActiveShadowOnboardingDb(
  organizationId: number,
): Promise<DesignPartnerOnboardingRecord | null> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const [row] = await tx
      .select()
      .from(shadowPartnerOnboardings)
      .where(
        and(
          eq(shadowPartnerOnboardings.organizationId, organizationId),
          eq(shadowPartnerOnboardings.isActive, true),
        ),
      )
      .limit(1);
    if (!row) return null;

    const rawChecklist = (row.onboardingChecklistJson ?? {}) as Record<string, unknown>;
    const meta = (rawChecklist._readinessMeta ?? {}) as {
      incidentResponseContact?: string | null;
      backupRestoreVerifiedAt?: string | null;
      monitoringConfigured?: boolean;
      securityControlsVerified?: boolean;
    };
    const { _readinessMeta: _ignored, ...cleanChecklist } = rawChecklist;

    return {
      partnerSlug: row.partnerSlug,
      status: row.status as DesignPartnerOnboardingRecord['status'],
      authorizedCustomerRepresentative: row.authorizedCustomerRepresentative,
      customerRepTitle: row.customerRepTitle,
      customerAdminEmails: (row.customerAdminEmailsJson as string[]) ?? [],
      dpaReference: row.dpaReference ?? null,
      dpaExecutedAt: row.dpaExecutedAt ? row.dpaExecutedAt.toISOString() : null,
      retentionDays: row.retentionDays,
      acceptanceTargets:
        row.acceptanceTargetsJson as DesignPartnerOnboardingRecord['acceptanceTargets'],
      checklist: cleanChecklist as unknown as DesignPartnerOnboardingRecord['checklist'],
      discovery: (row.discoveryBaselineJson as DesignPartnerOnboardingRecord['discovery']) ?? null,
      incidentResponseContact: meta.incidentResponseContact ?? null,
      backupRestoreVerifiedAt: meta.backupRestoreVerifiedAt ?? null,
      monitoringConfigured: Boolean(meta.monitoringConfigured),
      securityControlsVerified:
        meta.securityControlsVerified ?? Boolean(cleanChecklist.dataAccessPermissionsVerified),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
}

export async function listShadowOnboardingHistoryDb(organizationId: number) {
  return withOrgRlsContext(organizationId, async (tx) =>
    tx
      .select()
      .from(shadowPartnerOnboardings)
      .where(eq(shadowPartnerOnboardings.organizationId, organizationId))
      .orderBy(desc(shadowPartnerOnboardings.version)),
  );
}

export async function upsertVersionedShadowOnboardingDb(params: {
  organizationId: number;
  partnerSlug: string;
  onboarding: DesignPartnerOnboardingRecord;
  actorUid: string;
  actorEmail: string;
}): Promise<{
  onboarding: DesignPartnerOnboardingRecord;
  version: number;
  validation: { readyForIntake: boolean; missingSteps: string[] };
}> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const existingRows = await tx
      .select({ id: shadowPartnerOnboardings.id, version: shadowPartnerOnboardings.version })
      .from(shadowPartnerOnboardings)
      .where(eq(shadowPartnerOnboardings.organizationId, params.organizationId))
      .orderBy(desc(shadowPartnerOnboardings.version))
      .limit(1);

    const nextVersion = (existingRows[0]?.version ?? 0) + 1;

    await tx
      .update(shadowPartnerOnboardings)
      .set({ isActive: false, updatedAt: new Date() })
      .where(
        and(
          eq(shadowPartnerOnboardings.organizationId, params.organizationId),
          eq(shadowPartnerOnboardings.isActive, true),
        ),
      );

    const updated: DesignPartnerOnboardingRecord = {
      ...params.onboarding,
      partnerSlug: params.partnerSlug,
      updatedAt: new Date().toISOString(),
    };
    const validation = validateDesignPartnerOnboarding(updated);
    if (validation.readyForIntake && updated.status !== 'active_shadow_pilot') {
      updated.status = 'ready_for_shadow_pilot';
    }

    await tx.insert(shadowPartnerOnboardings).values({
      organizationId: params.organizationId,
      partnerSlug: params.partnerSlug,
      version: nextVersion,
      isActive: true,
      discoveryBaselineJson: updated.discovery,
      onboardingChecklistJson: {
        ...updated.checklist,
        _readinessMeta: {
          incidentResponseContact: updated.incidentResponseContact ?? null,
          backupRestoreVerifiedAt: updated.backupRestoreVerifiedAt ?? null,
          monitoringConfigured: Boolean(updated.monitoringConfigured),
          securityControlsVerified:
            updated.securityControlsVerified ?? Boolean(updated.checklist.dataAccessPermissionsVerified),
        },
      },
      authorizedCustomerRepresentative: updated.authorizedCustomerRepresentative,
      customerRepTitle: updated.customerRepTitle ?? '',
      customerAdminEmailsJson: updated.customerAdminEmails,
      dpaReference: updated.dpaReference,
      dpaExecutedAt: updated.dpaExecutedAt ? new Date(updated.dpaExecutedAt) : null,
      retentionDays: updated.retentionDays,
      acceptanceTargetsJson: updated.acceptanceTargets,
      status: updated.status,
    });

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: null,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'PARTNER_ONBOARDING_UPDATED',
      reason: `Recorded onboarding v${nextVersion} (readyForIntake=${validation.readyForIntake}, missing=${validation.missingSteps.length})`,
      metadataJson: { version: nextVersion, readyForIntake: validation.readyForIntake },
    });

    return { onboarding: updated, version: nextVersion, validation };
  });
}

export async function beginShadowDocumentUploadDb(params: {
  organizationId: number;
  orgSlug: string;
  shadowDocUid: string;
  packetId: string;
  documentType: DocumentType;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  storageProvider: 'gcs' | 'local_dev';
  storageBucket: string | null;
  storageObjectKey: string;
  idempotencyKey?: string | null;
  retentionUntil: Date;
  pageCount: number;
  provenance: ShadowDocumentProvenance;
}): Promise<{ id: number; existingCommitted: ShadowPilotDocumentRecord | null }> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    if (params.idempotencyKey) {
      const [existing] = await tx
        .select()
        .from(shadowPilotDocuments)
        .where(
          and(
            eq(shadowPilotDocuments.organizationId, params.organizationId),
            eq(shadowPilotDocuments.idempotencyKey, params.idempotencyKey),
          ),
        )
        .limit(1);

      if (existing) {
        if (existing.uploadState === 'committed') {
          return { id: existing.id, existingCommitted: rowToShadowDoc(existing, params.orgSlug) };
        }
        // Recover interrupted or previously failed upload slot
        await tx
          .update(shadowPilotDocuments)
          .set({
            uploadState: 'uploading',
            processingStatus: 'uploading',
            storageProvider: params.storageProvider,
            storageBucket: params.storageBucket,
            storageObjectKey: params.storageObjectKey,
            sha256Hash: params.sha256Hash,
            fileSizeBytes: params.fileSizeBytes,
            updatedAt: new Date(),
          })
          .where(eq(shadowPilotDocuments.id, existing.id));
        return { id: existing.id, existingCommitted: null };
      }
    }

    const [inserted] = await tx
      .insert(shadowPilotDocuments)
      .values({
        shadowDocUid: params.shadowDocUid,
        organizationId: params.organizationId,
        packetId: params.packetId,
        documentType: params.documentType,
        originalFilename: params.originalFilename,
        mimeType: params.mimeType,
        fileSizeBytes: params.fileSizeBytes,
        sha256Hash: params.sha256Hash,
        storageProvider: params.storageProvider,
        storageBucket: params.storageBucket,
        storageObjectKey: params.storageObjectKey,
        uploadState: 'uploading',
        idempotencyKey: params.idempotencyKey ?? null,
        retentionUntil: params.retentionUntil,
        pageCount: params.pageCount,
        provenanceJson: params.provenance,
        autonomousPostingBlocked: true,
        processingStatus: 'uploading',
      })
      .returning({ id: shadowPilotDocuments.id });

    return { id: inserted.id, existingCommitted: null };
  });
}

export async function markShadowUploadFailedDb(params: {
  organizationId: number;
  documentDbId: number;
  actorUid: string;
  actorEmail: string;
  errorCode: string;
  errorMessage: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx
      .update(shadowPilotDocuments)
      .set({
        uploadState: 'upload_failed',
        processingStatus: 'failed',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.id, params.documentDbId),
        ),
      );

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: params.documentDbId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'SHADOW_DOCUMENT_UPLOAD_FAILED',
      reason: `${params.errorCode}: ${params.errorMessage}`.slice(0, 300),
      metadataJson: { errorCode: params.errorCode },
    });
  });
}

export async function commitShadowDocumentUploadDb(params: {
  organizationId: number;
  orgSlug: string;
  documentDbId: number;
  storageGeneration: string | null;
  rawAiExtraction: ExtractionRecord | null;
  aiUsage: ShadowPilotDocumentRecord['aiUsage'];
  validationOutcome: ShadowPilotDocumentRecord['validationOutcome'];
  provenance: ShadowDocumentProvenance;
  actorUid: string;
  actorEmail: string;
}): Promise<ShadowPilotDocumentRecord> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const [updated] = await tx
      .update(shadowPilotDocuments)
      .set({
        uploadState: 'committed',
        storageGeneration: params.storageGeneration,
        rawAiExtractionJson: params.rawAiExtraction,
        aiUsageJson: params.aiUsage,
        validationOutcomeJson: params.validationOutcome,
        processingStatus: params.aiUsage?.status === 'error' ? 'failed' : 'completed',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.id, params.documentDbId),
        ),
      )
      .returning();

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: updated.id,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'SHADOW_DOCUMENT_INGESTED',
      reason: `Authorized ${params.provenance.sourceOrigin} intake (DPA=${params.provenance.dpaReference ?? 'INTERNAL_SANDBOX'}, category=${params.provenance.documentCategory})`,
      metadataJson: {
        shadowDocUid: updated.shadowDocUid,
        storageProvider: updated.storageProvider,
        uploadState: 'committed',
      },
    });

    return rowToShadowDoc(updated, params.orgSlug);
  });
}

export async function listShadowDocumentsDb(
  organizationId: number,
  orgSlug: string,
  options?: { includeSoftDeleted?: boolean },
): Promise<ShadowPilotDocumentRecord[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        options?.includeSoftDeleted
          ? and(
              eq(shadowPilotDocuments.organizationId, organizationId),
              inArray(shadowPilotDocuments.uploadState, ['committed', 'soft_deleted']),
            )
          : and(
              eq(shadowPilotDocuments.organizationId, organizationId),
              eq(shadowPilotDocuments.uploadState, 'committed'),
              isNull(shadowPilotDocuments.softDeletedAt),
            ),
      );
    return rows.map((r) => rowToShadowDoc(r, orgSlug));
  });
}

export async function getShadowDocumentByUidDb(
  organizationId: number,
  orgSlug: string,
  shadowDocUid: string,
): Promise<{ dbId: number; record: ShadowPilotDocumentRecord; softDeletedAt: Date | null } | null> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const [row] = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, organizationId),
          eq(shadowPilotDocuments.shadowDocUid, shadowDocUid),
        ),
      )
      .limit(1);
    if (!row) return null;
    return { dbId: row.id, record: rowToShadowDoc(row, orgSlug), softDeletedAt: row.softDeletedAt };
  });
}

export async function saveShadowHumanGroundTruthDb(params: {
  organizationId: number;
  orgSlug: string;
  shadowDocUid: string;
  humanGroundTruth: ShadowHumanGroundTruth;
  correctedExtraction: ExtractionRecord | null;
  validationOutcome: ShadowPilotDocumentRecord['validationOutcome'];
  actorUid: string;
  actorEmail: string;
}): Promise<ShadowPilotDocumentRecord> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.shadowDocUid, params.shadowDocUid),
        ),
      )
      .limit(1);

    if (!existing || existing.softDeletedAt) {
      throw new Error(`Shadow document ${params.shadowDocUid} not found.`);
    }

    // Never touch rawAiExtractionJson — DB trigger also enforces immutability
    const [updated] = await tx
      .update(shadowPilotDocuments)
      .set({
        correctedExtractionJson: params.correctedExtraction ?? existing.correctedExtractionJson,
        humanGroundTruthJson: params.humanGroundTruth,
        validationOutcomeJson: params.validationOutcome,
        updatedAt: new Date(),
      })
      .where(eq(shadowPilotDocuments.id, existing.id))
      .returning();

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: existing.id,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'HUMAN_GROUND_TRUTH_RECORDED',
      reason:
        params.humanGroundTruth.workload.notes ||
        'Authorized reviewer established verified ground truth.',
    });

    return rowToShadowDoc(updated, params.orgSlug);
  });
}

export async function recordAlternateShadowModelRunDb(params: {
  organizationId: number;
  orgSlug: string;
  shadowDocUid: string;
  model: string;
  rawAiExtraction: ExtractionRecord | null;
  aiUsage: ShadowPilotDocumentRecord['aiUsage'];
  recommendedStatus: string | null;
  mathVerified: boolean | null;
}): Promise<ShadowPilotDocumentRecord> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.shadowDocUid, params.shadowDocUid),
        ),
      )
      .limit(1);
    if (!existing) throw new Error(`Shadow document ${params.shadowDocUid} not found.`);

    const currentAlt =
      (existing.alternateModelRunsJson as ShadowPilotDocumentRecord['alternateModelRuns']) ?? {};
    const nextAlt = {
      ...currentAlt,
      [params.model]: {
        rawAiExtraction: params.rawAiExtraction,
        aiUsage: params.aiUsage,
        recommendedStatus: params.recommendedStatus,
        mathVerified: params.mathVerified,
      },
    };

    const [updated] = await tx
      .update(shadowPilotDocuments)
      .set({
        alternateModelRunsJson: nextAlt,
        updatedAt: new Date(),
      })
      .where(eq(shadowPilotDocuments.id, existing.id))
      .returning();

    return rowToShadowDoc(updated, params.orgSlug);
  });
}

export async function softDeleteShadowDocumentDb(params: {
  organizationId: number;
  shadowDocUid: string;
  actorUid: string;
  actorEmail: string;
  reason: string;
  now?: Date;
  allowBeforeRetention?: boolean;
}): Promise<{ storageObjectKey: string; storageProvider: string }> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const [existing] = await tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.shadowDocUid, params.shadowDocUid),
        ),
      )
      .limit(1);

    if (!existing || existing.softDeletedAt) {
      throw new Error(`Shadow document ${params.shadowDocUid} not found.`);
    }

    if (existing.legalHold) {
      throw new Error(
        `LEGAL_HOLD_ACTIVE: Shadow document ${existing.shadowDocUid} is under active legal/compliance hold and cannot be deleted.`,
      );
    }

    const nowDate = params.now ?? new Date();
    if (!params.allowBeforeRetention && nowDate.getTime() < existing.retentionUntil.getTime()) {
      throw new Error(
        `RETENTION_LOCK_ACTIVE: Shadow document ${existing.shadowDocUid} is retention-protected until ${existing.retentionUntil.toISOString()}.`,
      );
    }

    await tx
      .update(shadowPilotDocuments)
      .set({
        softDeletedAt: nowDate,
        softDeletedByUid: params.actorUid,
        softDeletionReason: params.reason,
        uploadState: 'soft_deleted',
        updatedAt: nowDate,
      })
      .where(eq(shadowPilotDocuments.id, existing.id));

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: existing.id,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: params.allowBeforeRetention
        ? 'SHADOW_DOCUMENT_GOVERNANCE_SOFT_DELETED'
        : 'SHADOW_DOCUMENT_DELETED',
      reason: params.reason,
      metadataJson: {
        retentionUntil: existing.retentionUntil.toISOString(),
        overrideUsed: Boolean(params.allowBeforeRetention),
      },
    });

    return {
      storageObjectKey: existing.storageObjectKey,
      storageProvider: existing.storageProvider,
    };
  });
}

export async function claimIncompleteShadowUploadsForReconcileDb(
  organizationId: number,
  staleBefore: Date,
): Promise<(typeof shadowPilotDocuments.$inferSelect)[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const claimed = await tx.execute<{ id: number }>(sql`
      SELECT id
      FROM shadow_pilot_documents
      WHERE organization_id = ${organizationId}
        AND upload_state IN ('uploading', 'upload_failed')
        AND updated_at < ${staleBefore}
      ORDER BY updated_at ASC, id ASC
      FOR UPDATE SKIP LOCKED
    `);
    const ids = claimed.rows.map((r) => r.id);
    if (ids.length === 0) return [];
    return tx
      .update(shadowPilotDocuments)
      .set({
        uploadState: 'reconciling',
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, organizationId),
          inArray(shadowPilotDocuments.id, ids),
        ),
      )
      .returning();
  });
}

export async function recordShadowDeletionAttemptFailureDb(params: {
  organizationId: number;
  shadowDocUid: string;
  actorUid: string;
  actorEmail: string;
  errorMessage: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    const [updated] = await tx
      .update(shadowPilotDocuments)
      .set({
        deletionAttempts: sql`${shadowPilotDocuments.deletionAttempts} + 1`,
        lastDeletionError: params.errorMessage.slice(0, 300),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.shadowDocUid, params.shadowDocUid),
        ),
      )
      .returning({ id: shadowPilotDocuments.id });

    if (updated) {
      await tx.insert(shadowPilotAuditLogs).values({
        organizationId: params.organizationId,
        shadowDocumentId: updated.id,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        action: 'SHADOW_DOCUMENT_DELETE_FAILED',
        reason: `Storage deletion retry scheduled: ${params.errorMessage.slice(0, 220)}`,
      });
    }
  });
}

export async function setShadowDocumentLegalHoldDb(params: {
  organizationId: number;
  shadowDocUid: string;
  legalHold: boolean;
  reason: string;
  actorUid: string;
  actorEmail: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    const [updated] = await tx
      .update(shadowPilotDocuments)
      .set({
        legalHold: params.legalHold,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, params.organizationId),
          eq(shadowPilotDocuments.shadowDocUid, params.shadowDocUid),
        ),
      )
      .returning({ id: shadowPilotDocuments.id });
    if (!updated) throw new Error(`Shadow document ${params.shadowDocUid} not found.`);

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: updated.id,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: params.legalHold ? 'SHADOW_DOCUMENT_LEGAL_HOLD_SET' : 'SHADOW_DOCUMENT_LEGAL_HOLD_RELEASED',
      reason: params.reason,
    });
  });
}

export async function listIncompleteShadowUploadsDb(
  organizationId: number,
  staleBefore: Date,
): Promise<(typeof shadowPilotDocuments.$inferSelect)[]> {
  return withOrgRlsContext(organizationId, async (tx) =>
    tx
      .select()
      .from(shadowPilotDocuments)
      .where(
        and(
          eq(shadowPilotDocuments.organizationId, organizationId),
          sql`${shadowPilotDocuments.uploadState} IN ('uploading', 'upload_failed')`,
          lt(shadowPilotDocuments.updatedAt, staleBefore),
        ),
      ),
  );
}

export async function markShadowOrphanCleanedDb(params: {
  organizationId: number;
  documentDbId: number;
  actorUid: string;
  actorEmail: string;
  reason: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx
      .update(shadowPilotDocuments)
      .set({
        uploadState: 'orphan_cleaned',
        processingStatus: 'failed',
        updatedAt: new Date(),
      })
      .where(eq(shadowPilotDocuments.id, params.documentDbId));

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: params.documentDbId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'SHADOW_ORPHAN_UPLOAD_RECOVERED',
      reason: params.reason,
    });
  });
}

export async function saveShadowEvaluationRunDb(params: {
  organizationId: number;
  report: ShadowPilotEvaluationRunReport;
  roiReport?: CustomerPilotRoiReport | null;
  acceptance?: PilotAcceptanceEvaluation | null;
  actorUid: string;
  actorEmail: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx
      .insert(shadowPilotRuns)
      .values({
        runId: params.report.runId,
        organizationId: params.organizationId,
        evaluationReportJson: params.report,
        roiReportJson: params.roiReport ?? null,
        acceptanceEvaluationJson: params.acceptance ?? null,
        modelInfoJson: params.report.modelComparison ?? {
          costAndPerformance: params.report.costAndPerformance,
        },
        datasetVersion: 'shadow-pilot',
        runStatus: 'completed',
        autonomousPostingEnabled: false,
      })
      .onConflictDoUpdate({
        target: [shadowPilotRuns.organizationId, shadowPilotRuns.runId],
        set: {
          evaluationReportJson: params.report,
          roiReportJson: params.roiReport ?? null,
          acceptanceEvaluationJson: params.acceptance ?? null,
          modelInfoJson: params.report.modelComparison ?? {
            costAndPerformance: params.report.costAndPerformance,
          },
          updatedAt: new Date(),
        },
      });

    await tx.insert(shadowPilotAuditLogs).values({
      organizationId: params.organizationId,
      shadowDocumentId: null,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      action: 'SHADOW_EVALUATION_RUN_EXECUTED',
      reason: `Executed shadow evaluation run ${params.report.runId} (${params.report.totals.humanVerifiedDocuments} verified docs, ${params.report.totals.totalInvoicesMatched} invoices matched, autonomousPostingEnabled=false).`,
      metadataJson: { runId: params.report.runId },
    });
  });
}

export async function listShadowRunsDb(
  organizationId: number,
): Promise<ShadowPilotEvaluationRunReport[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(shadowPilotRuns)
      .where(eq(shadowPilotRuns.organizationId, organizationId))
      .orderBy(desc(shadowPilotRuns.createdAt));
    return rows.map((r) => r.evaluationReportJson as ShadowPilotEvaluationRunReport);
  });
}

export async function listShadowAuditLogsDb(
  organizationId: number,
  orgSlug: string,
): Promise<DbShadowAuditEntry[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select({
        id: shadowPilotAuditLogs.id,
        shadowDocUid: shadowPilotDocuments.shadowDocUid,
        actorUid: shadowPilotAuditLogs.actorUid,
        actorEmail: shadowPilotAuditLogs.actorEmail,
        action: shadowPilotAuditLogs.action,
        reason: shadowPilotAuditLogs.reason,
        metadataJson: shadowPilotAuditLogs.metadataJson,
        createdAt: shadowPilotAuditLogs.createdAt,
      })
      .from(shadowPilotAuditLogs)
      .leftJoin(
        shadowPilotDocuments,
        eq(shadowPilotAuditLogs.shadowDocumentId, shadowPilotDocuments.id),
      )
      .where(eq(shadowPilotAuditLogs.organizationId, organizationId))
      .orderBy(desc(shadowPilotAuditLogs.createdAt));

    return rows.map((r) => ({
      id: `saud-${r.id}`,
      organizationSlug: orgSlug,
      shadowDocId: r.shadowDocUid ?? null,
      actorUid: r.actorUid,
      actorEmail: r.actorEmail,
      action: r.action,
      reason: r.reason ?? '',
      metadata: (r.metadataJson as Record<string, unknown>) ?? {},
      createdAt: r.createdAt.toISOString(),
    }));
  });
}
