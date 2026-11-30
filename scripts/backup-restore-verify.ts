/**
 * Milestone 5 & Phase 4.6 Milestone 7 — Non-Destructive Backup & Restore Verification Script
 *
 * Verifies round-trip backup integrity across BOTH core AP tables AND Shadow Pilot persistence
 * tables (`shadow_partner_onboardings`, `shadow_pilot_documents`, `shadow_pilot_runs`,
 * `shadow_pilot_audit_logs`) using an isolated synthetic organization without mixing shadow data
 * into production accounting export tables.
 */
import 'dotenv/config';
import * as dotenv from 'dotenv';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { db, pool, withOrgRlsContext } from '../src/db/index.ts';
import {
  auditLogs,
  documents,
  extractions,
  invoiceLines,
  invoices,
  organizationMembers,
  organizations,
  orgGovernanceSettings,
  shadowPartnerOnboardings,
  shadowPilotAuditLogs,
  shadowPilotDocuments,
  shadowPilotRuns,
  users,
} from '../src/db/schema.ts';
import {
  deleteArchivedDocument,
  LocalDevStorageBackend,
  readImmutableDocument,
  saveImmutableDocument,
} from '../src/server/storageService.ts';

dotenv.config({ path: '.env.admin' });

interface LogicalBackupArtifact {
  schemaVersion: string;
  createdAt: string;
  organizationId: number;
  checksumSha256: string;
  tables: {
    documents: Array<typeof documents.$inferSelect>;
    extractions: Array<typeof extractions.$inferSelect>;
    invoices: Array<typeof invoices.$inferSelect>;
    invoiceLines: Array<typeof invoiceLines.$inferSelect>;
    auditLogs: Array<typeof auditLogs.$inferSelect>;
    shadowPartnerOnboardings: Array<typeof shadowPartnerOnboardings.$inferSelect>;
    shadowPilotDocuments: Array<typeof shadowPilotDocuments.$inferSelect>;
    shadowPilotRuns: Array<typeof shadowPilotRuns.$inferSelect>;
    shadowPilotAuditLogs: Array<typeof shadowPilotAuditLogs.$inferSelect>;
  };
}

function canonicalPayloadHash(tables: LogicalBackupArtifact['tables']): string {
  return crypto.createHash('sha256').update(JSON.stringify(tables)).digest('hex');
}

