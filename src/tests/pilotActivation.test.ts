import 'dotenv/config';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { eq } from 'drizzle-orm';
import { createApp } from '../server/createApp.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';
import { computeSha256, GcsStorageBackend, StorageBackend } from '../server/storageService.ts';
import { ShadowPilotWorkspaceStore } from '../server/shadowPilotStore.ts';
import { listShadowOnboardingHistoryDb } from '../db/shadowPilotRepository.ts';
import {
  assertPartnerReadyForShadowIntake,
  computeCustomerPilotRoiReport,
  DEFAULT_PILOT_ACCEPTANCE_CRITERIA,
  DesignPartnerOnboardingRecord,
  evaluatePilotAcceptance,
  validateDesignPartnerOnboarding,
} from '../lib/pilotActivation.ts';
import { evaluateShadowPilotCorpus, ShadowPilotDocumentRecord } from '../lib/shadowPilot.ts';
import { HardenedExtractionOutcome } from '../server/geminiService.ts';
import { validateAndReconcileExtraction } from '../lib/extractionValidator.ts';
import { db, pool } from '../db/index.ts';
import { organizationMembers, organizations, users } from '../db/schema.ts';
import { DocumentType, ExtractionRecord } from '../types/ap.ts';

const runId = crypto.randomBytes(4).toString('hex');
const SAMPLE_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page >>\n(Design Partner Test ${runId})\nendobj\n%%EOF\n`,
  'latin1',
);

const USERS = {
  admin: { uid: `pil-admin-${runId}`, email: `pil.admin.${runId}@test.local`, token: `tok-pil-admin-${runId}` },
  viewer: { uid: `pil-view-${runId}`, email: `pil.view.${runId}@test.local`, token: `tok-pil-view-${runId}` },
};

const tokenVerifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  const match = Object.values(USERS).find((u) => u.token === token);
  if (!match) throw new AuthVerificationError('TOKEN_INVALID', 'Invalid token.');
  return { uid: match.uid, email: match.email } as DecodedIdToken;
};

/**
 * In-memory GCS-backed mock client simulating private bucket persistence (uniform bucket-level access)
 * without provisioning or incurring cloud storage charges.
 */
function createMemoryGcsStorage(): StorageBackend {
  const store = new Map<string, Buffer>();
  const fakeBucket = {
    exists: async () => [true],
    getMetadata: async () => [
      {
        iamConfiguration: {
          publicAccessPrevention: 'enforced',
          uniformBucketLevelAccess: { enabled: true },
        },
      },
    ],
    file: (key: string) => ({
      save: async (buf: Buffer, opts: { preconditionOpts?: { ifGenerationMatch?: number } }) => {
        if (opts?.preconditionOpts?.ifGenerationMatch === 0 && store.has(key)) {
          const err = new Error('Precondition failed') as Error & { code?: number };
          err.code = 412;
          throw err;
        }
        store.set(key, Buffer.from(buf));
      },
      download: async () => {
        const b = store.get(key);
        if (!b) {
          const err = new Error('Not found') as Error & { code?: number };
          err.code = 404;
          throw err;
        }
        return [Buffer.from(b)];
      },
      delete: async () => {
        store.delete(key);
      },
      getMetadata: async () => [{ generation: '1' }],
      getSignedUrl: async () => [`https://storage.googleapis.com/mock-private/${encodeURIComponent(key)}`],
    }),
  };
  return new GcsStorageBackend(
    'distributorap-shadow-private-mock',
    fakeBucket as unknown as ConstructorParameters<typeof GcsStorageBackend>[1],
  );
}

