/**
 * Milestone 5 — Non-Destructive Backup & Restore Verification Script
 *
 * Verifies round-trip backup integrity against the live Cloud SQL PostgreSQL instance using
 * a strictly isolated synthetic test organization (never mutates existing tenant data):
 *   1. Seeds synthetic tenant records (document, extraction, invoice, invoice_lines, audit_log).
 *   2. Exports a canonical JSON logical backup snapshot with SHA-256 checksum.
 *   3. Verifies backup artifact checksum before restore.
 *   4. Simulates tenant data loss by deleting the synthetic org's tenant records.
 *   5. Restores all records inside a single PostgreSQL RLS-scoped transaction.
 *   6. Verifies restored row counts and exact decimal totals match pre-backup values 100%.
 *   7. Cleans up the temporary synthetic organization and backup artifact in `finally`.
 */
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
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
  users,
} from '../src/db/schema.ts';
import {
  deleteArchivedDocument,
  LocalDevStorageBackend,
  readImmutableDocument,
  saveImmutableDocument,
} from '../src/server/storageService.ts';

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
  };
}

function canonicalPayloadHash(tables: LogicalBackupArtifact['tables']): string {
  return crypto.createHash('sha256').update(JSON.stringify(tables)).digest('hex');
}

async function runBackupRestoreVerification() {
  const runId = crypto.randomBytes(4).toString('hex');
  const testUid = `backup-verify-${runId}`;
  const backupFile = path.join(os.tmpdir(), `distributor-ap-backup-verify-${runId}.json`);
  const tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), `ap-backup-obj-${runId}-`));
  const storageBackend = new LocalDevStorageBackend(tempStorageDir);
  const syntheticPdf = Buffer.from(
    `%PDF-1.4\n% Backup verification synthetic invoice ${runId}\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF\n`,
    'utf8',
  );
  let orgId: number | null = null;
  let storedObjectKey: string | null = null;

  try {
    // 1. Seed isolated synthetic test organization & financial records + archived document object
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
    });

    // 2. Export logical snapshot artifact
    const snapshotTables = await withOrgRlsContext(orgId, async (tx) => {
      const docs = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      const exts = await tx.select().from(extractions).where(eq(extractions.organizationId, orgId!));
      const invs = await tx.select().from(invoices).where(eq(invoices.organizationId, orgId!));
      const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
      const logs = await tx.select().from(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      return { documents: docs, extractions: exts, invoices: invs, invoiceLines: lines, auditLogs: logs };
    });

    const artifact: LogicalBackupArtifact = {
      schemaVersion: 'phase3.1-rls-obj-v2',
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

    // 4. Simulate database data loss for the isolated synthetic org (archived object remains intact)
    await withOrgRlsContext(orgId, async (tx) => {
      await tx.delete(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
      await tx.delete(invoices).where(eq(invoices.organizationId, orgId!));
      await tx.delete(extractions).where(eq(extractions.organizationId, orgId!));
      await tx.delete(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      await tx.delete(documents).where(eq(documents.organizationId, orgId!));
    });

    const afterLossCount = await withOrgRlsContext(orgId, async (tx) => {
      const rows = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      return rows.length;
    });
    if (afterLossCount !== 0) {
      throw new Error(`Expected 0 documents after simulated loss, found ${afterLossCount}`);
    }

    // 5. Restore all tables inside a single atomic RLS-scoped transaction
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
    });

    // 6. Verify restored row counts, exact financial totals, audit logs, AND archived object continuity
    const restored = await withOrgRlsContext(orgId, async (tx) => {
      const docs = await tx.select().from(documents).where(eq(documents.organizationId, orgId!));
      const exts = await tx.select().from(extractions).where(eq(extractions.organizationId, orgId!));
      const invs = await tx.select().from(invoices).where(eq(invoices.organizationId, orgId!));
      const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.organizationId, orgId!));
      const logs = await tx.select().from(auditLogs).where(eq(auditLogs.organizationId, orgId!));
      return { documents: docs, extractions: exts, invoices: invs, invoiceLines: lines, auditLogs: logs };
    });

    if (
      restored.documents.length !== 1 ||
      restored.extractions.length !== 1 ||
      restored.invoices.length !== 1 ||
      restored.invoiceLines.length !== 1 ||
      restored.auditLogs.length !== 1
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
    if (!retrievedBytes.equals(syntheticPdf)) {
      throw new Error('Restored document object bytes did not match original archived PDF.');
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
          },
          restoredTotalAmount: String(restored.invoices[0].totalAmount),
        },
        null,
        2,
      ),
    );
  } finally {
    await fs.unlink(backupFile).catch(() => {});
    if (orgId !== null && storedObjectKey) {
      await deleteArchivedDocument({
        organizationId: orgId,
        objectKey: storedObjectKey,
        forceBypassRetention: true,
        backend: storageBackend,
      }).catch(() => {});
    }
    await fs.rm(tempStorageDir, { recursive: true, force: true }).catch(() => {});
    if (orgId !== null) {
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
    await pool.end();
  }
}

runBackupRestoreVerification().catch((err) => {
  console.error('Backup/restore verification failed:', err);
  process.exit(1);
});