async function runAdminAuthorizedShadowWipe(adminPool: Pool, organizationId: number): Promise<void> {
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.shadow_governance_purge', 'authorized', true)`);
    await client.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = $1`, [organizationId]);
    await client.query(`DELETE FROM shadow_pilot_runs WHERE organization_id = $1`, [organizationId]);
    await client.query(`DELETE FROM shadow_pilot_documents WHERE organization_id = $1`, [organizationId]);
    await client.query(`DELETE FROM shadow_partner_onboardings WHERE organization_id = $1`, [organizationId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function runBackupRestoreVerification() {
  const runId = crypto.randomBytes(4).toString('hex');
  const testUid = `backup-verify-${runId}`;
  const backupFile = path.join(os.tmpdir(), `distributor-ap-backup-verify-${runId}.json`);
  const tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), `ap-backup-obj-${runId}-`));
  const storageBackend = new LocalDevStorageBackend(tempStorageDir);
  const adminPool = new Pool({
    host: process.env.SQL_HOST,
    port: Number(process.env.SQL_PORT || 5432),
    database: process.env.SQL_DB_NAME,
    user: process.env.SQL_ADMIN_USER || 'postgres',
    password: process.env.SQL_ADMIN_PASSWORD || process.env.SQL_PASSWORD,
  });

  const syntheticPdf = Buffer.from(
    `%PDF-1.4\n% Backup verification synthetic invoice ${runId}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF\n`,
    'utf8',
  );
  let orgId: number | null = null;
  let storedObjectKey: string | null = null;
  let storedShadowKey: string | null = null;

  try {
    // 1. Seed isolated synthetic test organization, core AP records & Shadow Pilot records
    await db
      .insert(users)
      .values({ uid: testUid, email: `${testUid}@verify.local`, displayName: 'Backup Verifier' })
      .onConflictDoNothing();

    const [org] = await db
      .insert(organizations)
      .values({
        name: `Backup Verify Org ${runId}`,
        slug: `backup-verify-${runId}`,
        ownerUid: testUid,
      })
      .returning();
    orgId = org.id;

    await db.insert(organizationMembers).values({
      organizationId: orgId,
      userUid: testUid,
      role: 'admin',
    });

    const archived = await saveImmutableDocument(orgId, syntheticPdf, 'application/pdf', {
      backend: storageBackend,
      retentionDays: 30,
    });
    storedObjectKey = archived.objectKey;

    const archivedShadow = await saveImmutableDocument(orgId, syntheticPdf, 'application/pdf', {
      backend: storageBackend,
      retentionDays: 90,
    });
    storedShadowKey = archivedShadow.objectKey;

    await withOrgRlsContext(orgId, async (tx) => {
      await tx.insert(orgGovernanceSettings).values({ organizationId: orgId! });
      const [doc] = await tx
        .insert(documents)
        .values({
          organizationId: orgId!,
          documentType: 'invoice',
          originalFilename: 'backup-check-inv.pdf',
          mimeType: 'application/pdf',
          fileSizeBytes: syntheticPdf.length,
          sha256Hash: archived.sha256Hash,
          storagePath: archived.objectKey,
          storageProvider: archived.provider,
          storageBucket: archived.bucket,
          storageGeneration: archived.generation,
          retentionUntil: archived.retentionUntil,
          status: 'verified',
          processingStatus: 'completed',
          uploadedByUid: testUid,
          uploadedByEmail: `${testUid}@verify.local`,
        })
        .returning();

      await tx.insert(extractions).values({
        organizationId: orgId!,
        documentId: doc.id,
        modelUsed: 'gemini-4-hydrogen',
        vendorName: 'Pacific Valve & Fittings Co.',
        documentNumber: `INV-BKP-${runId}`,
        poReference: `PO-BKP-${runId}`,
        currency: 'USD',
        subtotal: '1250.0000',
        taxAmount: '100.0000',
        totalAmount: '1350.0000',
        mathVerified: true,
      });

      const [inv] = await tx
        .insert(invoices)
        .values({
          organizationId: orgId!,
          documentId: doc.id,
          invoiceNumber: `INV-BKP-${runId}`,
          poReference: `PO-BKP-${runId}`,
          currency: 'USD',
          subtotal: '1250.0000',
          taxAmount: '100.0000',
          totalAmount: '1350.0000',
          status: 'verified',
        })
        .returning();

      await tx.insert(invoiceLines).values({
        organizationId: orgId!,
        invoiceId: inv.id,
        lineNumber: 1,
        sku: 'VALVE-304-2IN',
        normalizedSku: 'VALVE3042IN',
        description: '304 Stainless Ball Valve 2in',
        quantity: '25.0000',
        uom: 'EA',
        unitPrice: '50.0000',
        extendedPrice: '1250.0000',
      });

      await tx.insert(auditLogs).values({
        organizationId: orgId!,
        actorUid: testUid,
        actorEmail: `${testUid}@verify.local`,
        entityType: 'document',
        entityId: String(doc.id),
        action: 'BACKUP_SEED_CREATED',
        reason: 'Synthetic record for logical backup/restore verification',
      });

      // Seed Phase 4.6 Shadow Pilot records (strictly separate from production invoices/export_batches)
      await tx.insert(shadowPartnerOnboardings).values({
        organizationId: orgId!,
        partnerSlug: `shadow-org-${orgId!}`,
        version: 1,
        isActive: true,
        discoveryBaselineJson: { monthlyInvoiceVolume: 400 },
        onboardingChecklistJson: { organizationConfigured: true },
        authorizedCustomerRepresentative: 'Synthetic Rep',
        customerRepTitle: 'Controller',
        customerAdminEmailsJson: [`${testUid}@verify.local`],
        dpaReference: `DPA-BKP-${runId}`,
        retentionDays: 90,
        acceptanceTargetsJson: { minExtractionNormalizedAccuracy: 0.95 },
        status: 'ready_for_shadow_pilot',
      });

      const [sDoc] = await tx
        .insert(shadowPilotDocuments)
        .values({
          shadowDocUid: `SDOC-BKP-${runId}`,
          organizationId: orgId!,
          packetId: `SHD-PKT-${runId}`,
          documentType: 'invoice',
          originalFilename: 'shadow-backup-inv.pdf',
          mimeType: 'application/pdf',
          fileSizeBytes: syntheticPdf.length,
          sha256Hash: archivedShadow.sha256Hash,
          storageProvider: archivedShadow.provider,
          storageBucket: archivedShadow.bucket,
          storageObjectKey: archivedShadow.objectKey,
          storageGeneration: archivedShadow.generation,
          uploadState: 'committed',
          retentionUntil: archivedShadow.retentionUntil,
          pageCount: 1,
          provenanceJson: { sourceOrigin: 'internal_sandbox_fixture', dpaReference: null },
          rawAiExtractionJson: { totalAmount: '1350.00', modelUsed: 'gemini-3.1-flash-lite' },
          humanGroundTruthJson: { totalAmount: '1350.00', mathVerified: true },
          autonomousPostingBlocked: true,
          processingStatus: 'completed',
        })
        .returning();

      await tx.insert(shadowPilotRuns).values({
        runId: `shadow-bkp-run-${runId}`,
        organizationId: orgId!,
        evaluationReportJson: { totals: { totalDocuments: 1 }, shadowMatching: { overallAccuracy: 1 } },
        roiReportJson: { roiStatus: 'pending_customer_baseline_or_documents' },
        acceptanceEvaluationJson: { status: 'pending_customer_documents' },
        modelInfoJson: { primary: 'gemini-3.1-flash-lite' },
        datasetVersion: 'shadow-pilot',
        runStatus: 'completed',
        autonomousPostingEnabled: false,
      });

      await tx.insert(shadowPilotAuditLogs).values({
        organizationId: orgId!,
        shadowDocumentId: sDoc.id,
        actorUid: testUid,
        actorEmail: `${testUid}@verify.local`,
        action: 'SHADOW_BACKUP_SEED_CREATED',
        reason: 'Synthetic shadow record for backup/restore verification',
        metadataJson: { shadowDocUid: sDoc.shadowDocUid },
      });
    });

    // 2. Export logical snapshot artifact
    const snapshotTables = await withOrgRlsContext(orgId, async (tx) => {
      const docs = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      const exts = await tx.select().from(extractions).where(eq(extractions.organizationId, orgId!));
      const invs = await tx.select().from(invoices).where(eq(invoices.organizationId, orgId!));
      const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
      const logs = await tx.select().from(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      const spOnboardings = await tx
        .select()
        .from(shadowPartnerOnboardings)
        .where(eq(shadowPartnerOnboardings.organizationId, orgId!));
      const spDocs = await tx
        .select()
        .from(shadowPilotDocuments)
        .where(eq(shadowPilotDocuments.organizationId, orgId!));
      const spRuns = await tx
        .select()
        .from(shadowPilotRuns)
        .where(eq(shadowPilotRuns.organizationId, orgId!));
      const spAudits = await tx
        .select()
        .from(shadowPilotAuditLogs)
        .where(eq(shadowPilotAuditLogs.organizationId, orgId!));

      return {
        documents: docs,
        extractions: exts,
        invoices: invs,
        invoiceLines: lines,
        auditLogs: logs,
        shadowPartnerOnboardings: spOnboardings,
        shadowPilotDocuments: spDocs,
        shadowPilotRuns: spRuns,
        shadowPilotAuditLogs: spAudits,
      };
    });

    const artifact: LogicalBackupArtifact = {
      schemaVersion: 'phase4.6-rls-shadow-v3',
      createdAt: new Date().toISOString(),
      organizationId: orgId,
      checksumSha256: canonicalPayloadHash(snapshotTables),
      tables: snapshotTables,
    };

    await fs.writeFile(backupFile, JSON.stringify(artifact, null, 2), 'utf8');

    // 3. Re-read & validate checksum before restore
    const loaded = JSON.parse(await fs.readFile(backupFile, 'utf8')) as LogicalBackupArtifact;
    const recomputedHash = canonicalPayloadHash(loaded.tables);
    if (recomputedHash !== loaded.checksumSha256) {
      throw new Error('Backup artifact SHA-256 verification failed.');
    }

    // 4. Simulate database data loss (core via RLS + shadow via authorized governance purge)
    await withOrgRlsContext(orgId, async (tx) => {
      await tx.delete(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
      await tx.delete(invoices).where(eq(invoices.organizationId, orgId!));
      await tx.delete(extractions).where(eq(extractions.organizationId, orgId!));
      await tx.delete(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      await tx.delete(documents).where(eq(documents.organizationId, orgId!));
    });
    await runAdminAuthorizedShadowWipe(adminPool, orgId);

    const afterLossCount = await withOrgRlsContext(orgId, async (tx) => {
      const rows = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      const sRows = await tx
        .select()
        .from(shadowPilotDocuments)
        .where(eq(shadowPilotDocuments.organizationId, orgId!));
      return rows.length + sRows.length;
    });
    if (afterLossCount !== 0) {
      throw new Error(`Expected 0 docs after simulated loss, found ${afterLossCount}`);
    }

    // 5. Restore all 9 tables inside a single atomic RLS-scoped transaction
    await withOrgRlsContext(orgId, async (tx) => {
      for (const d of loaded.tables.documents) {
        await tx.insert(documents).values({
          ...d,
          createdAt: new Date(d.createdAt),
          updatedAt: new Date(d.updatedAt),
          retentionUntil: d.retentionUntil ? new Date(d.retentionUntil) : null,
          primaryApprovedAt: d.primaryApprovedAt ? new Date(d.primaryApprovedAt) : null,
        });
      }
      for (const e of loaded.tables.extractions) {
        await tx.insert(extractions).values({
          ...e,
          createdAt: new Date(e.createdAt),
          updatedAt: new Date(e.updatedAt),
          reviewedAt: e.reviewedAt ? new Date(e.reviewedAt) : null,
        });
      }
      for (const inv of loaded.tables.invoices) {
        await tx.insert(invoices).values({
          ...inv,
          createdAt: new Date(inv.createdAt),
          updatedAt: new Date(inv.updatedAt),
        });
      }
      for (const line of loaded.tables.invoiceLines) {
        await tx.insert(invoiceLines).values({
          ...line,
          createdAt: new Date(line.createdAt),
        });
      }
      for (const log of loaded.tables.auditLogs) {
        await tx.insert(auditLogs).values({
          ...log,
          createdAt: new Date(log.createdAt),
        });
      }
      for (const ob of loaded.tables.shadowPartnerOnboardings) {
        await tx.insert(shadowPartnerOnboardings).values({
          ...ob,
          dpaExecutedAt: ob.dpaExecutedAt ? new Date(ob.dpaExecutedAt) : null,
          createdAt: new Date(ob.createdAt),
          updatedAt: new Date(ob.updatedAt),
        });
      }
      for (const sd of loaded.tables.shadowPilotDocuments) {
        await tx.insert(shadowPilotDocuments).values({
          ...sd,
          retentionUntil: new Date(sd.retentionUntil),
          softDeletedAt: sd.softDeletedAt ? new Date(sd.softDeletedAt) : null,
          createdAt: new Date(sd.createdAt),
          updatedAt: new Date(sd.updatedAt),
        });
      }
      for (const sr of loaded.tables.shadowPilotRuns) {
        await tx.insert(shadowPilotRuns).values({
          ...sr,
          createdAt: new Date(sr.createdAt),
          updatedAt: new Date(sr.updatedAt),
        });
      }
      for (const sa of loaded.tables.shadowPilotAuditLogs) {
        await tx.insert(shadowPilotAuditLogs).values({
          ...sa,
          createdAt: new Date(sa.createdAt),
        });
      }
    });

    // 6. Verify restored counts, totals, immutability, AND object continuity
    const restored = await withOrgRlsContext(orgId, async (tx) => {
      const docs = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      const exts = await tx.select().from(extractions).where(eq(extractions.organizationId, orgId!));
      const invs = await tx.select().from(invoices).where(eq(invoices.organizationId, orgId!));
      const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
      const logs = await tx.select().from(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      const spOnboardings = await tx
        .select()
        .from(shadowPartnerOnboardings)
        .where(eq(shadowPartnerOnboardings.organizationId, orgId!));
      const spDocs = await tx
        .select()
        .from(shadowPilotDocuments)
        .where(eq(shadowPilotDocuments.organizationId, orgId!));
      const spRuns = await tx
        .select()
        .from(shadowPilotRuns)
        .where(eq(shadowPilotRuns.organizationId, orgId!));
      const spAudits = await tx
        .select()
        .from(shadowPilotAuditLogs)
        .where(eq(shadowPilotAuditLogs.organizationId, orgId!));
      return {
        documents: docs,
        extractions: exts,
        invoices: invs,
        invoiceLines: lines,
        auditLogs: logs,
        shadowPartnerOnboardings: spOnboardings,
        shadowPilotDocuments: spDocs,
        shadowPilotRuns: spRuns,
        shadowPilotAuditLogs: spAudits,
      };
    });

    if (
      restored.documents.length !== 1 ||
      restored.extractions.length !== 1 ||
      restored.invoices.length !== 1 ||
      restored.invoiceLines.length !== 1 ||
      restored.auditLogs.length !== 1 ||
      restored.shadowPartnerOnboardings.length !== 1 ||
      restored.shadowPilotDocuments.length !== 1 ||
      restored.shadowPilotRuns.length !== 1 ||
      restored.shadowPilotAuditLogs.length !== 1
    ) {
      throw new Error('Restored row counts did not match pre-backup snapshot.');
    }

    if (String(restored.invoices[0].totalAmount) !== '1350.0000') {
      throw new Error(
        `Restored exact invoice total mismatch: expected 1350.0000, got ${restored.invoices[0].totalAmount}`,
      );
    }

    const restoredDoc = restored.documents[0];
    const retrievedBytes = await readImmutableDocument(restoredDoc.storagePath, {
      organizationId: orgId,
      expectedSha256: restoredDoc.sha256Hash,
      backend: storageBackend,
    });
    const retrievedShadowBytes = await readImmutableDocument(
      restored.shadowPilotDocuments[0].storageObjectKey,
      {
        organizationId: orgId,
        expectedSha256: restored.shadowPilotDocuments[0].sha256Hash,
        backend: storageBackend,
      },
    );
    if (!retrievedBytes.equals(syntheticPdf) || !retrievedShadowBytes.equals(syntheticPdf)) {
      throw new Error('Restored document object bytes did not match original archived PDFs.');
    }

    console.log(
      JSON.stringify(
        {
          status: 'VERIFIED',
          organizationId: orgId,
          checksumSha256: loaded.checksumSha256,
          objectContinuityVerified: true,
          objectSha256: restoredDoc.sha256Hash,
          restoredCounts: {
            documents: restored.documents.length,
            extractions: restored.extractions.length,
            invoices: restored.invoices.length,
            invoiceLines: restored.invoiceLines.length,
            auditLogs: restored.auditLogs.length,
            shadowPartnerOnboardings: restored.shadowPartnerOnboardings.length,
            shadowPilotDocuments: restored.shadowPilotDocuments.length,
            shadowPilotRuns: restored.shadowPilotRuns.length,
            shadowPilotAuditLogs: restored.shadowPilotAuditLogs.length,
          },
          restoredTotalAmount: String(restored.invoices[0].totalAmount),
        },
        null,
        2,
      ),
    );
  } finally {
    await fs.unlink(backupFile).catch(() => {});
    if (orgId !== null) {
      for (const k of [storedObjectKey, storedShadowKey]) {
        if (k) {
          await deleteArchivedDocument({
            organizationId: orgId,
            objectKey: k,
            forceBypassRetention: true,
            backend: storageBackend,
          }).catch(() => {});
        }
      }
      await runAdminAuthorizedShadowWipe(adminPool, orgId).catch(() => {});
      await withOrgRlsContext(orgId, async (tx) => {
        await tx.delete(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
        await tx.delete(invoices).where(eq(invoices.organizationId, orgId!));
        await tx.delete(extractions).where(eq(extractions.organizationId, orgId!));
        await tx.delete(auditLogs).where(eq(auditLogs.organizationId, orgId!));
        await tx.delete(documents).where(eq(documents.organizationId, orgId!));
        await tx.delete(orgGovernanceSettings).where(eq(orgGovernanceSettings.organizationId, orgId!));
      }).catch(() => {});
      await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, orgId)).catch(() => {});
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => {});
    }
    await db.delete(users).where(eq(users.uid, testUid)).catch(() => {});
    await adminPool.end();
    await pool.end();
  }
}

runBackupRestoreVerification().catch((err) => {
  console.error('Backup/restore verification failed:', err);
  process.exit(1);
});
