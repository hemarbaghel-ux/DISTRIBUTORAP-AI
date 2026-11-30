import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { pool } from '../src/db/index.ts';
import { ShadowPilotWorkspaceStore } from '../src/server/shadowPilotStore.ts';
import { scanUploadedDocumentSecurity } from '../src/server/documentSecurity.ts';
import {
  classifyGeminiError,
  extractStructuredDocument,
  PRIMARY_EXTRACTION_MODEL,
} from '../src/server/geminiService.ts';
import {
  ShadowDocumentCategory,
  ShadowHumanGroundTruth,
  ShadowPilotEvaluationRunReport,
  ShadowSourceOrigin,
} from '../src/lib/shadowPilot.ts';
import { renderSyntheticArtifact } from '../src/lib/syntheticDocRenderer.ts';
import { DocumentType } from '../src/types/ap.ts';

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function renderShadowPilotMarkdownReport(report: ShadowPilotEvaluationRunReport): string {
  const lines: string[] = [];
  lines.push(`# DistributorAP AI — Shadow Pilot Evaluation Report`);
  lines.push(``);
  lines.push(`- **Run ID**: \`${report.runId}\``);
  lines.push(`- **Workspace Org**: \`${report.organizationSlug}\``);
  lines.push(`- **Evaluation Scope**: ${report.evalScopeNote}`);
  lines.push(`- **Participating External Organizations**: ${report.participatingExternalOrgsCount}`);
  lines.push(`- **Authorized External Redacted Documents**: ${report.authorizedExternalDocsCount}`);
  lines.push(`- **Internal Sandbox Test Fixtures**: ${report.internalSandboxDocsCount}`);
  lines.push(`- **Autonomous Financial Posting Enabled**: \`${report.shadowMatching.autonomousPostingEnabled}\``);
  lines.push(``);

  lines.push(`## 1. Totals & Processing Summary`);
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Total Documents | ${report.totals.totalDocuments} |`);
  lines.push(`| Succeeded Extractions | ${report.totals.succeededExtractions} |`);
  lines.push(`| Failed Extractions | ${report.totals.failedExtractions} |`);
  lines.push(`| Human-Verified Ground-Truth Docs | ${report.totals.humanVerifiedDocuments} |`);
  lines.push(`| Shadow Three-Way Invoices Matched | ${report.totals.totalInvoicesMatched} |`);
  lines.push(``);

  lines.push(`## 2. Extraction Accuracy by Document Type & Category`);
  lines.push(`| Document Type | Count | Norm Header % | Financial Field % |`);
  lines.push(`| --- | ---: | ---: | ---: |`);
  for (const [dt, stats] of Object.entries(report.byDocumentType)) {
    if (stats.count > 0) {
      lines.push(`| ${dt} | ${stats.count} | ${pct(stats.normalizedHeaderAccuracy)} | ${pct(stats.financialFieldAccuracy)} |`);
    }
  }
  lines.push(``);
  lines.push(`| Category | Docs | Succeeded | Exact Header % | Norm Header % | Financial % | Line Recall / Prec | Missing % | Corrections/Doc |`);
  lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |`);
  for (const cat of report.byCategory) {
    lines.push(
      `| ${cat.category} | ${cat.documentCount} | ${cat.succeededCount} | ${pct(cat.exactHeaderAccuracy)} | ${pct(cat.normalizedHeaderAccuracy)} | ${pct(cat.financialFieldAccuracy)} | ${pct(cat.lineRecall)} / ${pct(cat.linePrecision)} | ${pct(cat.missingFieldRate)} | ${cat.manualCorrectionsPerDoc.toFixed(2)} |`,
    );
  }
  lines.push(``);

  lines.push(`## 3. Financial Field & Line-Item Accuracy`);
  lines.push(`| Financial Field | Evaluated | Exact % | Normalized % |`);
  lines.push(`| --- | ---: | ---: | ---: |`);
  for (const [f, st] of Object.entries(report.financialFieldAccuracy)) {
    lines.push(`| ${f} | ${st.evaluated} | ${pct(st.exactRate)} | ${pct(st.normalizedRate)} |`);
  }
  lines.push(``);
  lines.push(
    `- **Line Items**: expected=${report.lineItemMetrics.expectedTotal}, extracted=${report.lineItemMetrics.extractedTotal}, Precision=${pct(report.lineItemMetrics.precision)}, Recall=${pct(report.lineItemMetrics.recall)}`,
  );
  lines.push(``);

  lines.push(`## 4. Shadow Matching & Calibration`);
  lines.push(`- **Overall Shadow Match Accuracy**: ${pct(report.shadowMatching.overallAccuracy)}`);
  lines.push(`- **False MATCH on Exceptions**: ${report.shadowMatching.falseMatchOnExceptionCount}`);
  lines.push(
    `- **Confidence Calibration**: avgRawConf=${report.confidenceCalibration.avgRawConfidence ?? 'N/A'}, empiricalAcc=${report.confidenceCalibration.empiricalNormalizedAccuracy !== null ? pct(report.confidenceCalibration.empiricalNormalizedAccuracy) : 'N/A'}, ECE=${report.confidenceCalibration.expectedCalibrationError ?? 'N/A'}, Brier=${report.confidenceCalibration.brierScore ?? 'N/A'}`,
  );
  lines.push(``);

  lines.push(`## 5. Human Workload & Intervention Metrics`);
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Manual Corrections per Invoice | ${report.workloadMetrics.manualCorrectionsPerInvoice.toFixed(2)} |`);
  lines.push(`| Avg Human Review Time | ${report.workloadMetrics.avgHumanReviewTimeMs} ms |`);
  lines.push(`| Avg Exception Resolution Time | ${report.workloadMetrics.avgExceptionResolutionTimeMs} ms |`);
  lines.push(`| Requires Manual Verification Rate | ${pct(report.workloadMetrics.requiresManualVerificationRate)} |`);
  lines.push(`| Requires Exception Handling Rate | ${pct(report.workloadMetrics.requiresFinancialExceptionHandlingRate)} |`);
  lines.push(`| Eligible for Straight-Through Processing | ${pct(report.workloadMetrics.eligibleForStraightThroughRate)} |`);
  lines.push(`| Actual Autonomous Posting Rate | ${pct(report.workloadMetrics.actualStraightThroughProcessingRate)} (disabled in pilot) |`);
  lines.push(`| False Approval Count | ${report.workloadMetrics.falseApprovalCount} |`);
  lines.push(``);

  lines.push(`## 6. Cost, Latency & Model Comparison`);
  lines.push(
    `- **Latency**: avg=${report.costAndPerformance.avgLatencyMs}ms, p50=${report.costAndPerformance.p50LatencyMs}ms, p95=${report.costAndPerformance.p95LatencyMs}ms`,
  );
  lines.push(
    `- **Tokens & Cost**: totalTokens=${report.costAndPerformance.totalTokens}, totalCost=$${report.costAndPerformance.totalEstimatedCostUsd.toFixed(6)}, cost/successfulDoc=${report.costAndPerformance.costPerSuccessfulDocUsd !== null ? '$' + report.costAndPerformance.costPerSuccessfulDocUsd.toFixed(6) : 'N/A'}, fallbackRate=${pct(report.costAndPerformance.fallbackRate)}, failedRequests=${report.costAndPerformance.failedApiRequests}`,
  );
  if (report.modelComparison) {
    lines.push(``);
    lines.push(`> ${report.modelComparison.statisticalCaveat}`);
    lines.push(``);
    lines.push(`| Model | Attempted | Succeeded | Failure % | Norm Header % | Line Prec / Rec | Avg Lat (ms) | Cost / Doc |`);
    lines.push(`| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |`);
    for (const r of report.modelComparison.models) {
      lines.push(
        `| ${r.model} | ${r.documentsAttempted} | ${r.documentsSucceeded} | ${pct(r.apiFailureRate)} | ${pct(r.normalizedHeaderAccuracy)} | ${pct(r.linePrecision)} / ${pct(r.lineRecall)} | ${r.avgLatencyMs} | ${r.costPerSuccessfulDocUsd !== null ? '$' + r.costPerSuccessfulDocUsd.toFixed(6) : 'N/A'} |`,
      );
    }
  }
  lines.push(``);
  return lines.join('\n');
}

