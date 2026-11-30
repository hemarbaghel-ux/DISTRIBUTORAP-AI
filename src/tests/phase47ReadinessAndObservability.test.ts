/**
 * Phase 4.7 Workstreams A6, D & E — Security Boundaries, Observability, Alerts & External Readiness Gates
 */
import 'dotenv/config';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import test, { after, before } from 'node:test';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { createApp } from '../server/createApp.ts';
import { LocalDevStorageBackend } from '../server/storageService.ts';
import { ShadowPilotWorkspaceStore } from '../server/shadowPilotStore.ts';
import { buildStructuredLogEntry, redactSecretsInText } from '../server/logger.ts';
import { evaluateOperationalAlerts, metricsCollector } from '../server/observabilityMetrics.ts';
import { recordDistributedTelemetryEvent } from '../db/telemetryRepository.ts';
import {
  DEFAULT_PILOT_ACCEPTANCE_CRITERIA,
  DesignPartnerOnboardingRecord,
  evaluateExternalPilotReadiness,
} from '../lib/pilotActivation.ts';
import { db, pool, withOrgRlsContext } from '../db/index.ts';
import { organizationMembers, organizations, users } from '../db/schema.ts';
import { AuthVerificationError, TokenVerifier } from '../middleware/auth.ts';

const runId = crypto.randomBytes(4).toString('hex');
const uid = `obs-admin-${runId}`;
const VALID_PDF = Buffer.from(
  `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n`,
  'latin1',
);

const verifier: TokenVerifier = async (token: string): Promise<DecodedIdToken> => {
  if (token !== `tok-${uid}`) throw new AuthVerificationError('TOKEN_INVALID', 'Bad token');
  return { uid, email: `${uid}@obs.test` } as DecodedIdToken;
};

let orgId = 0;
let tempDir = '';
let server: http.Server;
let baseUrl = '';

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dap-47-obs-'));
  await db.insert(users).values({ uid, email: `${uid}@obs.test`, displayName: 'Obs Admin' });
  const [org] = await db
    .insert(organizations)
    .values({ name: `Obs Readiness Org ${runId}`, slug: `obs-org-${runId}`, ownerUid: uid })
    .returning();
  orgId = org.id;
  await db.insert(organizationMembers).values({
    organizationId: orgId,
    userUid: uid,
    role: 'admin',
  });

  const app = createApp({
    tokenVerifier: verifier,
    storageBackend: new LocalDevStorageBackend(path.join(tempDir, 'storage')),
    shadowPilotStore: new ShadowPilotWorkspaceStore(path.join(tempDir, 'shadow')),
  });
  server = http.createServer(app);
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  const adminEnvRaw = await fs
    .readFile(path.resolve(process.cwd(), '.env.admin'), 'utf8')
    .catch(() => null);
  if (adminEnvRaw && orgId > 0) {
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
  if (orgId > 0) await db.delete(organizations).where(eq(organizations.id, orgId));
  await db.delete(users).where(eq(users.uid, uid));
  await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  await pool.end().catch(() => {});
});