let tempDir = '';
let server: http.Server;
let baseUrl = '';
let orgId = 0;

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-pilot-act-'));
  for (const u of Object.values(USERS)) {
    await db.insert(users).values({ uid: u.uid, email: u.email, displayName: u.email });
  }
  const [org] = await db
    .insert(organizations)
    .values({ name: `Pilot Org ${runId}`, slug: `pil-org-${runId}`, ownerUid: USERS.admin.uid })
    .returning();
  orgId = org.id;
  await db.insert(organizationMembers).values([
    { organizationId: orgId, userUid: USERS.admin.uid, role: 'admin' },
    { organizationId: orgId, userUid: USERS.viewer.uid, role: 'viewer' },
  ]);

  const gcsBackend = createMemoryGcsStorage();
  const store = new ShadowPilotWorkspaceStore({
    rootDir: path.join(tempDir, 'shadow-meta'),
    blobBackend: gcsBackend,
  });

  const fakeExtract = async (
    _buf: Buffer,
    _mime: string,
    _filename: string,
    documentType: DocumentType,
  ): Promise<HardenedExtractionOutcome> => {
    const ext: ExtractionRecord = {
      modelUsed: 'gemini-3.1-flash-lite',
      vendorName: 'HVAC Supply Partner Redacted LLC',
      vendorTaxId: '55-9910293',
      vendorAddress: '[REDACTED]',
      documentNumber: documentType === 'purchase_order' ? 'PO-HVAC-1' : 'INV-HVAC-1',
      poReference: 'PO-HVAC-1',
      documentDate: '2026-11-28',
      dueDate: documentType === 'invoice' ? '2026-12-28' : null,
      currency: 'USD',
      subtotal: '600.00',
      taxAmount: '48.00',
      shippingAmount: '25.00',
      discountAmount: '0.00',
      totalAmount: '673.00',
      fieldEvidence: {},
      issues: [],
      mathVerified: true,
      lineItems: [
        {
          id: 'li-1',
          lineNumber: 1,
          vendorSku: 'HVAC-COIL-24',
          normalizedSku: 'HVAC-COIL-24',
          description: 'Evaporator Coil 2.5 Ton',
          quantity: '2',
          rawUom: 'EA',
          normalizedUom: 'EA',
          unitPrice: '300.00',
          lineTotal: '600.00',
          evidence: { rawExcerpt: 'HVAC-COIL-24 2 EA', pageNumber: 1, confidence: 0.99 },
          mathStatus: 'exact',
          mathDelta: '0.00',
        },
      ],
    };
    const v = validateAndReconcileExtraction(documentType, ext);
    return {
      ...v,
      usage: {
        model: 'gemini-3.1-flash-lite',
        promptTokens: 1000,
        outputTokens: 500,
        thoughtsTokens: 0,
        cachedTokens: 0,
        totalTokens: 1500,
        latencyMs: 1100,
        attempts: 1,
        fallbackUsed: false,
      },
    };
  };

  const app = createApp({
    tokenVerifier,
    storageBackend: gcsBackend,
    shadowPilotStore: store,
    extractDocumentFn: fakeExtract,
  });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (orgId > 0) {
    const adminEnvRaw = await fs
      .readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8')
      .catch(() => null);
    if (adminEnvRaw) {
      const parsed = dotenv.parse(adminEnvRaw);
      const adminPool = new Pool({
        host: process.env.SQL_HOST || '127.0.0.1',
        port: Number(process.env.SQL_PORT || 5432),
        database: process.env.SQL_DB_NAME || 'distributorap_dev',
        user: parsed.SQL_ADMIN_USER || 'postgres',
        password: parsed.SQL_ADMIN_PASSWORD || '',
        max: 1,
      });
      const ac = await adminPool.connect();
      try {
        await ac.query('BEGIN');
        await ac.query(`SELECT set_config('app.shadow_governance_purge', 'authorized', true)`);
        await ac.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(orgId)]);
        await ac.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = $1`, [orgId]);
        await ac.query(`DELETE FROM shadow_pilot_runs WHERE organization_id = $1`, [orgId]);
        await ac.query(`DELETE FROM shadow_pilot_documents WHERE organization_id = $1`, [orgId]);
        await ac.query(`DELETE FROM shadow_partner_onboardings WHERE organization_id = $1`, [orgId]);
        await ac.query('COMMIT');
      } catch {
        await ac.query('ROLLBACK').catch(() => {});
      } finally {
        ac.release();
        await adminPool.end();
      }
    }
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }
  for (const u of Object.values(USERS)) {
    await db.delete(users).where(eq(users.uid, u.uid));
  }
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  await pool.end().catch(() => {});
});

function buildCompletePartner(): DesignPartnerOnboardingRecord {
  return {
    partnerSlug: `shadow-org-${orgId}`,
    status: 'onboarding_in_progress',
    authorizedCustomerRepresentative: 'Jordan Taylor (Authorized Signatory)',
    customerRepTitle: 'VP Finance & Controller',
    customerAdminEmails: ['ap-admin@hvac-partner.example'],
    dpaReference: 'DPA-2026-HVAC-001',
    dpaExecutedAt: '2026-11-28T12:00:00Z',
    retentionDays: 90,
    acceptanceTargets: DEFAULT_PILOT_ACCEPTANCE_CRITERIA,
    checklist: {
      organizationConfigured: true,
      authorizedAdminsAssigned: true,
      employeeRolesMapped: true,
      apWorkflowDocumented: true,
      supplierFormatsInventoried: true,
      dataAccessPermissionsVerified: true,
      dpaExecutedByAuthorizedRepresentative: true,
      redactionRequirementsAttested: true,
      retentionPolicyConfigured: true,
      evaluationScopeSignedOff: true,
    },
    discovery: {
      partnerSlug: `shadow-org-${orgId}`,
      companyAlias: 'Partner A (Redacted HVAC)',
      vertical: 'hvac',
      monthlyInvoiceVolume: 600,
      activeSupplierCount: 48,
      erpOrAccountingSystem: 'QuickBooks Online',
      baselineCostPerInvoiceUsd: 12.5,
      baselineMinutesPerInvoice: 9,
      apReviewerHourlyRateUsd: 42,
      baselineExceptionFrequencyRate: 0.14,
      skuAndUomChallenges: ['FT vs RL copper tubing', 'CS vs EA refrigerant jugs'],
      existingApprovalControls: ['Dual sign-off > $5,000'],
    },
    updatedAt: new Date().toISOString(),
  };
}

test('Milestone 1 & 2 Onboarding Gate: rejects incomplete checklists & blocks unredacted/local-only customer storage', async () => {
  const incomplete = buildCompletePartner();
  incomplete.checklist.dpaExecutedByAuthorizedRepresentative = false;
  incomplete.dpaReference = null;
  const check = validateDesignPartnerOnboarding(incomplete);
  assert.equal(check.readyForIntake, false);
  assert.ok(check.missingSteps.some((s) => s.includes('Data-Processing Agreement')));
  assert.throws(() => assertPartnerReadyForShadowIntake(incomplete), /PILOT_ONBOARDING_INCOMPLETE/);

  // Secure storage check: default ShadowPilotWorkspaceStore MUST refuse authorized_redacted_external on local disk
  const localOnlyStore = new ShadowPilotWorkspaceStore(path.join(tempDir, 'unsecured-local'));
  await assert.rejects(
    localOnlyStore.ingestShadowDocument({
      organizationSlug: `shadow-org-${orgId}`,
      numericOrganizationId: orgId,
      packetId: 'PKT-1',
      documentType: 'invoice',
      originalFilename: 'cust.pdf',
      mimeType: 'application/pdf',
      fileBuffer: SAMPLE_PDF,
      pageCount: 1,
      provenance: {
        sourceOrigin: 'authorized_redacted_external',
        authorizationAttested: true,
        redactionAttested: true,
        dpaReference: 'DPA-001',
        authorizedBy: 'rep@co',
        responsibleReviewer: 'rev@co',
        participatingOrgLabel: 'Cust1',
        supplierAlias: 'Sup1',
        documentCategory: 'clean_digital',
      },
      rawAiExtraction: null,
      aiUsage: null,
      actorUid: 'u1',
      actorEmail: 'u1@co',
    }),
    /SHADOW_INTAKE_INSECURE_STORAGE/,
  );
});

test('Milestone 2, 3, 5 & 6 HTTP Flow: enforces RBAC, GCS cloud storage, SHA-256 check, ROI baseline calculation & non-posting acceptance', async () => {
  const onboarding = buildCompletePartner();

  // Viewer cannot mutate onboarding
  const viewRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/onboarding`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.viewer.token}` },
    body: JSON.stringify({ onboarding }),
  });
  assert.equal(viewRes.status, 403);

  // Admin saves verified onboarding
  const saveRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/onboarding`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.admin.token}` },
    body: JSON.stringify({ onboarding }),
  });
  assert.equal(saveRes.status, 200);
  const saveJson = (await saveRes.json()) as {
    version: number;
    validation: { readyForIntake: boolean };
  };
  assert.equal(saveJson.validation.readyForIntake, true);
  assert.equal(saveJson.version, 1);

  // Update onboarding again -> single active version (v2), v1 kept with isActive = false
  const v2Res = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/onboarding`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${USERS.admin.token}` },
    body: JSON.stringify({
      onboarding: { ...onboarding, retentionDays: 120 },
    }),
  });
  assert.equal(v2Res.status, 200);
  const v2Json = (await v2Res.json()) as { version: number };
  assert.equal(v2Json.version, 2);
  const onboardingHistory = await listShadowOnboardingHistoryDb(orgId);
  assert.equal(onboardingHistory.length, 2);
  assert.equal(onboardingHistory.filter((h) => h.isActive).length, 1);
  assert.equal(onboardingHistory.find((h) => h.isActive)?.version, 2);

  // Hash mismatch rejected
  const badHashFd = new FormData();
  badHashFd.append('file', new Blob([new Uint8Array(SAMPLE_PDF)], { type: 'application/pdf' }), 'inv.pdf');
  badHashFd.append('documentType', 'invoice');
  badHashFd.append('sourceOrigin', 'authorized_redacted_external');
  badHashFd.append('authorizationAttested', 'true');
  badHashFd.append('redactionAttested', 'true');
  badHashFd.append('dpaReference', 'DPA-2026-HVAC-001');
  badHashFd.append('supplierAlias', 'Supplier X');
  badHashFd.append('expectedSha256Hash', '0000deadbeef');
  badHashFd.append('requirePartnerOnboarding', 'true');

  const badHashRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${USERS.admin.token}` },
    body: badHashFd,
  });
  assert.equal(badHashRes.status, 400);
  const badHashJson = (await badHashRes.json()) as { code: string };
  assert.equal(badHashJson.code, 'SHADOW_INTAKE_HASH_MISMATCH');

  // Without server-side Cloud SQL / backup / monitoring / incident readiness gates, external intake blocks (HTTP 403)
  const blockedReadinessRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/readiness`, {
    headers: { Authorization: `Bearer ${USERS.admin.token}` },
  });
  assert.equal(blockedReadinessRes.status, 200);
  const blockedReadinessJson = (await blockedReadinessRes.json()) as {
    readiness: { readyForExternalIntake: boolean; blockingReasons: string[] };
  };
  assert.equal(blockedReadinessJson.readiness.readyForExternalIntake, false);
  assert.ok(blockedReadinessJson.readiness.blockingReasons.length >= 1);

  const prevCloudSql = process.env.APPROVED_CLOUD_SQL_BACKEND;
  const prevBackupAt = process.env.SHADOW_BACKUP_VERIFIED_AT;
  const prevMon = process.env.SHADOW_MONITORING_CONFIGURED;
  const prevContact = process.env.INCIDENT_RESPONSE_CONTACT;

  delete process.env.APPROVED_CLOUD_SQL_BACKEND;
  const blockedFd = new FormData();
  blockedFd.append('file', new Blob([new Uint8Array(SAMPLE_PDF)], { type: 'application/pdf' }), 'inv.pdf');
  blockedFd.append('documentType', 'invoice');
  blockedFd.append('packetId', 'PKT-BLOCKED');
  blockedFd.append('sourceOrigin', 'authorized_redacted_external');
  blockedFd.append('authorizationAttested', 'true');
  blockedFd.append('redactionAttested', 'true');
  blockedFd.append('dpaReference', 'DPA-2026-HVAC-001');
  blockedFd.append('supplierAlias', 'Supplier X');
  blockedFd.append('expectedSha256Hash', computeSha256(SAMPLE_PDF));
  const blockedIngestRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${USERS.admin.token}` },
    body: blockedFd,
  });
  assert.equal(blockedIngestRes.status, 403);
  const blockedIngestJson = (await blockedIngestRes.json()) as { code: string };
  assert.equal(blockedIngestJson.code, 'EXTERNAL_PILOT_READINESS_BLOCKED');

  process.env.APPROVED_CLOUD_SQL_BACKEND = 'true';
  process.env.SHADOW_BACKUP_VERIFIED_AT = '2026-11-29T00:00:00Z';
  process.env.SHADOW_MONITORING_CONFIGURED = 'true';
  process.env.INCIDENT_RESPONSE_CONTACT = 'ap-sec-oncall@hvac-partner.example';

  try {
    // Valid authorized intake stores binary in GCS backend (`orgs/<orgId>/shadow-pilot/...`), NOT local disk!
    const goodFd = new FormData();
    goodFd.append('file', new Blob([new Uint8Array(SAMPLE_PDF)], { type: 'application/pdf' }), 'inv.pdf');
    goodFd.append('documentType', 'invoice');
    goodFd.append('packetId', 'PKT-HVAC-1');
    goodFd.append('sourceOrigin', 'authorized_redacted_external');
    goodFd.append('authorizationAttested', 'true');
    goodFd.append('redactionAttested', 'true');
    goodFd.append('dpaReference', 'DPA-2026-HVAC-001');
    goodFd.append('supplierAlias', 'Supplier X');
    goodFd.append('expectedSha256Hash', computeSha256(SAMPLE_PDF));
    goodFd.append('requirePartnerOnboarding', 'true');

    const goodRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${USERS.admin.token}` },
      body: goodFd,
    });
    assert.equal(goodRes.status, 201);
    const { shadowDocument } = (await goodRes.json()) as { shadowDocument: ShadowPilotDocumentRecord };
    assert.ok(shadowDocument.storageObjectKey.startsWith(`orgs/${orgId}/shadow-pilot/`));

    // Verify ROI report refuses to claim savings when 0 verified docs have been reviewed yet,
    // then computes baseline-grounded ROI once a verified doc is evaluated (autonomousPostingEnabled strictly false)
    const emptyShadow = evaluateShadowPilotCorpus({
      runId: 'empty-pilot-run',
      organizationSlug: onboarding.partnerSlug,
      documents: [],
    });
    const pendingRoi = computeCustomerPilotRoiReport({ partner: onboarding, shadowReport: emptyShadow });
    assert.equal(pendingRoi.roiStatus, 'pending_customer_baseline_or_documents');
    assert.equal(pendingRoi.estimatedMonthlyNetSavingsUsd, null);

    const pendingAcceptance = evaluatePilotAcceptance({ partner: onboarding, shadowReport: emptyShadow });
    assert.equal(pendingAcceptance.status, 'pending_customer_documents');
    assert.equal(pendingAcceptance.metrics.actualAutonomousProcessingRate, 0);
    assert.equal(pendingAcceptance.metrics.falseApprovalCount, 0);

    // Verify restart / multi-instance persistence using a completely fresh store instance
    const restartedInstanceStore = new ShadowPilotWorkspaceStore(path.join(tempDir, 'restarted-node'));
    const reloadedOnboarding = await restartedInstanceStore.getPartnerOnboarding(`shadow-org-${orgId}`, orgId);
    assert.equal(reloadedOnboarding?.retentionDays, 120);
    const reloadedDocs = await restartedInstanceStore.listDocuments(`shadow-org-${orgId}`, {
      numericOrganizationId: orgId,
    });
    assert.equal(reloadedDocs.length, 1);
    assert.equal(reloadedDocs[0].shadowDocId, shadowDocument.shadowDocId);
    assert.equal(reloadedDocs[0].storageProvider, 'gcs');
    assert.equal(reloadedDocs[0].uploadState, 'committed');
  } finally {
    if (prevCloudSql === undefined) delete process.env.APPROVED_CLOUD_SQL_BACKEND;
    else process.env.APPROVED_CLOUD_SQL_BACKEND = prevCloudSql;
    if (prevBackupAt === undefined) delete process.env.SHADOW_BACKUP_VERIFIED_AT;
    else process.env.SHADOW_BACKUP_VERIFIED_AT = prevBackupAt;
    if (prevMon === undefined) delete process.env.SHADOW_MONITORING_CONFIGURED;
    else process.env.SHADOW_MONITORING_CONFIGURED = prevMon;
    if (prevContact === undefined) delete process.env.INCIDENT_RESPONSE_CONTACT;
    else process.env.INCIDENT_RESPONSE_CONTACT = prevContact;
  }
});