async function runSandboxSmoke(live: boolean): Promise<void> {
  const suffix = crypto.randomBytes(4).toString('hex');
  const orgSlug = `shadow-smoke-${suffix}`;
  const smokeUid = `cli-sandbox-${suffix}`;
  const tempRoot = path.resolve(process.cwd(), 'workspace', 'shadow-pilot-smoke');
  await fs.rm(tempRoot, { recursive: true, force: true });
  const store = new ShadowPilotWorkspaceStore(tempRoot);

  await pool.query(
    `INSERT INTO users (uid, email, display_name) VALUES ($1, $2, 'Shadow Smoke Runner') ON CONFLICT (uid) DO NOTHING`,
    [smokeUid, 'qa-lead@distributorap.local'],
  );
  const orgRow = await pool.query<{ id: number }>(
    `INSERT INTO organizations (name, slug, owner_uid) VALUES ($1, $2, $3) RETURNING id`,
    [`Shadow Smoke Sandbox ${suffix}`, orgSlug, smokeUid],
  );
  const numericOrgId = orgRow.rows[0].id;

  try {

  // Use existing local test invoice + rendered diverse non-standard PO & scanned handwritten-note slip
  const testInvPath = path.resolve(
    process.cwd(),
    'workspace',
    'test-invoices',
    'Northstar_INV-TEST-2026-001.pdf',
  );
  const invPdfExists = await fs.stat(testInvPath).then(() => true).catch(() => false);
  const invBuf = invPdfExists
    ? await fs.readFile(testInvPath)
    : renderSyntheticArtifact({
        docId: 'SBX-INV-1',
        documentType: 'invoice',
        layout: 'compact_wholesale',
        format: 'pdf',
        vendorName: 'Pacific Redacted Distributor Co.',
        vendorTaxId: '91-4402918',
        vendorAddress: '[REDACTED ADDRESS]',
        buyerName: '[REDACTED BUYER]',
        buyerAddress: '[REDACTED]',
        documentNumber: 'SBX-INV-100',
        poReference: 'SBX-PO-100',
        documentDate: '2026-11-28',
        dueDate: '2026-12-28',
        currency: 'USD',
        subtotal: '425.00',
        taxAmount: '34.00',
        shippingAmount: '15.00',
        discountAmount: '0.00',
        totalAmount: '474.00',
        lineItems: [
          { lineNumber: 1, vendorSku: 'RED-SKU-01', description: 'Industrial Flange', quantity: '10', uom: 'EA', unitPrice: '42.50', lineTotal: '425.00' },
        ],
      }).buffer;

  const poArt = renderSyntheticArtifact({
    docId: 'SBX-PO-1',
    documentType: 'purchase_order',
    layout: 'remittance_boxed',
    format: 'pdf',
    vendorName: 'Northstar Industrial Supply Corp.',
    vendorTaxId: '47-1102938',
    vendorAddress: '[REDACTED]',
    buyerName: '[REDACTED BUYER]',
    buyerAddress: '[REDACTED]',
    documentNumber: 'PO-TEST-2026-001',
    poReference: 'PO-TEST-2026-001',
    documentDate: '2026-11-20',
    dueDate: null,
    currency: 'USD',
    subtotal: '500.00',
    taxAmount: '0.00',
    shippingAmount: '0.00',
    discountAmount: '0.00',
    totalAmount: '500.00',
    lineItems: [
      { lineNumber: 1, vendorSku: 'NS-100', description: 'Heavy Hex Bolt M10', quantity: '20', uom: 'CS', unitPrice: '25.00', lineTotal: '500.00' },
    ],
  });

  const docsSpec: Array<{
    buf: Buffer;
    mime: 'application/pdf' | 'image/png';
    name: string;
    type: DocumentType;
    cat: ShadowDocumentCategory;
  }> = [
    { buf: poArt.buffer, mime: poArt.mimeType, name: poArt.filename, type: 'purchase_order', cat: 'inconsistent_layout' },
    { buf: invBuf, mime: 'application/pdf', name: path.basename(testInvPath), type: 'invoice', cat: 'complex_tax' },
  ];

  const ingestedIds: string[] = [];
  for (const item of docsSpec) {
    const scan = scanUploadedDocumentSecurity(item.buf, item.mime);
    if (!scan.safe) throw new Error(scan.reason ?? 'Security scan failed');

    let rawAi = null;
    let aiUsage = {
      model: live ? PRIMARY_EXTRACTION_MODEL : 'offline-smoke',
      fallbackUsed: false,
      attempts: 1,
      latencyMs: 5,
      promptTokens: 100,
      outputTokens: 50,
      thoughtsTokens: 0,
      cachedTokens: 0,
      totalTokens: 150,
      status: 'success' as const,
      errorCode: null as string | null,
    };

    if (live) {
      try {
        const res = await extractStructuredDocument(item.buf, item.mime, item.name, item.type, {
          modelOverride: 'gemini-3.1-flash-lite',
          fallbackModel: null,
        });
        rawAi = res.extraction;
        aiUsage = {
          model: res.usage.model,
          fallbackUsed: res.usage.fallbackUsed ?? false,
          attempts: res.usage.attempts,
          latencyMs: res.usage.latencyMs,
          promptTokens: res.usage.promptTokens,
          outputTokens: res.usage.outputTokens,
          thoughtsTokens: res.usage.thoughtsTokens ?? 0,
          cachedTokens: res.usage.cachedTokens ?? 0,
          totalTokens: res.usage.totalTokens,
          status: 'success',
          errorCode: null,
        };
      } catch (err) {
        const cls = classifyGeminiError(err);
        aiUsage = { ...aiUsage, status: 'error' as const, errorCode: cls.code } as unknown as typeof aiUsage;
      }
    }

    const saved = await store.ingestShadowDocument({
      organizationSlug: orgSlug,
      packetId: 'SBX-PKT-1',
      documentType: item.type,
      originalFilename: item.name,
      mimeType: item.mime,
      fileBuffer: item.buf,
      pageCount: scan.pageCount,
      provenance: {
        sourceOrigin: 'internal_sandbox_fixture' as ShadowSourceOrigin,
        authorizationAttested: true,
        redactionAttested: true,
        dpaReference: null,
        authorizedBy: 'qa-lead@distributorap.local',
        participatingOrgLabel: 'internal-sandbox',
        supplierAlias: 'Sandbox Fixture',
        documentCategory: item.cat,
      },
      rawAiExtraction: rawAi,
      aiUsage,
      actorUid: 'cli-sandbox',
      actorEmail: 'qa-lead@distributorap.local',
    });
    ingestedIds.push(saved.shadowDocId);

    if (rawAi) {
      const gt: ShadowHumanGroundTruth = {
        vendorName: rawAi.vendorName,
        vendorTaxId: rawAi.vendorTaxId,
        documentNumber: rawAi.documentNumber,
        poReference: rawAi.poReference,
        documentDate: rawAi.documentDate,
        dueDate: rawAi.dueDate,
        currency: rawAi.currency,
        subtotal: rawAi.subtotal,
        taxAmount: rawAi.taxAmount,
        shippingAmount: rawAi.shippingAmount,
        discountAmount: rawAi.discountAmount,
        totalAmount: rawAi.totalAmount,
        mathVerified: rawAi.mathVerified,
        expectedPacketOutcome: item.type === 'invoice' ? 'MISSING_GOODS_RECEIPT' : undefined,
        lineItems: rawAi.lineItems.map((l) => ({
          lineNumber: l.lineNumber,
          vendorSku: l.vendorSku ?? '',
          normalizedSku: l.normalizedSku ?? '',
          description: l.description,
          quantity: l.quantity,
          rawUom: l.rawUom ?? 'EA',
          normalizedUom: l.normalizedUom,
          unitPrice: l.unitPrice,
          lineTotal: l.lineTotal,
        })),
        workload: {
          reviewerEmail: 'qa-lead@distributorap.local',
          reviewedAt: new Date().toISOString(),
          humanReviewDurationMs: 12000,
          exceptionResolutionDurationMs: item.type === 'invoice' ? 8500 : 0,
          notes: 'Sandbox smoke verification',
        },
      };
      await store.saveHumanGroundTruth({
        organizationSlug: orgSlug,
        shadowDocId: saved.shadowDocId,
        humanGroundTruth: gt,
        correctedExtraction: rawAi,
        actorUid: 'cli-sandbox',
        actorEmail: 'qa-lead@distributorap.local',
      });
    }
  }

  const report = await store.executeShadowRun({
    organizationSlug: orgSlug,
    numericOrganizationId: numericOrgId,
    runId: live ? 'shadow-sandbox-live-smoke' : 'shadow-sandbox-offline-smoke',
    actorUid: smokeUid,
    actorEmail: 'qa-lead@distributorap.local',
  });
  console.log(renderShadowPilotMarkdownReport(report));
  } finally {
    const adminEnvPath = path.resolve(process.cwd(), '.env.admin');
    const adminEnvRaw = await fs.readFile(adminEnvPath, 'utf8').catch(() => null);
    if (adminEnvRaw) {
      const parsed = dotenv.parse(adminEnvRaw);
      const adminUser = parsed.SQL_ADMIN_USER || 'postgres';
      const adminPassword = parsed.SQL_ADMIN_PASSWORD || '';
      if (adminPassword) {
        const adminPool = new Pool({
          host: process.env.SQL_HOST || '127.0.0.1',
          port: Number(process.env.SQL_PORT || 5432),
          database: process.env.SQL_DB_NAME || 'distributorap_dev',
          user: adminUser,
          password: adminPassword,
          max: 1,
        });
        const c = await adminPool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('app.current_org_id', $1, true)`, [String(numericOrgId)]);
          await c.query(`SELECT set_config('app.shadow_governance_purge', 'authorized', true)`);
          await c.query(`DELETE FROM shadow_pilot_audit_logs WHERE organization_id = $1`, [numericOrgId]);
          await c.query(`DELETE FROM shadow_pilot_runs WHERE organization_id = $1`, [numericOrgId]);
          await c.query(`DELETE FROM shadow_pilot_documents WHERE organization_id = $1`, [numericOrgId]);
          await c.query(`DELETE FROM shadow_partner_onboardings WHERE organization_id = $1`, [numericOrgId]);
          await c.query(`DELETE FROM organizations WHERE id = $1`, [numericOrgId]);
          await c.query(`DELETE FROM users WHERE uid = $1`, [smokeUid]);
          await c.query('COMMIT');
        } catch {
          await c.query('ROLLBACK').catch(() => {});
        } finally {
          c.release();
          await adminPool.end();
        }
      }
    }
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    await pool.end().catch(() => {});
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('shadow-pilot.ts');
if (isCli) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--sandbox-smoke')) {
    runSandboxSmoke(args.has('--live')).catch((err) => {
      console.error('Shadow pilot smoke run failed:', err);
      process.exit(1);
    });
  } else {
    console.log(
      'Usage: tsx scripts/shadow-pilot.ts --sandbox-smoke [--live]\nFor authorized external documents, ingest via authenticated POST /api/orgs/:orgId/shadow-pilot/ingest with authorizationAttested=true, redactionAttested=true, and dpaReference.',
    );
  }
}