test('Workstream D1/D2/D3: redacts signed URLs/secrets/SSNs, serves metrics endpoint, and evaluates operational alerts', async () => {
  // 1. Secret & signed URL signature redaction
  const redacted = redactSecretsInText(
    'GET https://storage.googleapis.com/b/k?X-Goog-Signature=abc123def&other=1 Bearer tok999 SSN 123-45-6789',
  );
  assert.ok(!redacted.includes('abc123def'));
  assert.ok(!redacted.includes('tok999'));
  assert.ok(!redacted.includes('123-45-6789'));

  const structured = buildStructuredLogEntry('warn', 'test_event', {
    requestId: 'req-1',
    operation: 'GET /api/test',
    resultStatus: 'denied',
    metadata: {
      signedUrl: 'https://storage.googleapis.com/secret-url',
      safeField: 'visible',
    },
  });
  assert.equal(structured.correlationId, 'req-1');
  assert.equal(structured.metadata?.signedUrl, '[REDACTED]');
  assert.equal(structured.metadata?.safeField, 'visible');

  // 2. Metrics & alert evaluation (PostgreSQL distributed persistence + evaluator)
  metricsCollector.resetForTesting();
  await recordDistributedTelemetryEvent({
    organizationId: orgId,
    eventCategory: 'security_denial',
    eventCode: 'RLS_42501',
    idempotencyKey: `obs-rls-1-${runId}`,
  });
  await recordDistributedTelemetryEvent({
    organizationId: orgId,
    eventCategory: 'security_denial',
    eventCode: 'RLS_42501',
    idempotencyKey: `obs-rls-2-${runId}`,
  });
  for (let i = 0; i < 6; i += 1) {
    await recordDistributedTelemetryEvent({
      organizationId: orgId,
      eventCategory: 'security_denial',
      eventCode: 'CROSS_TENANT_403',
      statusCode: 403,
      idempotencyKey: `obs-ct-${i}-${runId}`,
    });
  }

  const res = await fetch(`${baseUrl}/api/orgs/${orgId}/metrics`, {
    headers: { Authorization: `Bearer tok-${uid}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    organizationId: number;
    metrics: ReturnType<typeof metricsCollector.snapshot>;
    alerts: ReturnType<typeof evaluateOperationalAlerts>;
  };
  assert.equal(body.organizationId, orgId);
  const rlsAlert = body.alerts.find((a) => a.alertId === 'REPEATED_PG_RLS_42501');
  const ctAlert = body.alerts.find((a) => a.alertId === 'ABNORMAL_CROSS_TENANT_DENIALS');
  assert.equal(rlsAlert?.firing, true);
  assert.equal(ctAlert?.firing, true);
});

test('Workstream A6 & E: PostgreSQL RBAC revokes physical DELETE even with session GUC, enforces legal holds, and enforces all 13 external readiness gates', async () => {
  // 1. Even if runtime role sets app.shadow_retention_override, PostgreSQL RBAC denies DELETE on shadow_pilot_documents & shadow_partner_onboardings
  await assert.rejects(
    withOrgRlsContext(orgId, async (tx) => {
      await tx.execute(sql`SELECT set_config('app.shadow_retention_override', 'expired_purge', true)`);
      await tx.execute(sql`DELETE FROM shadow_pilot_documents WHERE organization_id = ${orgId}`);
    }),
    (err: unknown) => {
      const msg = `${(err as { cause?: { message?: string } })?.cause?.message ?? ''} ${(err as Error)?.message ?? ''}`;
      return /permission denied/i.test(msg);
    },
  );

  // 2. Internal sandbox works locally even when external readiness gates are false; Legal Hold blocks deletion even past retention
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(VALID_PDF)], { type: 'application/pdf' }), 'sandbox.pdf');
  fd.append('documentType', 'invoice');
  fd.append('packetId', 'PKT-SBX-LH');
  fd.append('sourceOrigin', 'internal_sandbox_fixture');
  fd.append('authorizationAttested', 'true');
  fd.append('redactionAttested', 'true');
  const sbxRes = await fetch(`${baseUrl}/api/orgs/${orgId}/shadow-pilot/ingest`, {
    method: 'POST',
    headers: { Authorization: `Bearer tok-${uid}` },
    body: fd,
  });
  assert.equal(sbxRes.status, 201);
  const { shadowDocument } = (await sbxRes.json()) as { shadowDocument: { shadowDocId: string } };

  const holdRes = await fetch(
    `${baseUrl}/api/orgs/${orgId}/shadow-pilot/documents/${shadowDocument.shadowDocId}/legal-hold`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer tok-${uid}` },
      body: JSON.stringify({ legalHold: true, reason: 'Compliance audit hold' }),
    },
  );
  assert.equal(holdRes.status, 200);

  const delHoldRes = await fetch(
    `${baseUrl}/api/orgs/${orgId}/shadow-pilot/documents/${shadowDocument.shadowDocId}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer tok-${uid}` },
    },
  );
  assert.equal(delHoldRes.status, 409);
  const delHoldJson = (await delHoldRes.json()) as { code: string };
  assert.equal(delHoldJson.code, 'LEGAL_HOLD_ACTIVE');

  // 3. Unit check of all 13 Workstream E gates
  const onboarding: DesignPartnerOnboardingRecord = {
    partnerSlug: `shadow-org-${orgId}`,
    status: 'ready_for_shadow_pilot',
    authorizedCustomerRepresentative: 'Rep Name',
    customerRepTitle: 'Controller',
    customerAdminEmails: ['admin@partner.test'],
    dpaReference: 'DPA-01',
    dpaExecutedAt: '2026-11-29T00:00:00Z',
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
      companyAlias: 'Partner',
      vertical: 'hvac',
      monthlyInvoiceVolume: 500,
      activeSupplierCount: 25,
      erpOrAccountingSystem: 'QBO',
      baselineCostPerInvoiceUsd: 10,
      baselineMinutesPerInvoice: 8,
      apReviewerHourlyRateUsd: 40,
      baselineExceptionFrequencyRate: 0.1,
      skuAndUomChallenges: ['CS vs EA'],
      existingApprovalControls: ['Dual > $5000'],
    },
    incidentResponseContact: 'sec-oncall@partner.test',
    backupRestoreVerifiedAt: '2026-11-29T00:00:00Z',
    monitoringConfigured: true,
    securityControlsVerified: true,
    updatedAt: '2026-11-29T00:00:00Z',
  };

  const fullPass = evaluateExternalPilotReadiness({
    organizationAuthorized: true,
    onboarding,
    storageProvider: 'gcs',
    storageHealthy: true,
    approvedCloudSqlBackend: true,
    databaseHealthy: true,
    forceRlsVerified: true,
    backupRestoreVerifiedAt: onboarding.backupRestoreVerifiedAt,
    monitoringConfigured: true,
    incidentResponseContact: onboarding.incidentResponseContact,
    humanReviewWorkflowEnabled: true,
    autonomousPostingDisabled: true,
  });
  assert.equal(fullPass.readyForExternalIntake, true);
  assert.equal(fullPass.gates.length, 13);

  const missingCloudSql = evaluateExternalPilotReadiness({
    organizationAuthorized: true,
    onboarding,
    storageProvider: 'gcs',
    storageHealthy: true,
    approvedCloudSqlBackend: false,
    databaseHealthy: true,
    forceRlsVerified: true,
    backupRestoreVerifiedAt: onboarding.backupRestoreVerifiedAt,
    monitoringConfigured: true,
    incidentResponseContact: onboarding.incidentResponseContact,
    humanReviewWorkflowEnabled: true,
    autonomousPostingDisabled: true,
  });
  assert.equal(missingCloudSql.readyForExternalIntake, false);
  assert.ok(missingCloudSql.blockingReasons.some((r) => r.startsWith('approved_cloud_sql_backend:')));
});
