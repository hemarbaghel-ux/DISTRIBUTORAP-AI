import crypto from 'node:crypto';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import { db, DbTransaction, withOrgRlsContext } from './index.ts';
import {
  aiUsageLogs,
  approvals,
  auditLogs,
  documents,
  exceptions,
  exportBatches,
  exportItems,
  extractionLineItems,
  extractionResults,
  extractions,
  goodsReceipts,
  invoiceLines,
  invoices,
  matchResults,
  organizationMembers,
  organizations,
  orgGovernanceSettings,
  processingJobs,
  products,
  purchaseOrderLines,
  purchaseOrders,
  receiptLines,
  unitConversions,
  users,
  vendors,
  vendorVerifications,
} from './schema.ts';
import {
  ApExceptionRecord,
  AuditLogRecord,
  DashboardMetrics,
  DocumentRecord,
  DocumentStatus,
  DocumentType,
  ExceptionReviewStatus,
  ExportBatchRecord,
  ExtractionRecord,
  FieldEvidence,
  HeaderEvidenceMap,
  LineItemRecord,
  MatchOutcome,
  OrganizationRecord,
  OrgGovernanceSettings,
  ProcessingJobRecord,
  ProcessingJobStatus,
  ProcessingStatus,
  ReviewIssue,
  ThreeWayMatchLine,
  ThreeWayMatchResult,
  UnitConversionRule,
  VendorSearchSource,
} from '../types/ap.ts';
import {
  DEFAULT_TOLERANCE,
  normalizeVendorName,
  runOrganizationThreeWayMatches,
  ThreeWayToleranceConfig,
} from '../lib/threeWayMatch.ts';
import { formatDecimal, parseDecimal, sumDecimals, tryParseDecimal } from '../lib/decimal.ts';
import { normalizeSku, normalizeUom } from '../lib/extractionValidator.ts';
import { hasOrgPermission, normalizeOrgRole } from '../lib/rbac.ts';
import {
  buildVerifiedAccountingCsv,
  buildVerifiedAccountingJson,
} from '../lib/exportFormatter.ts';
import { computeSha256 } from '../server/storageService.ts';
import { AiUsageMetrics, PRIMARY_EXTRACTION_MODEL } from '../server/geminiService.ts';
import { computePercentileMs, estimateAiUsageCostUsd } from '../lib/aiCostModel.ts';
import { logEvent } from '../server/logger.ts';

function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${base || 'org'}-${Math.random().toString(36).slice(2, 7)}`;
}

function toNumericOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const parsed = tryParseDecimal(raw);
  return parsed !== null ? formatDecimal(parsed, 4) : null;
}

function toNumericOrZero(raw: string | null | undefined): string {
  const parsed = tryParseDecimal(raw);
  return parsed !== null ? formatDecimal(parsed, 4) : '0.0000';
}

// ============================================================================
// Identity & Multi-Tenant Organization Membership
// ============================================================================

export async function ensureUserAndOrganizations(
  uid: string,
  email: string,
  displayName?: string | null,
): Promise<OrganizationRecord[]> {
  await db
    .insert(users)
    .values({ uid, email, displayName: displayName ?? null })
    .onConflictDoUpdate({
      target: users.uid,
      set: { email, displayName: displayName ?? null },
    });

  const memberships = await db
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      role: organizationMembers.role,
    })
    .from(organizationMembers)
    .innerJoin(organizations, eq(organizationMembers.organizationId, organizations.id))
    .where(eq(organizationMembers.userUid, uid));

  if (memberships.length > 0) {
    return memberships.map((m) => ({
      id: String(m.id),
      name: m.name,
      slug: m.slug,
      role: normalizeOrgRole(m.role),
    }));
  }

  const defaultOrgName = `${email.split('@')[0] || 'Wholesale'} Distribution Co.`;
  const [createdOrg] = await db
    .insert(organizations)
    .values({
      name: defaultOrgName,
      slug: slugify(defaultOrgName),
      ownerUid: uid,
    })
    .returning();

  await db.insert(organizationMembers).values({
    organizationId: createdOrg.id,
    userUid: uid,
    role: 'admin',
  });

  await withOrgRlsContext(createdOrg.id, async (tx) => {
    await tx
      .insert(orgGovernanceSettings)
      .values({ organizationId: createdOrg.id })
      .onConflictDoNothing();
  });

  return [
    {
      id: String(createdOrg.id),
      name: createdOrg.name,
      slug: createdOrg.slug,
      role: 'admin',
    },
  ];
}

export async function createOrganizationForUser(
  uid: string,
  name: string,
): Promise<OrganizationRecord> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Organization name is required.');
  }

  const [created] = await db
    .insert(organizations)
    .values({
      name: trimmed,
      slug: slugify(trimmed),
      ownerUid: uid,
    })
    .returning();

  await db.insert(organizationMembers).values({
    organizationId: created.id,
    userUid: uid,
    role: 'admin',
  });

  await withOrgRlsContext(created.id, async (tx) => {
    await tx
      .insert(orgGovernanceSettings)
      .values({ organizationId: created.id })
      .onConflictDoNothing();
  });

  return {
    id: String(created.id),
    name: created.name,
    slug: created.slug,
    role: 'admin',
  };
}

export async function assertOrgMembership(uid: string, organizationId: number): Promise<string> {
  const rows = await db
    .select({ role: organizationMembers.role })
    .from(organizationMembers)
    .where(
      and(
        eq(organizationMembers.organizationId, organizationId),
        eq(organizationMembers.userUid, uid),
      ),
    )
    .limit(1);

  if (rows.length === 0) {
    throw new Error('FORBIDDEN_ORG_ACCESS');
  }
  return normalizeOrgRole(rows[0].role);
}

// ============================================================================
// Governance Settings, Quotas & AI Usage Tracking
// ============================================================================

async function getGovernanceTx(tx: DbTransaction, organizationId: number): Promise<OrgGovernanceSettings> {
  const rows = await tx
    .select()
    .from(orgGovernanceSettings)
    .where(eq(orgGovernanceSettings.organizationId, organizationId))
    .limit(1);

  if (rows.length > 0) {
    const r = rows[0];
    return {
      organizationId: String(r.organizationId),
      dualApprovalThreshold: String(r.dualApprovalThreshold),
      dailyIngestLimit: r.dailyIngestLimit,
      dailyTokenBudget: r.dailyTokenBudget,
      documentRetentionDays: r.documentRetentionDays,
    };
  }

  const [inserted] = await tx
    .insert(orgGovernanceSettings)
    .values({
      organizationId,
      dualApprovalThreshold: '10000.0000',
      dailyIngestLimit: Number(process.env.ORG_DAILY_INGEST_LIMIT || 200),
      dailyTokenBudget: Number(process.env.ORG_DAILY_TOKEN_BUDGET || 500000),
      documentRetentionDays: Number(process.env.DOCUMENT_RETENTION_DAYS || 2555),
    })
    .returning();

  return {
    organizationId: String(inserted.organizationId),
    dualApprovalThreshold: String(inserted.dualApprovalThreshold),
    dailyIngestLimit: inserted.dailyIngestLimit,
    dailyTokenBudget: inserted.dailyTokenBudget,
    documentRetentionDays: inserted.documentRetentionDays,
  };
}

export async function getOrgGovernanceSettings(organizationId: number): Promise<OrgGovernanceSettings> {
  return withOrgRlsContext(organizationId, (tx) => getGovernanceTx(tx, organizationId));
}

export async function updateOrgGovernanceSettings(params: {
  organizationId: number;
  dualApprovalThreshold?: string;
  dailyIngestLimit?: number;
  dailyTokenBudget?: number;
  documentRetentionDays?: number;
  actorUid: string;
  actorEmail: string;
}): Promise<OrgGovernanceSettings> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const before = await getGovernanceTx(tx, params.organizationId);

    const nextThreshold =
      params.dualApprovalThreshold !== undefined
        ? toNumericOrZero(params.dualApprovalThreshold)
        : before.dualApprovalThreshold;
    const nextIngestLimit =
      params.dailyIngestLimit !== undefined && params.dailyIngestLimit >= 1
        ? Math.min(10000, Math.floor(params.dailyIngestLimit))
        : before.dailyIngestLimit;
    const nextTokenBudget =
      params.dailyTokenBudget !== undefined && params.dailyTokenBudget >= 1000
        ? Math.min(50_000_000, Math.floor(params.dailyTokenBudget))
        : before.dailyTokenBudget;
    const nextRetentionDays =
      params.documentRetentionDays !== undefined && params.documentRetentionDays >= 30
        ? Math.min(36500, Math.floor(params.documentRetentionDays))
        : before.documentRetentionDays;

    await tx
      .update(orgGovernanceSettings)
      .set({
        dualApprovalThreshold: nextThreshold,
        dailyIngestLimit: nextIngestLimit,
        dailyTokenBudget: nextTokenBudget,
        documentRetentionDays: nextRetentionDays,
        updatedAt: new Date(),
      })
      .where(eq(orgGovernanceSettings.organizationId, params.organizationId));

    const after: OrgGovernanceSettings = {
      organizationId: String(params.organizationId),
      dualApprovalThreshold: nextThreshold,
      dailyIngestLimit: nextIngestLimit,
      dailyTokenBudget: nextTokenBudget,
      documentRetentionDays: nextRetentionDays,
    };

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'governance_settings',
      entityId: String(params.organizationId),
      action: 'GOVERNANCE_SETTINGS_UPDATED',
      reason: 'Updated organization approval thresholds and processing quotas',
      beforeJson: before,
      afterJson: after,
    });

    return after;
  });
}

export async function enforceOrganizationQuotas(organizationId: number): Promise<{
  allowed: boolean;
  reason?: string;
  ingestedLast24h: number;
  tokensLast24h: number;
  settings: OrgGovernanceSettings;
}> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const settings = await getGovernanceTx(tx, organizationId);
    const since = new Date(Date.now() - 86_400_000);

    const [docCountRow] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(documents)
      .where(and(eq(documents.organizationId, organizationId), gte(documents.createdAt, since)));

    const [tokenSumRow] = await tx
      .select({ total: sql<number>`coalesce(sum(${aiUsageLogs.totalTokens}), 0)::int` })
      .from(aiUsageLogs)
      .where(and(eq(aiUsageLogs.organizationId, organizationId), gte(aiUsageLogs.createdAt, since)));

    const ingestedLast24h = docCountRow?.count ?? 0;
    const tokensLast24h = tokenSumRow?.total ?? 0;

    if (ingestedLast24h >= settings.dailyIngestLimit) {
      return {
        allowed: false,
        reason: `Daily document ingestion quota reached (${ingestedLast24h}/${settings.dailyIngestLimit} documents in 24h).`,
        ingestedLast24h,
        tokensLast24h,
        settings,
      };
    }

    if (tokensLast24h >= settings.dailyTokenBudget) {
      return {
        allowed: false,
        reason: `Daily AI extraction token budget reached (${tokensLast24h}/${settings.dailyTokenBudget} tokens in 24h).`,
        ingestedLast24h,
        tokensLast24h,
        settings,
      };
    }

    return { allowed: true, ingestedLast24h, tokensLast24h, settings };
  });
}

export async function recordAiUsageLog(params: {
  organizationId: number;
  documentId?: number | null;
  operation: 'extract_document' | 'verify_vendor';
  usage: AiUsageMetrics;
  status: 'success' | 'error';
  errorCode?: string | null;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx.insert(aiUsageLogs).values({
      organizationId: params.organizationId,
      documentId: params.documentId ?? null,
      operation: params.operation,
      model: params.usage.model,
      promptTokens: params.usage.promptTokens,
      outputTokens: params.usage.outputTokens,
      totalTokens: params.usage.totalTokens,
      latencyMs: params.usage.latencyMs,
      attempts: params.usage.attempts,
      status: params.status,
      errorCode: params.errorCode ?? null,
    });
  });
}

export interface OrganizationAiCostPerformanceAnalytics {
  organizationId: number;
  windowDays: number;
  totalRequests: number;
  successfulRequests: number;
  failedRequests: number;
  primaryModelRequests: number;
  fallbackModelRequests: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningAndOtherTokens: number;
  totalTokens: number;
  totalEstimatedCostUsd: number;
  costPerSuccessfulDocumentUsd: number | null;
  byModel: Record<
    string,
    {
      requests: number;
      succeeded: number;
      failed: number;
      inputTokens: number;
      outputTokens: number;
      reasoningAndOtherTokens: number;
      totalTokens: number;
      avgLatencyMs: number;
      estimatedCostUsd: number;
    }
  >;
  failedRequestsByErrorCode: Record<string, number>;
}

/**
 * Computes Milestone 6 per-organization cost and performance analytics from `ai_usage_logs`
 * strictly within the caller's PostgreSQL RLS organization context.
 */
export async function getOrganizationAiCostAndPerformanceAnalytics(
  organizationId: number,
  options?: { days?: number },
): Promise<OrganizationAiCostPerformanceAnalytics> {
  const windowDays = Math.max(1, Math.min(365, Math.floor(options?.days ?? 30)));
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(aiUsageLogs)
      .where(and(eq(aiUsageLogs.organizationId, organizationId), gte(aiUsageLogs.createdAt, since)));

    const latencies: number[] = [];
    const failedRequestsByErrorCode: Record<string, number> = {};
    const byModel: OrganizationAiCostPerformanceAnalytics['byModel'] = {};

    let successfulRequests = 0;
    let failedRequests = 0;
    let primaryModelRequests = 0;
    let fallbackModelRequests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningAndOtherTokens = 0;
    let totalTokens = 0;
    let totalEstimatedCostUsd = 0;

    for (const r of rows) {
      latencies.push(r.latencyMs);
      const isSuccess = r.status === 'success';
      if (isSuccess) successfulRequests += 1;
      else {
        failedRequests += 1;
        const code = r.errorCode ?? 'UNKNOWN_ERROR';
        failedRequestsByErrorCode[code] = (failedRequestsByErrorCode[code] ?? 0) + 1;
      }

      if (r.model === PRIMARY_EXTRACTION_MODEL) {
        primaryModelRequests += 1;
      } else {
        fallbackModelRequests += 1;
      }

      const inferredReasoning = Math.max(0, r.totalTokens - r.promptTokens - r.outputTokens);
      const rowCost = estimateAiUsageCostUsd({
        model: r.model,
        promptTokens: r.promptTokens,
        outputTokens: r.outputTokens,
        totalTokens: r.totalTokens,
      });

      inputTokens += r.promptTokens;
      outputTokens += r.outputTokens;
      reasoningAndOtherTokens += inferredReasoning;
      totalTokens += r.totalTokens;
      totalEstimatedCostUsd += rowCost;

      if (!byModel[r.model]) {
        byModel[r.model] = {
          requests: 0,
          succeeded: 0,
          failed: 0,
          inputTokens: 0,
          outputTokens: 0,
          reasoningAndOtherTokens: 0,
          totalTokens: 0,
          avgLatencyMs: 0,
          estimatedCostUsd: 0,
        };
      }
      const m = byModel[r.model];
      m.requests += 1;
      if (isSuccess) m.succeeded += 1;
      else m.failed += 1;
      m.inputTokens += r.promptTokens;
      m.outputTokens += r.outputTokens;
      m.reasoningAndOtherTokens += inferredReasoning;
      m.totalTokens += r.totalTokens;
      m.avgLatencyMs += r.latencyMs;
      m.estimatedCostUsd += rowCost;
    }

    for (const m of Object.values(byModel)) {
      m.avgLatencyMs = m.requests > 0 ? Math.round(m.avgLatencyMs / m.requests) : 0;
      m.estimatedCostUsd = Math.round(m.estimatedCostUsd * 1_000_000) / 1_000_000;
    }

    const roundedTotalCost = Math.round(totalEstimatedCostUsd * 1_000_000) / 1_000_000;
    const sumLatency = latencies.reduce((a, b) => a + b, 0);

    return {
      organizationId,
      windowDays,
      totalRequests: rows.length,
      successfulRequests,
      failedRequests,
      primaryModelRequests,
      fallbackModelRequests,
      avgLatencyMs: rows.length > 0 ? Math.round(sumLatency / rows.length) : 0,
      p50LatencyMs: computePercentileMs(latencies, 50),
      p95LatencyMs: computePercentileMs(latencies, 95),
      inputTokens,
      outputTokens,
      reasoningAndOtherTokens,
      totalTokens,
      totalEstimatedCostUsd: roundedTotalCost,
      costPerSuccessfulDocumentUsd:
        successfulRequests > 0
          ? Math.round((roundedTotalCost / successfulRequests) * 1_000_000) / 1_000_000
          : null,
      byModel,
      failedRequestsByErrorCode,
    };
  });
}

// ============================================================================
// Duplicate Detection, Vendor/Product Upserts & Document Ingestion Lifecycle
// ============================================================================

export async function hasDuplicateHashInOrg(
  organizationId: number,
  sha256Hash: string,
): Promise<boolean> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const existing = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(
        and(eq(documents.organizationId, organizationId), eq(documents.sha256Hash, sha256Hash)),
      )
      .limit(1);
    return existing.length > 0;
  });
}

async function upsertVendorTx(
  tx: DbTransaction,
  organizationId: number,
  ext: ExtractionRecord,
): Promise<number | null> {
  if (!ext.vendorName || !ext.vendorName.trim()) return null;
  const normalized = normalizeVendorName(ext.vendorName);
  if (!normalized) return null;

  const existing = await tx
    .select()
    .from(vendors)
    .where(and(eq(vendors.organizationId, organizationId), eq(vendors.normalizedName, normalized)))
    .limit(1);

  if (existing.length > 0) {
    const row = existing[0];
    if ((!row.taxId && ext.vendorTaxId) || (!row.address && ext.vendorAddress)) {
      await tx
        .update(vendors)
        .set({
          taxId: row.taxId ?? ext.vendorTaxId ?? null,
          address: row.address ?? ext.vendorAddress ?? null,
          updatedAt: new Date(),
        })
        .where(and(eq(vendors.id, row.id), eq(vendors.organizationId, organizationId)));
    }
    return row.id;
  }

  const [created] = await tx
    .insert(vendors)
    .values({
      organizationId,
      name: ext.vendorName.trim(),
      normalizedName: normalized,
      taxId: ext.vendorTaxId ?? null,
      address: ext.vendorAddress ?? null,
      defaultCurrency: ext.currency || 'USD',
    })
    .returning({ id: vendors.id });

  return created.id;
}

async function upsertProductsTx(
  tx: DbTransaction,
  organizationId: number,
  vendorId: number | null,
  lineItems: LineItemRecord[],
): Promise<void> {
  for (const line of lineItems) {
    const normSku = normalizeSku(line.normalizedSku ?? line.vendorSku);
    if (!normSku) continue;
    const existing = await tx
      .select({ id: products.id })
      .from(products)
      .where(and(eq(products.organizationId, organizationId), eq(products.normalizedSku, normSku)))
      .limit(1);

    if (existing.length === 0) {
      await tx.insert(products).values({
        organizationId,
        vendorId,
        sku: line.vendorSku ?? normSku,
        normalizedSku: normSku,
        description: line.description || 'Unnamed Item',
        defaultUom: line.normalizedUom || 'EA',
        standardUnitPrice: toNumericOrNull(line.unitPrice),
      });
    }
  }
}

async function syncStructuredDomainRecordTx(
  tx: DbTransaction,
  params: {
    organizationId: number;
    documentId: number;
    documentType: DocumentType;
    status: DocumentStatus;
    extraction: ExtractionRecord;
  },
): Promise<void> {
  const { organizationId, documentId, documentType, status, extraction: ext } = params;
  const vendorId = await upsertVendorTx(tx, organizationId, ext);
  await upsertProductsTx(tx, organizationId, vendorId, ext.lineItems);

  let linkedPoId: number | null = null;
  if (documentType !== 'purchase_order' && ext.poReference && ext.poReference.trim()) {
    const poRows = await tx
      .select({ id: purchaseOrders.id, poNumber: purchaseOrders.poNumber })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.organizationId, organizationId));
    const target = ext.poReference.trim().toUpperCase();
    const found = poRows.find((r) => (r.poNumber ?? '').trim().toUpperCase() === target);
    linkedPoId = found?.id ?? null;
  }

  if (documentType === 'purchase_order') {
    const existingPo = await tx
      .select({ id: purchaseOrders.id })
      .from(purchaseOrders)
      .where(
        and(
          eq(purchaseOrders.organizationId, organizationId),
          eq(purchaseOrders.documentId, documentId),
        ),
      )
      .limit(1);

    let poId: number;
    if (existingPo.length > 0) {
      poId = existingPo[0].id;
      await tx
        .update(purchaseOrders)
        .set({
          vendorId,
          poNumber: ext.documentNumber ?? ext.poReference,
          orderDate: ext.documentDate,
          expectedDate: ext.dueDate,
          currency: ext.currency || 'USD',
          subtotal: toNumericOrNull(ext.subtotal),
          taxAmount: toNumericOrNull(ext.taxAmount),
          freightAmount: toNumericOrNull(ext.shippingAmount),
          discountAmount: toNumericOrNull(ext.discountAmount),
          totalAmount: toNumericOrNull(ext.totalAmount),
          status,
          updatedAt: new Date(),
        })
        .where(and(eq(purchaseOrders.id, poId), eq(purchaseOrders.organizationId, organizationId)));
      await tx
        .delete(purchaseOrderLines)
        .where(
          and(
            eq(purchaseOrderLines.purchaseOrderId, poId),
            eq(purchaseOrderLines.organizationId, organizationId),
          ),
        );
    } else {
      const [created] = await tx
        .insert(purchaseOrders)
        .values({
          organizationId,
          documentId,
          vendorId,
          poNumber: ext.documentNumber ?? ext.poReference,
          orderDate: ext.documentDate,
          expectedDate: ext.dueDate,
          currency: ext.currency || 'USD',
          subtotal: toNumericOrNull(ext.subtotal),
          taxAmount: toNumericOrNull(ext.taxAmount),
          freightAmount: toNumericOrNull(ext.shippingAmount),
          discountAmount: toNumericOrNull(ext.discountAmount),
          totalAmount: toNumericOrNull(ext.totalAmount),
          status,
        })
        .returning({ id: purchaseOrders.id });
      poId = created.id;
    }

    if (ext.lineItems.length > 0) {
      await tx.insert(purchaseOrderLines).values(
        ext.lineItems.map((line) => ({
          organizationId,
          purchaseOrderId: poId,
          lineNumber: line.lineNumber,
          sku: line.vendorSku,
          normalizedSku: line.normalizedSku,
          description: line.description,
          orderedQuantity: toNumericOrZero(line.quantity),
          uom: line.normalizedUom || 'EA',
          unitPrice: toNumericOrZero(line.unitPrice),
          extendedPrice: toNumericOrZero(line.lineTotal),
          taxAmount: toNumericOrNull(line.taxAmount),
        })),
      );
    }
    return;
  }

  if (documentType === 'packing_slip') {
    const existingGr = await tx
      .select({ id: goodsReceipts.id })
      .from(goodsReceipts)
      .where(
        and(
          eq(goodsReceipts.organizationId, organizationId),
          eq(goodsReceipts.documentId, documentId),
        ),
      )
      .limit(1);

    let grId: number;
    if (existingGr.length > 0) {
      grId = existingGr[0].id;
      await tx
        .update(goodsReceipts)
        .set({
          vendorId,
          purchaseOrderId: linkedPoId,
          receiptNumber: ext.documentNumber,
          poReference: ext.poReference,
          receiptDate: ext.documentDate,
          status,
          updatedAt: new Date(),
        })
        .where(and(eq(goodsReceipts.id, grId), eq(goodsReceipts.organizationId, organizationId)));
      await tx
        .delete(receiptLines)
        .where(
          and(
            eq(receiptLines.goodsReceiptId, grId),
            eq(receiptLines.organizationId, organizationId),
          ),
        );
    } else {
      const [created] = await tx
        .insert(goodsReceipts)
        .values({
          organizationId,
          documentId,
          vendorId,
          purchaseOrderId: linkedPoId,
          receiptNumber: ext.documentNumber,
          poReference: ext.poReference,
          receiptDate: ext.documentDate,
          status,
        })
        .returning({ id: goodsReceipts.id });
      grId = created.id;
    }

    if (ext.lineItems.length > 0) {
      await tx.insert(receiptLines).values(
        ext.lineItems.map((line) => ({
          organizationId,
          goodsReceiptId: grId,
          lineNumber: line.lineNumber,
          sku: line.vendorSku,
          normalizedSku: line.normalizedSku,
          description: line.description,
          receivedQuantity: toNumericOrZero(line.quantity),
          uom: line.normalizedUom || 'EA',
        })),
      );
    }
    return;
  }

  // Invoice
  const existingInv = await tx
    .select({ id: invoices.id })
    .from(invoices)
    .where(and(eq(invoices.organizationId, organizationId), eq(invoices.documentId, documentId)))
    .limit(1);

  let invId: number;
  if (existingInv.length > 0) {
    invId = existingInv[0].id;
    await tx
      .update(invoices)
      .set({
        vendorId,
        purchaseOrderId: linkedPoId,
        invoiceNumber: ext.documentNumber,
        poReference: ext.poReference,
        invoiceDate: ext.documentDate,
        dueDate: ext.dueDate,
        currency: ext.currency || 'USD',
        subtotal: toNumericOrNull(ext.subtotal),
        taxAmount: toNumericOrNull(ext.taxAmount),
        freightAmount: toNumericOrNull(ext.shippingAmount),
        discountAmount: toNumericOrNull(ext.discountAmount),
        totalAmount: toNumericOrNull(ext.totalAmount),
        status,
        updatedAt: new Date(),
      })
      .where(and(eq(invoices.id, invId), eq(invoices.organizationId, organizationId)));
    await tx
      .delete(invoiceLines)
      .where(and(eq(invoiceLines.invoiceId, invId), eq(invoiceLines.organizationId, organizationId)));
  } else {
    const [created] = await tx
      .insert(invoices)
      .values({
        organizationId,
        documentId,
        vendorId,
        purchaseOrderId: linkedPoId,
        invoiceNumber: ext.documentNumber,
        poReference: ext.poReference,
        invoiceDate: ext.documentDate,
        dueDate: ext.dueDate,
        currency: ext.currency || 'USD',
        subtotal: toNumericOrNull(ext.subtotal),
        taxAmount: toNumericOrNull(ext.taxAmount),
        freightAmount: toNumericOrNull(ext.shippingAmount),
        discountAmount: toNumericOrNull(ext.discountAmount),
        totalAmount: toNumericOrNull(ext.totalAmount),
        status,
      })
      .returning({ id: invoices.id });
    invId = created.id;
  }

  if (ext.lineItems.length > 0) {
    await tx.insert(invoiceLines).values(
      ext.lineItems.map((line) => ({
        organizationId,
        invoiceId: invId,
        lineNumber: line.lineNumber,
        sku: line.vendorSku,
        normalizedSku: line.normalizedSku,
        description: line.description,
        quantity: toNumericOrZero(line.quantity),
        uom: line.normalizedUom || 'EA',
        unitPrice: toNumericOrZero(line.unitPrice),
        extendedPrice: toNumericOrZero(line.lineTotal),
        taxRate: toNumericOrNull(line.taxRate),
        taxAmount: toNumericOrNull(line.taxAmount),
      })),
    );
  }
}

export async function createPendingDocumentRecord(params: {
  organizationId: number;
  documentType: DocumentType;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  storagePath: string;
  storageProvider?: 'gcs' | 'local_dev';
  storageBucket?: string | null;
  storageGeneration?: string | null;
  retentionUntil?: Date | null;
  pageCount?: number;
  securityFlags?: string[];
  idempotencyKey?: string;
  initialJobStatus?: 'queued' | 'running';
  maxAttempts?: number;
  actorUid: string;
  actorEmail: string;
}): Promise<{ documentId: number; jobId: number; replayed: boolean }> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const idempKey =
      params.idempotencyKey?.trim() ||
      `ingest_${params.organizationId}_${params.sha256Hash.slice(0, 16)}_${crypto.randomUUID().slice(0, 8)}`;

    // Idempotent job check: if caller supplies an explicit idempotency key that already exists, return existing document
    if (params.idempotencyKey?.trim()) {
      const existingJobs = await tx
        .select()
        .from(processingJobs)
        .where(
          and(
            eq(processingJobs.organizationId, params.organizationId),
            eq(processingJobs.idempotencyKey, idempKey),
          ),
        )
        .limit(1);
      if (existingJobs.length > 0) {
        return {
          documentId: existingJobs[0].documentId,
          jobId: existingJobs[0].id,
          replayed: true,
        };
      }
    }

    const isQueued = params.initialJobStatus === 'queued';
    const maxAttempts = Math.max(1, Math.min(10, Math.floor(params.maxAttempts ?? 3)));

    const [createdDoc] = await tx
      .insert(documents)
      .values({
        organizationId: params.organizationId,
        documentType: params.documentType,
        originalFilename: params.originalFilename,
        mimeType: params.mimeType,
        fileSizeBytes: params.fileSizeBytes,
        sha256Hash: params.sha256Hash,
        storagePath: params.storagePath,
        storageProvider: params.storageProvider ?? 'local_dev',
        storageBucket: params.storageBucket ?? null,
        storageGeneration: params.storageGeneration ?? null,
        retentionUntil: params.retentionUntil ?? null,
        pageCount: params.pageCount ?? 1,
        securityFlagsJson: params.securityFlags ?? [],
        status: 'processing',
        processingStatus: isQueued ? 'queued' : 'extracting',
        processingError: null,
        uploadedByUid: params.actorUid,
        uploadedByEmail: params.actorEmail,
      })
      .returning({ id: documents.id });

    const [createdJob] = await tx
      .insert(processingJobs)
      .values({
        organizationId: params.organizationId,
        documentId: createdDoc.id,
        idempotencyKey: idempKey,
        jobType: 'document_extraction',
        stage: isQueued ? 'queued' : 'extracting',
        status: isQueued ? 'queued' : 'running',
        attemptCount: isQueued ? 0 : 1,
        maxAttempts,
      })
      .returning({ id: processingJobs.id });

    if (params.securityFlags && params.securityFlags.length > 0) {
      await tx.insert(auditLogs).values({
        organizationId: params.organizationId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        entityType: 'document',
        entityId: String(createdDoc.id),
        action: 'SECURITY_PROMPT_INJECTION_SIGNAL_FLAGGED',
        reason: `Suspicious instruction patterns detected in uploaded document: ${params.securityFlags.join(', ')}`,
        beforeJson: null,
        afterJson: { securityFlags: params.securityFlags, filename: params.originalFilename },
      });
    }

    return { documentId: createdDoc.id, jobId: createdJob.id, replayed: false };
  });
}

function mapProcessingJobRow(row: typeof processingJobs.$inferSelect): ProcessingJobRecord {
  return {
    id: String(row.id),
    organizationId: String(row.organizationId),
    documentId: String(row.documentId),
    idempotencyKey: row.idempotencyKey,
    jobType: row.jobType,
    stage: row.stage,
    status: row.status as ProcessingJobStatus,
    attemptCount: row.attemptCount,
    maxAttempts: row.maxAttempts,
    lastError: row.lastError ?? null,
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function listOrganizationProcessingJobs(
  organizationId: number,
  limit = 100,
): Promise<ProcessingJobRecord[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(processingJobs)
      .where(eq(processingJobs.organizationId, organizationId))
      .orderBy(desc(processingJobs.createdAt))
      .limit(Math.max(1, Math.min(250, limit)));
    return rows.map(mapProcessingJobRow);
  });
}

export async function getDocumentProcessingJob(
  organizationId: number,
  documentId: number,
): Promise<ProcessingJobRecord | null> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(processingJobs)
      .where(
        and(
          eq(processingJobs.organizationId, organizationId),
          eq(processingJobs.documentId, documentId),
        ),
      )
      .orderBy(desc(processingJobs.createdAt))
      .limit(1);
    return rows.length > 0 ? mapProcessingJobRow(rows[0]) : null;
  });
}

/**
 * Atomically claims a queued or retryable failed job so concurrent workers
 * cannot process the same document simultaneously or create duplicate records.
 */
export async function claimProcessingJob(params: {
  organizationId: number;
  jobId: number;
  actorUid: string;
  actorEmail: string;
  allowRetryFromFailed?: boolean;
  workerInstanceId?: string;
  leaseDurationMs?: number;
}): Promise<
  | {
      claimed: true;
      job: ProcessingJobRecord;
      document: {
        documentId: number;
        documentType: DocumentType;
        originalFilename: string;
        mimeType: string;
        storagePath: string;
        sha256Hash: string;
      };
    }
  | {
      claimed: false;
      reason:
        | 'JOB_NOT_FOUND'
        | 'DOCUMENT_NOT_FOUND'
        | 'JOB_ALREADY_RUNNING'
        | 'JOB_ALREADY_COMPLETED'
        | 'JOB_DEAD_LETTERED'
        | 'JOB_MAX_ATTEMPTS_REACHED';
      job: ProcessingJobRecord | null;
    }
> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const now = new Date();
    const leaseDurationMs = Math.max(1_000, params.leaseDurationMs ?? 90_000);
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const workerInstanceId =
      params.workerInstanceId ?? `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    const eligibleStatuses = params.allowRetryFromFailed === false ? ['queued'] : ['queued', 'failed'];

    // Atomic conditional claim (with expired lease crash recovery) prevents concurrent duplicate runs
    const claimedRows = await tx
      .update(processingJobs)
      .set({
        status: 'running',
        stage: 'extracting',
        attemptCount: sql`${processingJobs.attemptCount} + 1`,
        lastError: null,
        workerInstanceId,
        leaseExpiresAt,
        heartbeatAt: now,
        nextRetryAt: null,
        startedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(processingJobs.id, params.jobId),
          eq(processingJobs.organizationId, params.organizationId),
          sql`${processingJobs.attemptCount} < ${processingJobs.maxAttempts}`,
          or(
            inArray(processingJobs.status, eligibleStatuses),
            and(
              eq(processingJobs.status, 'running'),
              isNotNull(processingJobs.leaseExpiresAt),
              lt(processingJobs.leaseExpiresAt, now),
            ),
          ),
        ),
      )
      .returning();

    if (claimedRows.length === 0) {
      const [existing] = await tx
        .select()
        .from(processingJobs)
        .where(
          and(
            eq(processingJobs.id, params.jobId),
            eq(processingJobs.organizationId, params.organizationId),
          ),
        )
        .limit(1);
      if (!existing) {
        return { claimed: false, reason: 'JOB_NOT_FOUND', job: null };
      }
      const mapped = mapProcessingJobRow(existing);
      if (existing.status === 'running') {
        return { claimed: false, reason: 'JOB_ALREADY_RUNNING', job: mapped };
      }
      if (existing.status === 'completed') {
        return { claimed: false, reason: 'JOB_ALREADY_COMPLETED', job: mapped };
      }
      if (existing.status === 'dead_letter') {
        return { claimed: false, reason: 'JOB_DEAD_LETTERED', job: mapped };
      }
      return { claimed: false, reason: 'JOB_MAX_ATTEMPTS_REACHED', job: mapped };
    }

    const claimedJob = claimedRows[0];
    const [doc] = await tx
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.id, claimedJob.documentId),
          eq(documents.organizationId, params.organizationId),
        ),
      )
      .limit(1);

    if (!doc) {
      await tx
        .update(processingJobs)
        .set({
          status: 'dead_letter',
          stage: 'dead_letter',
          lastError: 'Associated document record was not found.',
          updatedAt: new Date(),
        })
        .where(eq(processingJobs.id, claimedJob.id));
      return { claimed: false, reason: 'DOCUMENT_NOT_FOUND', job: mapProcessingJobRow(claimedJob) };
    }

    await tx
      .update(documents)
      .set({
        status: 'processing',
        processingStatus: 'extracting',
        processingError: null,
        updatedAt: new Date(),
      })
      .where(and(eq(documents.id, doc.id), eq(documents.organizationId, params.organizationId)));

    if (claimedJob.attemptCount > 1) {
      await tx.insert(auditLogs).values({
        organizationId: params.organizationId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        entityType: 'processing_job',
        entityId: String(doc.id),
        action: 'DOCUMENT_PROCESSING_RETRY_STARTED',
        reason: `Safe retry attempt ${claimedJob.attemptCount}/${claimedJob.maxAttempts} using archived source file`,
        beforeJson: { processingStatus: doc.processingStatus },
        afterJson: { attemptCount: claimedJob.attemptCount, processingStatus: 'extracting' },
      });
    }

    return {
      claimed: true,
      job: mapProcessingJobRow(claimedJob),
      document: {
        documentId: doc.id,
        documentType: doc.documentType as DocumentType,
        originalFilename: doc.originalFilename,
        mimeType: doc.mimeType,
        storagePath: doc.storagePath,
        sha256Hash: doc.sha256Hash,
      },
    };
  });
}

export async function claimNextAvailableProcessingJob(params: {
  organizationId: number;
  workerInstanceId: string;
  leaseDurationMs?: number;
  actorUid: string;
  actorEmail: string;
}): Promise<Awaited<ReturnType<typeof claimProcessingJob>> | null> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const now = new Date();
    const leaseDurationMs = Math.max(1_000, params.leaseDurationMs ?? 90_000);
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);

    const candidate = await tx.execute<{ id: number }>(sql`
      SELECT id
      FROM processing_jobs
      WHERE organization_id = ${params.organizationId}
        AND attempt_count < max_attempts
        AND (
          status = 'queued'
          OR (status = 'failed' AND (next_retry_at IS NULL OR next_retry_at <= ${now}))
          OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at < ${now})
        )
      ORDER BY created_at ASC, id ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `);

    const row = candidate.rows[0];
    if (!row) return null;

    const [claimedJob] = await tx
      .update(processingJobs)
      .set({
        status: 'running',
        stage: 'extracting',
        attemptCount: sql`${processingJobs.attemptCount} + 1`,
        lastError: null,
        workerInstanceId: params.workerInstanceId,
        leaseExpiresAt,
        heartbeatAt: now,
        nextRetryAt: null,
        startedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(processingJobs.id, row.id),
          eq(processingJobs.organizationId, params.organizationId),
        ),
      )
      .returning();

    const [doc] = await tx
      .select()
      .from(documents)
      .where(
        and(
          eq(documents.id, claimedJob.documentId),
          eq(documents.organizationId, params.organizationId),
        ),
      )
      .limit(1);

    if (!doc) {
      await tx
        .update(processingJobs)
        .set({
          status: 'dead_letter',
          stage: 'dead_letter',
          leaseExpiresAt: null,
          lastError: 'Associated document record was not found.',
          updatedAt: new Date(),
        })
        .where(eq(processingJobs.id, claimedJob.id));
      return { claimed: false, reason: 'DOCUMENT_NOT_FOUND', job: mapProcessingJobRow(claimedJob) };
    }

    await tx
      .update(documents)
      .set({
        status: 'processing',
        processingStatus: 'extracting',
        processingError: null,
        updatedAt: now,
      })
      .where(and(eq(documents.id, doc.id), eq(documents.organizationId, params.organizationId)));

    if (claimedJob.attemptCount > 1) {
      await tx.insert(auditLogs).values({
        organizationId: params.organizationId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        entityType: 'document',
        entityId: String(doc.id),
        action: 'DOCUMENT_PROCESSING_RECOVERED',
        reason: `Worker ${params.workerInstanceId} recovered attempt ${claimedJob.attemptCount}/${claimedJob.maxAttempts}`,
        beforeJson: null,
        afterJson: {
          jobId: claimedJob.id,
          attemptCount: claimedJob.attemptCount,
          workerInstanceId: params.workerInstanceId,
        },
      });
    }

    return {
      claimed: true,
      job: mapProcessingJobRow(claimedJob),
      document: {
        documentId: doc.id,
        documentType: doc.documentType as DocumentType,
        originalFilename: doc.originalFilename,
        mimeType: doc.mimeType,
        storagePath: doc.storagePath,
        sha256Hash: doc.sha256Hash,
      },
    };
  });
}

export async function heartbeatProcessingJob(params: {
  organizationId: number;
  jobId: number;
  workerInstanceId: string;
  leaseDurationMs?: number;
}): Promise<boolean> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const now = new Date();
    const leaseExpiresAt = new Date(
      now.getTime() + Math.max(1_000, params.leaseDurationMs ?? 90_000),
    );
    const updated = await tx
      .update(processingJobs)
      .set({
        heartbeatAt: now,
        leaseExpiresAt,
        updatedAt: now,
      })
      .where(
        and(
          eq(processingJobs.id, params.jobId),
          eq(processingJobs.organizationId, params.organizationId),
          eq(processingJobs.status, 'running'),
          eq(processingJobs.workerInstanceId, params.workerInstanceId),
        ),
      )
      .returning({ id: processingJobs.id });
    return updated.length > 0;
  });
}

export async function getOrganizationPipelineSnapshot(organizationId: number): Promise<{
  queueDepth: number;
  deadLetterJobsCount: number;
}> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const [row] = await tx
      .select({
        queueDepth: sql<number>`count(*) FILTER (WHERE ${processingJobs.status} IN ('queued', 'running', 'failed'))::int`,
        deadLetterJobsCount: sql<number>`count(*) FILTER (WHERE ${processingJobs.status} = 'dead_letter')::int`,
      })
      .from(processingJobs)
      .where(eq(processingJobs.organizationId, organizationId));
    return {
      queueDepth: Number(row?.queueDepth ?? 0),
      deadLetterJobsCount: Number(row?.deadLetterJobsCount ?? 0),
    };
  });
}

export async function markDocumentProcessingFailed(params: {
  organizationId: number;
  documentId: number;
  errorMessage: string;
  actorUid: string;
  actorEmail: string;
  forceDeadLetter?: boolean;
  nextRetryDelayMs?: number;
}): Promise<{ deadLettered: boolean; attemptCount: number; maxAttempts: number }> {
  const outcome = await withOrgRlsContext(params.organizationId, async (tx) => {
    const [existingJob] = await tx
      .select()
      .from(processingJobs)
      .where(
        and(
          eq(processingJobs.documentId, params.documentId),
          eq(processingJobs.organizationId, params.organizationId),
        ),
      )
      .orderBy(desc(processingJobs.createdAt))
      .limit(1);

    const attemptCount = existingJob?.attemptCount ?? 1;
    const maxAttempts = existingJob?.maxAttempts ?? 3;
    const deadLettered = Boolean(params.forceDeadLetter) || attemptCount >= maxAttempts;
    const nextJobStatus: ProcessingJobStatus = deadLettered ? 'dead_letter' : 'failed';
    const nextDocProcessingStatus: ProcessingStatus = deadLettered ? 'dead_letter' : 'failed';

    await tx
      .update(documents)
      .set({
        status: 'exception',
        processingStatus: nextDocProcessingStatus,
        processingError: params.errorMessage.slice(0, 500),
        updatedAt: new Date(),
      })
      .where(
        and(eq(documents.id, params.documentId), eq(documents.organizationId, params.organizationId)),
      );

    const nextRetryAt = deadLettered
      ? null
      : new Date(Date.now() + Math.max(0, params.nextRetryDelayMs ?? 1_500));

    await tx
      .update(processingJobs)
      .set({
        stage: nextJobStatus,
        status: nextJobStatus,
        lastError: params.errorMessage.slice(0, 500),
        leaseExpiresAt: null,
        heartbeatAt: null,
        nextRetryAt,
        completedAt: deadLettered ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(processingJobs.documentId, params.documentId),
          eq(processingJobs.organizationId, params.organizationId),
        ),
      );

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'document',
      entityId: String(params.documentId),
      action: deadLettered ? 'DOCUMENT_PROCESSING_DEAD_LETTERED' : 'DOCUMENT_PROCESSING_FAILED',
      reason: params.errorMessage.slice(0, 500),
      beforeJson: null,
      afterJson: {
        processingStatus: nextDocProcessingStatus,
        attemptCount,
        maxAttempts,
        deadLettered,
      },
    });

    return { deadLettered, attemptCount, maxAttempts };
  });

  logEvent('alert', outcome.deadLettered ? 'document_processing_dead_lettered' : 'document_processing_failed', {
    organizationId: params.organizationId,
    actorUid: params.actorUid,
    errorCode: outcome.deadLettered ? 'DOCUMENT_PROCESSING_DEAD_LETTERED' : 'DOCUMENT_PROCESSING_FAILED',
    message: params.errorMessage.slice(0, 300),
    metadata: {
      documentId: params.documentId,
      attemptCount: outcome.attemptCount,
      maxAttempts: outcome.maxAttempts,
      deadLettered: outcome.deadLettered,
    },
  });

  return outcome;
}

/**
 * Atomically transitions a failed document processing job back to `running`
 * and increments attemptCount without creating duplicate document or financial records.
 */
export async function beginDocumentProcessingRetry(params: {
  organizationId: number;
  documentId: number;
  actorUid: string;
  actorEmail: string;
}): Promise<{
  documentId: number;
  documentType: DocumentType;
  originalFilename: string;
  mimeType: string;
  storagePath: string;
  sha256Hash: string;
  attemptCount: number;
}> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const [doc] = await tx
      .select()
      .from(documents)
      .where(
        and(eq(documents.id, params.documentId), eq(documents.organizationId, params.organizationId)),
      )
      .limit(1);

    if (!doc) {
      throw new Error('DOCUMENT_NOT_FOUND');
    }

    const [job] = await tx
      .select()
      .from(processingJobs)
      .where(
        and(
          eq(processingJobs.documentId, params.documentId),
          eq(processingJobs.organizationId, params.organizationId),
        ),
      )
      .limit(1);

    if (job && job.status === 'running') {
      throw new Error('JOB_ALREADY_RUNNING');
    }
    if (job && job.status === 'completed' && doc.processingStatus === 'completed') {
      throw new Error('JOB_ALREADY_COMPLETED');
    }
    if (job && job.attemptCount >= job.maxAttempts) {
      throw new Error('JOB_MAX_ATTEMPTS_REACHED');
    }

    const nextAttempt = (job?.attemptCount ?? 0) + 1;
    if (job) {
      await tx
        .update(processingJobs)
        .set({
          stage: 'extracting',
          status: 'running',
          attemptCount: nextAttempt,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(eq(processingJobs.id, job.id));
    } else {
      await tx.insert(processingJobs).values({
        organizationId: params.organizationId,
        documentId: params.documentId,
        idempotencyKey: `retry_${params.organizationId}_${params.documentId}`,
        jobType: 'document_extraction',
        stage: 'extracting',
        status: 'running',
        attemptCount: 1,
        maxAttempts: 3,
      });
    }

    await tx
      .update(documents)
      .set({
        status: 'processing',
        processingStatus: 'extracting',
        processingError: null,
        updatedAt: new Date(),
      })
      .where(eq(documents.id, params.documentId));

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'processing_job',
      entityId: String(params.documentId),
      action: 'DOCUMENT_PROCESSING_RETRY_STARTED',
      reason: `Safe retry attempt ${nextAttempt} using existing archived source file`,
      beforeJson: { processingStatus: doc.processingStatus },
      afterJson: { attemptCount: nextAttempt, processingStatus: 'extracting' },
    });

    return {
      documentId: doc.id,
      documentType: doc.documentType as DocumentType,
      originalFilename: doc.originalFilename,
      mimeType: doc.mimeType,
      storagePath: doc.storagePath,
      sha256Hash: doc.sha256Hash,
      attemptCount: nextAttempt,
    };
  });
}

export async function finalizeDocumentExtraction(params: {
  organizationId: number;
  documentId: number;
  documentType: DocumentType;
  status: DocumentStatus;
  actorUid: string;
  actorEmail: string;
  extraction: ExtractionRecord;
}): Promise<DocumentRecord> {
  const ext = params.extraction;

  await withOrgRlsContext(params.organizationId, async (tx) => {
    // 1. Archive immutable raw AI extraction snapshot once (onConflictDoNothing preserves immutability on retry!)
    await tx
      .insert(extractionResults)
      .values({
        organizationId: params.organizationId,
        documentId: params.documentId,
        modelUsed: ext.modelUsed,
        rawExtractionJson: ext,
        fieldEvidenceJson: ext.fieldEvidence,
        averageConfidence:
          ext.averageConfidence !== null && ext.averageConfidence !== undefined
            ? ext.averageConfidence.toFixed(4)
            : null,
        validationStatus: ext.validationStatus ?? 'needs_review',
        issuesJson: ext.issues,
      })
      .onConflictDoNothing();

    // 2. Upsert working human-editable extraction row safely (idempotent across retries)
    const existingExt = await tx
      .select({ id: extractions.id })
      .from(extractions)
      .where(
        and(
          eq(extractions.organizationId, params.organizationId),
          eq(extractions.documentId, params.documentId),
        ),
      )
      .limit(1);

    let extId: number;
    if (existingExt.length > 0) {
      extId = existingExt[0].id;
      await tx
        .update(extractions)
        .set({
          modelUsed: ext.modelUsed,
          vendorName: ext.vendorName,
          vendorTaxId: ext.vendorTaxId,
          vendorAddress: ext.vendorAddress,
          documentNumber: ext.documentNumber,
          poReference: ext.poReference,
          documentDate: ext.documentDate,
          dueDate: ext.dueDate,
          currency: ext.currency || 'USD',
          subtotal: toNumericOrNull(ext.subtotal),
          taxAmount: toNumericOrNull(ext.taxAmount),
          shippingAmount: toNumericOrNull(ext.shippingAmount),
          discountAmount: toNumericOrNull(ext.discountAmount),
          totalAmount: toNumericOrNull(ext.totalAmount),
          fieldEvidenceJson: ext.fieldEvidence,
          issuesJson: ext.issues,
          mathVerified: ext.mathVerified,
          updatedAt: new Date(),
        })
        .where(eq(extractions.id, extId));
      await tx
        .delete(extractionLineItems)
        .where(
          and(
            eq(extractionLineItems.extractionId, extId),
            eq(extractionLineItems.organizationId, params.organizationId),
          ),
        );
    } else {
      const [createdExt] = await tx
        .insert(extractions)
        .values({
          organizationId: params.organizationId,
          documentId: params.documentId,
          modelUsed: ext.modelUsed,
          vendorName: ext.vendorName,
          vendorTaxId: ext.vendorTaxId,
          vendorAddress: ext.vendorAddress,
          documentNumber: ext.documentNumber,
          poReference: ext.poReference,
          documentDate: ext.documentDate,
          dueDate: ext.dueDate,
          currency: ext.currency || 'USD',
          subtotal: toNumericOrNull(ext.subtotal),
          taxAmount: toNumericOrNull(ext.taxAmount),
          shippingAmount: toNumericOrNull(ext.shippingAmount),
          discountAmount: toNumericOrNull(ext.discountAmount),
          totalAmount: toNumericOrNull(ext.totalAmount),
          fieldEvidenceJson: ext.fieldEvidence,
          issuesJson: ext.issues,
          mathVerified: ext.mathVerified,
        })
        .returning({ id: extractions.id });
      extId = createdExt.id;
    }

    if (ext.lineItems.length > 0) {
      await tx.insert(extractionLineItems).values(
        ext.lineItems.map((line) => ({
          organizationId: params.organizationId,
          extractionId: extId,
          lineNumber: line.lineNumber,
          vendorSku: line.vendorSku,
          normalizedSku: line.normalizedSku,
          description: line.description,
          quantity: toNumericOrZero(line.quantity),
          rawUom: line.rawUom,
          normalizedUom: line.normalizedUom,
          unitPrice: toNumericOrZero(line.unitPrice),
          lineTotal: toNumericOrZero(line.lineTotal),
          taxRate: toNumericOrNull(line.taxRate),
          taxAmount: toNumericOrNull(line.taxAmount),
          evidenceJson: line.evidence,
          mathStatus: line.mathStatus,
          mathDelta: toNumericOrZero(line.mathDelta),
        })),
      );
    }

    await syncStructuredDomainRecordTx(tx, {
      organizationId: params.organizationId,
      documentId: params.documentId,
      documentType: params.documentType,
      status: params.status,
      extraction: ext,
    });

    await tx
      .update(documents)
      .set({
        status: params.status,
        processingStatus: 'completed',
        processingError: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(documents.id, params.documentId), eq(documents.organizationId, params.organizationId)),
      );

    await tx
      .update(processingJobs)
      .set({
        stage: 'completed',
        status: 'completed',
        lastError: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        nextRetryAt: null,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(processingJobs.documentId, params.documentId),
          eq(processingJobs.organizationId, params.organizationId),
        ),
      );

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'document',
      entityId: String(params.documentId),
      action: 'DOCUMENT_INGESTED_AND_EXTRACTED',
      reason: `Extracted ${params.documentType} via ${ext.modelUsed} (${ext.issues.length} review issue(s))`,
      beforeJson: null,
      afterJson: {
        documentNumber: ext.documentNumber,
        vendorName: ext.vendorName,
        poReference: ext.poReference,
        totalAmount: ext.totalAmount,
        status: params.status,
        mathVerified: ext.mathVerified,
      },
    });
  });

  await recomputeOrganizationMatching(params.organizationId, DEFAULT_TOLERANCE, {
    uid: params.actorUid,
    email: params.actorEmail,
  });

  const saved = await getOrganizationDocument(params.organizationId, params.documentId);
  if (!saved) {
    throw new Error('Saved document could not be loaded.');
  }
  return saved;
}

// ============================================================================
// Document Queries (Strictly RLS-Scoped)
// ============================================================================

async function listOrganizationDocumentsTx(
  tx: DbTransaction,
  organizationId: number,
): Promise<DocumentRecord[]> {
  const docRows = await tx
    .select()
    .from(documents)
    .where(eq(documents.organizationId, organizationId))
    .orderBy(desc(documents.createdAt));
  const extRows = await tx
    .select()
    .from(extractions)
    .where(eq(extractions.organizationId, organizationId));
  const rawResultRows = await tx
    .select()
    .from(extractionResults)
    .where(eq(extractionResults.organizationId, organizationId));
  const lineRows = await tx
    .select()
    .from(extractionLineItems)
    .where(eq(extractionLineItems.organizationId, organizationId))
    .orderBy(extractionLineItems.lineNumber);
  const verifRows = await tx
    .select()
    .from(vendorVerifications)
    .where(eq(vendorVerifications.organizationId, organizationId))
    .orderBy(desc(vendorVerifications.createdAt));
  const expItemRows = await tx
    .select({
      documentId: exportItems.documentId,
      batchCode: exportBatches.batchCode,
      batchStatus: exportBatches.status,
    })
    .from(exportItems)
    .innerJoin(exportBatches, eq(exportItems.batchId, exportBatches.id))
    .where(eq(exportItems.organizationId, organizationId));

  const extByDocId = new Map(extRows.map((e) => [e.documentId, e]));
  const rawByDocId = new Map(rawResultRows.map((r) => [r.documentId, r]));
  const linesByExtId = new Map<number, typeof lineRows>();
  for (const line of lineRows) {
    const arr = linesByExtId.get(line.extractionId) ?? [];
    arr.push(line);
    linesByExtId.set(line.extractionId, arr);
  }

  const verifByDocId = new Map<number, (typeof verifRows)[number]>();
  for (const v of verifRows) {
    if (v.documentId && !verifByDocId.has(v.documentId)) {
      verifByDocId.set(v.documentId, v);
    }
  }

  const exportedBatchByDocId = new Map<number, string>();
  for (const item of expItemRows) {
    if (item.batchStatus !== 'failed') {
      exportedBatchByDocId.set(item.documentId, item.batchCode);
    }
  }

  return docRows.map((doc) => {
    const ext = extByDocId.get(doc.id);
    const rawRes = rawByDocId.get(doc.id);
    const extLines = ext ? linesByExtId.get(ext.id) ?? [] : [];
    const verif = verifByDocId.get(doc.id);

    return {
      id: String(doc.id),
      organizationId: String(doc.organizationId),
      documentType: doc.documentType as DocumentType,
      originalFilename: doc.originalFilename,
      mimeType: doc.mimeType,
      fileSizeBytes: doc.fileSizeBytes,
      sha256Hash: doc.sha256Hash,
      status: doc.status as DocumentStatus,
      processingStatus: (doc.processingStatus || 'completed') as ProcessingStatus,
      processingError: doc.processingError ?? null,
      storageProvider: (doc.storageProvider === 'gcs' ? 'gcs' : 'local_dev'),
      storageBucket: doc.storageBucket ?? null,
      storageObjectKey: doc.storagePath,
      retentionUntil: doc.retentionUntil ? doc.retentionUntil.toISOString() : null,
      primaryApprovedByEmail: doc.primaryApprovedByEmail ?? null,
      primaryApprovedAt: doc.primaryApprovedAt ? doc.primaryApprovedAt.toISOString() : null,
      exportedBatchCode: exportedBatchByDocId.get(doc.id) ?? null,
      uploadedByEmail: doc.uploadedByEmail,
      createdAt: doc.createdAt.toISOString(),
      updatedAt: doc.updatedAt.toISOString(),
      sourceUrl: doc.storagePath
        ? `/api/orgs/${doc.organizationId}/documents/${doc.id}/file`
        : null,
      originalSnapshot: rawRes ? (rawRes.rawExtractionJson as ExtractionRecord) : null,
      extraction: ext
        ? {
            modelUsed: ext.modelUsed,
            vendorName: ext.vendorName,
            vendorTaxId: ext.vendorTaxId,
            vendorAddress: ext.vendorAddress,
            documentNumber: ext.documentNumber,
            poReference: ext.poReference,
            documentDate: ext.documentDate,
            dueDate: ext.dueDate,
            currency: ext.currency,
            subtotal: ext.subtotal !== null ? String(ext.subtotal) : null,
            taxAmount: ext.taxAmount !== null ? String(ext.taxAmount) : null,
            shippingAmount: ext.shippingAmount !== null ? String(ext.shippingAmount) : null,
            discountAmount: ext.discountAmount !== null ? String(ext.discountAmount) : null,
            totalAmount: ext.totalAmount !== null ? String(ext.totalAmount) : null,
            fieldEvidence: (ext.fieldEvidenceJson ?? {}) as HeaderEvidenceMap,
            issues: (ext.issuesJson ?? []) as ReviewIssue[],
            mathVerified: ext.mathVerified,
            averageConfidence:
              rawRes && rawRes.averageConfidence !== null ? Number(rawRes.averageConfidence) : null,
            validationStatus:
              (rawRes?.validationStatus as 'valid' | 'needs_review' | 'invalid') ?? 'needs_review',
            lineItems: extLines.map((l) => ({
              id: String(l.id),
              lineNumber: l.lineNumber,
              vendorSku: l.vendorSku,
              normalizedSku: l.normalizedSku,
              description: l.description,
              quantity: String(l.quantity),
              rawUom: l.rawUom,
              normalizedUom: l.normalizedUom,
              unitPrice: String(l.unitPrice),
              lineTotal: String(l.lineTotal),
              taxRate: l.taxRate !== null ? String(l.taxRate) : null,
              taxAmount: l.taxAmount !== null ? String(l.taxAmount) : null,
              evidence: (l.evidenceJson ?? {
                rawExcerpt: '',
                pageNumber: 1,
                confidence: 0.75,
              }) as FieldEvidence,
              mathStatus: l.mathStatus as 'exact' | 'mismatch',
              mathDelta: String(l.mathDelta),
            })),
            reviewedByUid: ext.reviewedByUid,
            reviewedByEmail: ext.reviewedByEmail,
            reviewedAt: ext.reviewedAt ? ext.reviewedAt.toISOString() : null,
            reviewNotes: ext.reviewNotes,
          }
        : {
            modelUsed: 'unknown',
            vendorName: null,
            vendorTaxId: null,
            vendorAddress: null,
            documentNumber: null,
            poReference: null,
            documentDate: null,
            dueDate: null,
            currency: 'USD',
            subtotal: null,
            taxAmount: null,
            shippingAmount: null,
            discountAmount: null,
            totalAmount: null,
            fieldEvidence: {},
            issues: [],
            mathVerified: false,
            lineItems: [],
          },
      vendorVerification: verif
        ? {
            vendorName: verif.vendorName,
            summary: verif.summary,
            sources: (verif.sourcesJson ?? []) as VendorSearchSource[],
            verifiedAt: verif.createdAt.toISOString(),
            verifiedByEmail: doc.uploadedByEmail,
          }
        : null,
    };
  });
}

export async function listOrganizationDocuments(organizationId: number): Promise<DocumentRecord[]> {
  return withOrgRlsContext(organizationId, (tx) => listOrganizationDocumentsTx(tx, organizationId));
}

export async function getOrganizationDocument(
  organizationId: number,
  documentId: number,
): Promise<DocumentRecord | null> {
  const all = await listOrganizationDocuments(organizationId);
  return all.find((d) => d.id === String(documentId)) ?? null;
}

export async function getDocumentStorageInfo(
  organizationId: number,
  documentId: number,
): Promise<{
  storagePath: string;
  storageProvider: string;
  storageBucket: string | null;
  sha256Hash: string;
  retentionUntil: Date | null;
  mimeType: string;
  originalFilename: string;
} | null> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select({
        storagePath: documents.storagePath,
        storageProvider: documents.storageProvider,
        storageBucket: documents.storageBucket,
        sha256Hash: documents.sha256Hash,
        retentionUntil: documents.retentionUntil,
        mimeType: documents.mimeType,
        originalFilename: documents.originalFilename,
      })
      .from(documents)
      .where(and(eq(documents.organizationId, organizationId), eq(documents.id, documentId)))
      .limit(1);
    return rows[0] ?? null;
  });
}

export async function deleteOrganizationDocumentRecord(params: {
  organizationId: number;
  documentId: number;
  actorUid: string;
  actorEmail: string;
  reason: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx
      .delete(documents)
      .where(
        and(eq(documents.id, params.documentId), eq(documents.organizationId, params.organizationId)),
      );
    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'document',
      entityId: String(params.documentId),
      action: 'DOCUMENT_DELETED',
      reason: params.reason,
      beforeJson: { documentId: params.documentId },
      afterJson: null,
    });
  });
}

// ============================================================================
// Audited Human Edits & Dual-Approval Governance
// ============================================================================

export async function updateExtractionAudited(params: {
  organizationId: number;
  documentId: number;
  actorUid: string;
  actorEmail: string;
  reason: string;
  updatedExtraction: ExtractionRecord;
  nextStatus: DocumentStatus;
}): Promise<DocumentRecord> {
  const before = await getOrganizationDocument(params.organizationId, params.documentId);
  if (!before) {
    throw new Error('DOCUMENT_NOT_FOUND');
  }

  await withOrgRlsContext(params.organizationId, async (tx) => {
    const [extRow] = await tx
      .select({ id: extractions.id })
      .from(extractions)
      .where(
        and(
          eq(extractions.organizationId, params.organizationId),
          eq(extractions.documentId, params.documentId),
        ),
      )
      .limit(1);

    if (!extRow) {
      throw new Error('Extraction record not found.');
    }

    const ext = params.updatedExtraction;

    // `extraction_results` is NEVER mutated here — original AI extraction remains immutable!
    await tx
      .update(extractions)
      .set({
        vendorName: ext.vendorName,
        vendorTaxId: ext.vendorTaxId,
        vendorAddress: ext.vendorAddress,
        documentNumber: ext.documentNumber,
        poReference: ext.poReference,
        documentDate: ext.documentDate,
        dueDate: ext.dueDate,
        currency: ext.currency || 'USD',
        subtotal: toNumericOrNull(ext.subtotal),
        taxAmount: toNumericOrNull(ext.taxAmount),
        shippingAmount: toNumericOrNull(ext.shippingAmount),
        discountAmount: toNumericOrNull(ext.discountAmount),
        totalAmount: toNumericOrNull(ext.totalAmount),
        issuesJson: ext.issues,
        mathVerified: ext.mathVerified,
        updatedAt: new Date(),
      })
      .where(and(eq(extractions.id, extRow.id), eq(extractions.organizationId, params.organizationId)));

    await tx
      .delete(extractionLineItems)
      .where(
        and(
          eq(extractionLineItems.extractionId, extRow.id),
          eq(extractionLineItems.organizationId, params.organizationId),
        ),
      );

    if (ext.lineItems.length > 0) {
      await tx.insert(extractionLineItems).values(
        ext.lineItems.map((line) => ({
          organizationId: params.organizationId,
          extractionId: extRow.id,
          lineNumber: line.lineNumber,
          vendorSku: line.vendorSku,
          normalizedSku: line.normalizedSku,
          description: line.description,
          quantity: toNumericOrZero(line.quantity),
          rawUom: line.rawUom,
          normalizedUom: line.normalizedUom,
          unitPrice: toNumericOrZero(line.unitPrice),
          lineTotal: toNumericOrZero(line.lineTotal),
          taxRate: toNumericOrNull(line.taxRate),
          taxAmount: toNumericOrNull(line.taxAmount),
          evidenceJson: line.evidence,
          mathStatus: line.mathStatus,
          mathDelta: toNumericOrZero(line.mathDelta),
        })),
      );
    }

    // Any financial edit clears prior primary approval so re-verification is required
    await tx
      .update(documents)
      .set({
        status: params.nextStatus,
        primaryApprovedByUid: null,
        primaryApprovedByEmail: null,
        primaryApprovedAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(documents.id, params.documentId), eq(documents.organizationId, params.organizationId)),
      );

    await syncStructuredDomainRecordTx(tx, {
      organizationId: params.organizationId,
      documentId: params.documentId,
      documentType: before.documentType,
      status: params.nextStatus,
      extraction: ext,
    });

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'extraction',
      entityId: String(params.documentId),
      action: 'FINANCIAL_FIELDS_EDITED',
      reason: params.reason,
      beforeJson: {
        vendorName: before.extraction.vendorName,
        documentNumber: before.extraction.documentNumber,
        poReference: before.extraction.poReference,
        subtotal: before.extraction.subtotal,
        taxAmount: before.extraction.taxAmount,
        shippingAmount: before.extraction.shippingAmount,
        discountAmount: before.extraction.discountAmount,
        totalAmount: before.extraction.totalAmount,
        lineCount: before.extraction.lineItems.length,
      },
      afterJson: {
        vendorName: ext.vendorName,
        documentNumber: ext.documentNumber,
        poReference: ext.poReference,
        subtotal: ext.subtotal,
        taxAmount: ext.taxAmount,
        shippingAmount: ext.shippingAmount,
        discountAmount: ext.discountAmount,
        totalAmount: ext.totalAmount,
        lineCount: ext.lineItems.length,
        mathVerified: ext.mathVerified,
      },
    });
  });

  await recomputeOrganizationMatching(params.organizationId, DEFAULT_TOLERANCE, {
    uid: params.actorUid,
    email: params.actorEmail,
  });

  const updated = await getOrganizationDocument(params.organizationId, params.documentId);
  if (!updated) {
    throw new Error('Updated document could not be reloaded.');
  }
  return updated;
}

export async function recordHumanReviewDecision(params: {
  organizationId: number;
  documentId: number;
  actorUid: string;
  actorEmail: string;
  actorRole: string;
  decision: 'verified' | 'exception' | 'rejected';
  notes: string;
}): Promise<{ document: DocumentRecord; approvalStage: string; dualApprovalRequired: boolean }> {
  const before = await getOrganizationDocument(params.organizationId, params.documentId);
  if (!before) {
    throw new Error('DOCUMENT_NOT_FOUND');
  }

  let approvalStage = 'final_approved';
  let dualApprovalRequired = false;

  await withOrgRlsContext(params.organizationId, async (tx) => {
    const governance = await getGovernanceTx(tx, params.organizationId);
    const [docRow] = await tx
      .select()
      .from(documents)
      .where(
        and(eq(documents.id, params.documentId), eq(documents.organizationId, params.organizationId)),
      )
      .limit(1);

    let effectiveStatus: DocumentStatus = params.decision;
    let approvalDecision: string = params.decision;

    // Enforce Dual-Approval Control for high-value invoices exceeding org threshold (exact BigInt math)
    if (params.decision === 'verified' && before.documentType === 'invoice') {
      const totalDec = tryParseDecimal(before.extraction.totalAmount) ?? 0n;
      const thresholdDec = parseDecimal(governance.dualApprovalThreshold);

      if (totalDec >= thresholdDec) {
        dualApprovalRequired = true;

        if (!docRow?.primaryApprovedByUid) {
          // Stage 1: Primary approval recorded; document awaits distinct controller/admin co-sign
          effectiveStatus = 'pending_second_approval';
          approvalDecision = 'primary_approved';
          approvalStage = 'primary_approved';

          await tx
            .update(documents)
            .set({
              status: 'pending_second_approval',
              primaryApprovedByUid: params.actorUid,
              primaryApprovedByEmail: params.actorEmail,
              primaryApprovedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(documents.id, params.documentId));
        } else {
          // Stage 2: Second approver must be a DIFFERENT user with controller/admin role
          if (docRow.primaryApprovedByUid === params.actorUid) {
            throw new Error('DUAL_APPROVAL_DISTINCT_USER_REQUIRED');
          }
          if (!hasOrgPermission(params.actorRole, 'approve_high_value')) {
            throw new Error('INSUFFICIENT_ROLE:approve_high_value');
          }
          effectiveStatus = 'verified';
          approvalDecision = 'verified';
          approvalStage = 'final_approved';

          await tx
            .update(documents)
            .set({
              status: 'verified',
              updatedAt: new Date(),
            })
            .where(eq(documents.id, params.documentId));
        }
      } else {
        await tx
          .update(documents)
          .set({
            status: 'verified',
            updatedAt: new Date(),
          })
          .where(eq(documents.id, params.documentId));
      }
    } else {
      approvalStage = params.decision === 'verified' ? 'final_approved' : params.decision;
      await tx
        .update(documents)
        .set({
          status: effectiveStatus,
          ...(params.decision !== 'verified'
            ? {
                primaryApprovedByUid: null,
                primaryApprovedByEmail: null,
                primaryApprovedAt: null,
              }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(documents.id, params.documentId));
    }

    await tx
      .update(extractions)
      .set({
        reviewedByUid: params.actorUid,
        reviewedByEmail: params.actorEmail,
        reviewedAt: new Date(),
        reviewNotes: params.notes,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(extractions.documentId, params.documentId),
          eq(extractions.organizationId, params.organizationId),
        ),
      );

    let linkedInvoiceId: number | null = null;
    if (before.documentType === 'invoice') {
      const invRows = await tx
        .update(invoices)
        .set({ status: effectiveStatus, updatedAt: new Date() })
        .where(
          and(
            eq(invoices.documentId, params.documentId),
            eq(invoices.organizationId, params.organizationId),
          ),
        )
        .returning({ id: invoices.id });
      linkedInvoiceId = invRows[0]?.id ?? null;
    } else if (before.documentType === 'purchase_order') {
      await tx
        .update(purchaseOrders)
        .set({ status: effectiveStatus, updatedAt: new Date() })
        .where(
          and(
            eq(purchaseOrders.documentId, params.documentId),
            eq(purchaseOrders.organizationId, params.organizationId),
          ),
        );
    } else {
      await tx
        .update(goodsReceipts)
        .set({ status: effectiveStatus, updatedAt: new Date() })
        .where(
          and(
            eq(goodsReceipts.documentId, params.documentId),
            eq(goodsReceipts.organizationId, params.organizationId),
          ),
        );
    }

    await tx.insert(approvals).values({
      organizationId: params.organizationId,
      documentId: params.documentId,
      invoiceId: linkedInvoiceId,
      exceptionId: null,
      decision: approvalDecision,
      approvalStage,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      notes: params.notes,
    });

    const actionMap: Record<string, string> = {
      primary_approved: 'DUAL_APPROVAL_PRIMARY_RECORDED',
      verified: dualApprovalRequired ? 'DUAL_APPROVAL_FINAL_VERIFIED' : 'HUMAN_REVIEW_VERIFIED',
      exception: 'HUMAN_FLAGGED_EXCEPTION',
      rejected: 'HUMAN_REVIEW_REJECTED',
    };

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'approval',
      entityId: String(params.documentId),
      action: actionMap[approvalDecision] ?? 'HUMAN_REVIEW_UPDATED',
      reason: params.notes,
      beforeJson: { status: before.status },
      afterJson: {
        status: effectiveStatus,
        approvalStage,
        dualApprovalRequired,
        totalAmount: before.extraction.totalAmount,
      },
    });
  });

  const updated = await getOrganizationDocument(params.organizationId, params.documentId);
  if (!updated) {
    throw new Error('Failed to reload reviewed document.');
  }
  return { document: updated, approvalStage, dualApprovalRequired };
}

// ============================================================================
// Unit Conversions CRUD
// ============================================================================

export async function listOrganizationUnitConversions(
  organizationId: number,
): Promise<UnitConversionRule[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.organizationId, organizationId))
      .orderBy(desc(unitConversions.createdAt));

    return rows.map((r) => ({
      id: String(r.id),
      organizationId: String(r.organizationId),
      sku: r.sku,
      fromUom: r.fromUom,
      toUom: r.toUom,
      multiplier: String(r.multiplier),
    }));
  });
}

export async function createUnitConversionRule(params: {
  organizationId: number;
  sku?: string | null;
  fromUom: string;
  toUom: string;
  multiplier: string;
  actorUid: string;
  actorEmail: string;
}): Promise<UnitConversionRule> {
  const normFrom = normalizeUom(params.fromUom).normalized;
  const normTo = normalizeUom(params.toUom).normalized;
  const multDec = tryParseDecimal(params.multiplier);
  if (!multDec || multDec <= 0n) {
    throw new Error('Conversion multiplier must be a positive decimal number.');
  }
  if (normFrom === normTo) {
    throw new Error('Source and target units of measure must differ.');
  }

  return withOrgRlsContext(params.organizationId, async (tx) => {
    const normSku = normalizeSku(params.sku);
    const [created] = await tx
      .insert(unitConversions)
      .values({
        organizationId: params.organizationId,
        sku: normSku,
        fromUom: normFrom,
        toUom: normTo,
        multiplier: formatDecimal(multDec, 4),
      })
      .returning();

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'unit_conversion',
      entityId: String(created.id),
      action: 'UOM_CONVERSION_CREATED',
      reason: `1 ${normFrom} = ${formatDecimal(multDec, 4)} ${normTo}${normSku ? ` (SKU ${normSku})` : ' (Org-wide)'}`,
      beforeJson: null,
      afterJson: { sku: normSku, fromUom: normFrom, toUom: normTo, multiplier: formatDecimal(multDec, 4) },
    });

    return {
      id: String(created.id),
      organizationId: String(created.organizationId),
      sku: created.sku,
      fromUom: created.fromUom,
      toUom: created.toUom,
      multiplier: String(created.multiplier),
    };
  });
}

export async function deleteUnitConversionRule(params: {
  organizationId: number;
  ruleId: number;
  actorUid: string;
  actorEmail: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    const deleted = await tx
      .delete(unitConversions)
      .where(
        and(
          eq(unitConversions.id, params.ruleId),
          eq(unitConversions.organizationId, params.organizationId),
        ),
      )
      .returning();

    if (deleted.length > 0) {
      await tx.insert(auditLogs).values({
        organizationId: params.organizationId,
        actorUid: params.actorUid,
        actorEmail: params.actorEmail,
        entityType: 'unit_conversion',
        entityId: String(params.ruleId),
        action: 'UOM_CONVERSION_DELETED',
        reason: `Removed UOM conversion 1 ${deleted[0].fromUom} = ${deleted[0].multiplier} ${deleted[0].toUom}`,
        beforeJson: {
          fromUom: deleted[0].fromUom,
          toUom: deleted[0].toUom,
          multiplier: String(deleted[0].multiplier),
        },
        afterJson: null,
      });
    }
  });
}

// ============================================================================
// Three-Way Matching & Exception Persistence (RLS-Scoped)
// ============================================================================

export async function recomputeOrganizationMatching(
  organizationId: number,
  tolerances: ThreeWayToleranceConfig = DEFAULT_TOLERANCE,
  actor?: { uid: string; email: string },
): Promise<ThreeWayMatchResult[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const docs = await listOrganizationDocumentsTx(tx, organizationId);
    const ruleRows = await tx
      .select()
      .from(unitConversions)
      .where(eq(unitConversions.organizationId, organizationId));
    const invRows = await tx
      .select({ id: invoices.id, documentId: invoices.documentId })
      .from(invoices)
      .where(eq(invoices.organizationId, organizationId));
    const poRows = await tx
      .select({ id: purchaseOrders.id, documentId: purchaseOrders.documentId })
      .from(purchaseOrders)
      .where(eq(purchaseOrders.organizationId, organizationId));

    const rules: UnitConversionRule[] = ruleRows.map((r) => ({
      id: String(r.id),
      organizationId: String(r.organizationId),
      sku: r.sku,
      fromUom: r.fromUom,
      toUom: r.toUom,
      multiplier: String(r.multiplier),
    }));

    const invIdByDocId = new Map(invRows.map((r) => [String(r.documentId), r.id]));
    const poIdByDocId = new Map(poRows.map((r) => [String(r.documentId), r.id]));

    const computed = runOrganizationThreeWayMatches(docs, {
      tolerances,
      unitConversions: rules,
    });

    for (const res of computed) {
      const docIdNum = Number(res.invoiceDocId);
      if (!Number.isInteger(docIdNum) || docIdNum <= 0) continue;

      const invoiceId = invIdByDocId.get(res.invoiceDocId) ?? null;
      const poDocumentId = res.poDocId ? Number(res.poDocId) : null;
      const purchaseOrderId = res.poDocId ? poIdByDocId.get(res.poDocId) ?? null : null;

      const existingMatch = await tx
        .select({ id: matchResults.id })
        .from(matchResults)
        .where(
          and(
            eq(matchResults.organizationId, organizationId),
            eq(matchResults.documentId, docIdNum),
          ),
        )
        .limit(1);

      let matchResultId: number;
      if (existingMatch.length > 0) {
        matchResultId = existingMatch[0].id;
        await tx
          .update(matchResults)
          .set({
            invoiceId,
            purchaseOrderId,
            poDocumentId,
            goodsReceiptDocIdsJson: res.packingSlipDocIds,
            outcome: res.outcome,
            overallStatus: res.overallStatus,
            explanation: res.explanation,
            evidenceJson: res.evidence,
            totalInvoiced: toNumericOrZero(res.totalInvoiced),
            totalPoExpected: toNumericOrZero(res.totalPoExpected),
            totalVariance: toNumericOrZero(res.totalVariance),
            taxVariance: toNumericOrZero(res.taxVariance),
            freightVariance: toNumericOrZero(res.freightVariance),
            discountVariance: toNumericOrZero(res.discountVariance),
            lineResultsJson: res.lines,
            toleranceConfigJson: tolerances,
            updatedAt: new Date(),
          })
          .where(eq(matchResults.id, matchResultId));
      } else {
        const [inserted] = await tx
          .insert(matchResults)
          .values({
            organizationId,
            documentId: docIdNum,
            invoiceId,
            purchaseOrderId,
            poDocumentId,
            goodsReceiptDocIdsJson: res.packingSlipDocIds,
            outcome: res.outcome,
            overallStatus: res.overallStatus,
            explanation: res.explanation,
            evidenceJson: res.evidence,
            totalInvoiced: toNumericOrZero(res.totalInvoiced),
            totalPoExpected: toNumericOrZero(res.totalPoExpected),
            totalVariance: toNumericOrZero(res.totalVariance),
            taxVariance: toNumericOrZero(res.taxVariance),
            freightVariance: toNumericOrZero(res.freightVariance),
            discountVariance: toNumericOrZero(res.discountVariance),
            lineResultsJson: res.lines,
            toleranceConfigJson: tolerances,
          })
          .returning({ id: matchResults.id });
        matchResultId = inserted.id;
      }

      if (invoiceId && purchaseOrderId) {
        await tx
          .update(invoices)
          .set({ purchaseOrderId, updatedAt: new Date() })
          .where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, organizationId)));
      }

      const existingEx = await tx
        .select()
        .from(exceptions)
        .where(
          and(eq(exceptions.organizationId, organizationId), eq(exceptions.documentId, docIdNum)),
        );

      const resolvedByCategory = new Set(
        existingEx
          .filter(
            (e) =>
              e.reviewStatus === 'resolved' ||
              e.reviewStatus === 'overridden' ||
              e.reviewStatus === 'rejected',
          )
          .map((e) => `${e.category}::${e.expectedValue}::${e.actualValue}`),
      );

      for (const oldEx of existingEx) {
        if (oldEx.reviewStatus === 'open' || oldEx.reviewStatus === 'in_review') {
          await tx
            .delete(exceptions)
            .where(and(eq(exceptions.id, oldEx.id), eq(exceptions.organizationId, organizationId)));
        }
      }

      for (const genEx of res.structuredExceptions) {
        const sig = `${genEx.category}::${genEx.expectedValue}::${genEx.actualValue}`;
        if (resolvedByCategory.has(sig)) continue;

        await tx.insert(exceptions).values({
          organizationId,
          documentId: docIdNum,
          invoiceId,
          matchResultId,
          documentNumber: genEx.documentNumber,
          supplierName: genEx.supplierName,
          poReference: genEx.poReference,
          category: genEx.category,
          severity: genEx.severity,
          amountAffected: toNumericOrZero(genEx.amountAffected),
          expectedValue: genEx.expectedValue,
          actualValue: genEx.actualValue,
          explanation: genEx.explanation,
          evidenceJson: genEx.evidence,
          reviewStatus: 'open',
        });
      }
    }

    if (actor) {
      await tx.insert(auditLogs).values({
        organizationId,
        actorUid: actor.uid,
        actorEmail: actor.email,
        entityType: 'match_run',
        entityId: String(organizationId),
        action: 'THREE_WAY_MATCH_EXECUTED',
        reason: `Evaluated ${computed.length} invoice(s) deterministically`,
        beforeJson: null,
        afterJson: {
          invoicesEvaluated: computed.length,
          tolerances,
        },
      });
    }

    return computed;
  });
}

export async function listOrganizationMatchResults(
  organizationId: number,
): Promise<ThreeWayMatchResult[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(matchResults)
      .where(eq(matchResults.organizationId, organizationId))
      .orderBy(desc(matchResults.updatedAt));
    const docs = await listOrganizationDocumentsTx(tx, organizationId);

    const docById = new Map(docs.map((d) => [d.id, d]));

    return rows.map((r) => {
      const invDoc = docById.get(String(r.documentId));
      const grIds = Array.isArray(r.goodsReceiptDocIdsJson)
        ? (r.goodsReceiptDocIdsJson as string[])
        : [];
      const lines = Array.isArray(r.lineResultsJson)
        ? (r.lineResultsJson as ThreeWayMatchLine[])
        : [];
      return {
        id: String(r.id),
        poReference: invDoc?.extraction.poReference ?? 'UNLINKED',
        vendorName: invDoc?.extraction.vendorName ?? 'Unknown Supplier',
        invoiceDocId: String(r.documentId),
        invoiceNumber: invDoc?.extraction.documentNumber ?? invDoc?.originalFilename ?? `DOC-${r.documentId}`,
        poDocId: r.poDocumentId ? String(r.poDocumentId) : null,
        packingSlipDocId: grIds[0] ?? null,
        packingSlipDocIds: grIds,
        outcome: r.outcome as MatchOutcome,
        overallStatus: r.overallStatus as ThreeWayMatchResult['overallStatus'],
        explanation: r.explanation,
        evidence: (r.evidenceJson ?? {}) as Record<string, unknown>,
        totalInvoiced: String(r.totalInvoiced),
        totalPoExpected: String(r.totalPoExpected),
        totalVariance: String(r.totalVariance),
        taxVariance: String(r.taxVariance),
        freightVariance: String(r.freightVariance),
        discountVariance: String(r.discountVariance),
        lines,
        exceptions: [r.explanation],
        structuredExceptions: [],
        updatedAt: r.updatedAt.toISOString(),
      };
    });
  });
}

export async function listOrganizationExceptions(
  organizationId: number,
  filters?: { category?: string; reviewStatus?: string },
): Promise<ApExceptionRecord[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(exceptions)
      .where(eq(exceptions.organizationId, organizationId))
      .orderBy(desc(exceptions.createdAt));

    return rows
      .filter((r) => {
        if (filters?.category && filters.category !== 'all' && r.category !== filters.category) {
          return false;
        }
        if (
          filters?.reviewStatus &&
          filters.reviewStatus !== 'all' &&
          r.reviewStatus !== filters.reviewStatus
        ) {
          return false;
        }
        return true;
      })
      .map((r) => ({
        id: String(r.id),
        organizationId: String(r.organizationId),
        documentId: String(r.documentId),
        matchResultId: r.matchResultId ? String(r.matchResultId) : null,
        documentNumber: r.documentNumber,
        supplierName: r.supplierName,
        poReference: r.poReference,
        category: r.category as MatchOutcome,
        severity: r.severity as 'critical' | 'warning',
        amountAffected: String(r.amountAffected),
        expectedValue: r.expectedValue,
        actualValue: r.actualValue,
        explanation: r.explanation,
        evidence: (r.evidenceJson ?? {}) as Record<string, unknown>,
        reviewStatus: r.reviewStatus as ExceptionReviewStatus,
        resolutionNotes: r.resolutionNotes,
        resolvedByEmail: r.resolvedByEmail,
        resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
        updatedAt: r.updatedAt.toISOString(),
      }));
  });
}

export async function resolveOrganizationException(params: {
  organizationId: number;
  exceptionId: number;
  reviewStatus: ExceptionReviewStatus;
  resolutionNotes: string;
  actorUid: string;
  actorEmail: string;
}): Promise<ApExceptionRecord> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const existingRows = await tx
      .select()
      .from(exceptions)
      .where(
        and(
          eq(exceptions.id, params.exceptionId),
          eq(exceptions.organizationId, params.organizationId),
        ),
      )
      .limit(1);

    if (existingRows.length === 0) {
      throw new Error('EXCEPTION_NOT_FOUND');
    }

    const before = existingRows[0];
    const now = new Date();
    const isTerminal =
      params.reviewStatus === 'resolved' ||
      params.reviewStatus === 'overridden' ||
      params.reviewStatus === 'rejected';

    const [updated] = await tx
      .update(exceptions)
      .set({
        reviewStatus: params.reviewStatus,
        resolutionNotes: params.resolutionNotes,
        resolvedByUid: isTerminal ? params.actorUid : null,
        resolvedByEmail: isTerminal ? params.actorEmail : null,
        resolvedAt: isTerminal ? now : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(exceptions.id, params.exceptionId),
          eq(exceptions.organizationId, params.organizationId),
        ),
      )
      .returning();

    await tx.insert(approvals).values({
      organizationId: params.organizationId,
      documentId: before.documentId,
      invoiceId: before.invoiceId,
      exceptionId: before.id,
      decision: `exception_${params.reviewStatus}`,
      approvalStage: 'exception_action',
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      notes: params.resolutionNotes,
    });

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'exception',
      entityId: String(before.id),
      action: `EXCEPTION_${params.reviewStatus.toUpperCase()}`,
      reason: params.resolutionNotes,
      beforeJson: {
        reviewStatus: before.reviewStatus,
        category: before.category,
        amountAffected: String(before.amountAffected),
      },
      afterJson: {
        reviewStatus: params.reviewStatus,
        documentNumber: before.documentNumber,
      },
    });

    return {
      id: String(updated.id),
      organizationId: String(updated.organizationId),
      documentId: String(updated.documentId),
      matchResultId: updated.matchResultId ? String(updated.matchResultId) : null,
      documentNumber: updated.documentNumber,
      supplierName: updated.supplierName,
      poReference: updated.poReference,
      category: updated.category as MatchOutcome,
      severity: updated.severity as 'critical' | 'warning',
      amountAffected: String(updated.amountAffected),
      expectedValue: updated.expectedValue,
      actualValue: updated.actualValue,
      explanation: updated.explanation,
      evidence: (updated.evidenceJson ?? {}) as Record<string, unknown>,
      reviewStatus: updated.reviewStatus as ExceptionReviewStatus,
      resolutionNotes: updated.resolutionNotes,
      resolvedByEmail: updated.resolvedByEmail,
      resolvedAt: updated.resolvedAt ? updated.resolvedAt.toISOString() : null,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
  });
}

// ============================================================================
// Dashboard Metrics, Audit Logs & Vendor Verifications
// ============================================================================

export async function getOrganizationDashboardMetrics(
  organizationId: number,
): Promise<DashboardMetrics> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const docs = await listOrganizationDocumentsTx(tx, organizationId);
    const exRows = await tx
      .select({ reviewStatus: exceptions.reviewStatus })
      .from(exceptions)
      .where(eq(exceptions.organizationId, organizationId));

    const totalDocuments = docs.length;
    const pendingReview = docs.filter(
      (d) =>
        d.status === 'needs_review' ||
        d.status === 'processing' ||
        d.status === 'ingested' ||
        d.status === 'pending_second_approval',
    ).length;
    const exceptionDocuments = docs.filter((d) => d.status === 'exception').length;
    const openExceptions = exRows.filter(
      (e) => e.reviewStatus === 'open' || e.reviewStatus === 'in_review',
    ).length;
    const verifiedDocs = docs.filter((d) => d.status === 'verified');
    const verifiedInvoices = verifiedDocs.filter((d) => d.documentType === 'invoice');
    const verifiedTotalDec = sumDecimals(
      verifiedInvoices.map((d) => tryParseDecimal(d.extraction.totalAmount) ?? 0n),
    );

    return {
      totalDocuments,
      pendingReview,
      exceptionDocuments,
      openExceptions,
      verifiedInvoicePayables: formatDecimal(verifiedTotalDec, 2),
      verifiedCount: verifiedDocs.length,
    };
  });
}

export async function saveVendorVerificationRecord(params: {
  organizationId: number;
  documentId: number;
  vendorName: string;
  summary: string;
  sources: VendorSearchSource[];
  actorUid: string;
  actorEmail: string;
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx.insert(vendorVerifications).values({
      organizationId: params.organizationId,
      documentId: params.documentId,
      vendorName: params.vendorName,
      summary: params.summary,
      sourcesJson: params.sources,
      verifiedByUid: params.actorUid,
    });

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'vendor',
      entityId: String(params.documentId),
      action: 'VENDOR_WEB_VERIFIED',
      reason: `Verified supplier "${params.vendorName}" via web search`,
      beforeJson: null,
      afterJson: { vendorName: params.vendorName, sourceCount: params.sources.length },
    });
  });
}

export async function listOrganizationAuditLogs(organizationId: number): Promise<AuditLogRecord[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId))
      .orderBy(desc(auditLogs.createdAt))
      .limit(200);

    return rows.map((r) => ({
      id: String(r.id),
      organizationId: String(r.organizationId),
      actorEmail: r.actorEmail,
      entityType: r.entityType as AuditLogRecord['entityType'],
      entityId: r.entityId,
      action: r.action,
      reason: r.reason,
      beforeJson: (r.beforeJson as Record<string, unknown> | null) ?? null,
      afterJson: (r.afterJson as Record<string, unknown> | null) ?? null,
      createdAt: r.createdAt.toISOString(),
    }));
  });
}

export async function logExportAuditEntry(params: {
  organizationId: number;
  actorUid: string;
  actorEmail: string;
  format: 'csv' | 'json';
  documentIds: string[];
}): Promise<void> {
  await withOrgRlsContext(params.organizationId, async (tx) => {
    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'export',
      entityId: `batch-${Date.now()}`,
      action: 'ACCOUNTING_EXPORT_GENERATED',
      reason: `Exported ${params.documentIds.length} verified document(s) as ${params.format.toUpperCase()}`,
      beforeJson: null,
      afterJson: { format: params.format, documentIds: params.documentIds },
    });
  });
}

// ============================================================================
// Milestone 6 — Idempotent Accounting Export Batches & Reconciliation
// ============================================================================

async function hydrateExportBatchTx(
  tx: DbTransaction,
  batch: typeof exportBatches.$inferSelect,
): Promise<ExportBatchRecord & { payloadText: string }> {
  const items = await tx
    .select()
    .from(exportItems)
    .where(and(eq(exportItems.batchId, batch.id), eq(exportItems.organizationId, batch.organizationId)));

  return {
    id: String(batch.id),
    organizationId: String(batch.organizationId),
    batchCode: batch.batchCode,
    idempotencyKey: batch.idempotencyKey,
    format: batch.format as 'csv' | 'json',
    status: batch.status as 'completed' | 'reconciled' | 'failed',
    documentCount: batch.documentCount,
    totalAmount: String(batch.totalAmount),
    payloadSha256: batch.payloadSha256,
    payloadText: batch.payloadText,
    exportedByEmail: batch.exportedByEmail,
    externalSystemRef: batch.externalSystemRef,
    reconciledAt: batch.reconciledAt ? batch.reconciledAt.toISOString() : null,
    errorMessage: batch.errorMessage,
    createdAt: batch.createdAt.toISOString(),
    items: items.map((i) => ({
      id: String(i.id),
      documentId: String(i.documentId),
      documentNumber: i.documentNumber,
      vendorName: i.vendorName,
      amount: String(i.amount),
      currency: i.currency,
      externalTransactionId: i.externalTransactionId,
      status: i.status as 'exported' | 'reconciled' | 'failed',
    })),
  };
}

export async function createIdempotentExportBatch(params: {
  organizationId: number;
  format: 'csv' | 'json';
  idempotencyKey: string;
  documentIds?: number[];
  actorUid: string;
  actorEmail: string;
}): Promise<{ batch: ExportBatchRecord & { payloadText: string }; replayed: boolean }> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const cleanKey = params.idempotencyKey.trim();
    if (!cleanKey || cleanKey.length < 4 || cleanKey.length > 128) {
      throw new Error('INVALID_IDEMPOTENCY_KEY');
    }

    // 1. Idempotent replay check: return existing batch if same org + idempotencyKey
    const existingBatch = await tx
      .select()
      .from(exportBatches)
      .where(
        and(
          eq(exportBatches.organizationId, params.organizationId),
          eq(exportBatches.idempotencyKey, cleanKey),
        ),
      )
      .limit(1);

    if (existingBatch.length > 0) {
      const hydrated = await hydrateExportBatchTx(tx, existingBatch[0]);
      return { batch: hydrated, replayed: true };
    }

    // 2. Load strictly verified documents belonging to this organization
    const allDocs = await listOrganizationDocumentsTx(tx, params.organizationId);
    let targetDocs = allDocs.filter((d) => d.status === 'verified');
    if (params.documentIds && params.documentIds.length > 0) {
      const requestedSet = new Set(params.documentIds.map(String));
      const matchedRequested = allDocs.filter((d) => requestedSet.has(d.id));
      const unverifiedRequested = matchedRequested.filter((d) => d.status !== 'verified');
      if (unverifiedRequested.length > 0) {
        throw new Error('UNVERIFIED_DOCUMENTS_IN_EXPORT');
      }
      targetDocs = matchedRequested;
    }

    if (targetDocs.length === 0) {
      throw new Error('NO_VERIFIED_DOCUMENTS_FOR_EXPORT');
    }

    // 3. Duplicate export prevention: reject documents already exported in a non-failed batch
    const targetDocNums = targetDocs.map((d) => Number(d.id));
    const alreadyExported = await tx
      .select({
        documentId: exportItems.documentId,
        batchCode: exportBatches.batchCode,
        batchStatus: exportBatches.status,
      })
      .from(exportItems)
      .innerJoin(exportBatches, eq(exportItems.batchId, exportBatches.id))
      .where(
        and(
          eq(exportItems.organizationId, params.organizationId),
          inArray(exportItems.documentId, targetDocNums),
        ),
      );

    const activeDupes = alreadyExported.filter((row) => row.batchStatus !== 'failed');
    if (activeDupes.length > 0) {
      const err = new Error(
        `DUPLICATE_EXPORT_PREVENTED: Document(s) ${activeDupes.map((d) => `#${d.documentId} (${d.batchCode})`).join(', ')} already exported.`,
      );
      err.name = 'DuplicateExportError';
      throw err;
    }

    // 4. Generate payload deterministically (formula-injection safe CSV or structured JSON)
    const payloadText =
      params.format === 'json'
        ? buildVerifiedAccountingJson(targetDocs)
        : buildVerifiedAccountingCsv(targetDocs);
    const payloadSha256 = computeSha256(Buffer.from(payloadText, 'utf8'));

    const batchCode = `EXP-${params.organizationId}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const totalAmountDec = sumDecimals(
      targetDocs
        .filter((d) => d.documentType !== 'packing_slip')
        .map((d) => tryParseDecimal(d.extraction.totalAmount) ?? 0n),
    );

    const [createdBatch] = await tx
      .insert(exportBatches)
      .values({
        organizationId: params.organizationId,
        batchCode,
        idempotencyKey: cleanKey,
        format: params.format,
        status: 'completed',
        documentCount: targetDocs.length,
        totalAmount: formatDecimal(totalAmountDec, 4),
        payloadSha256,
        payloadText,
        exportedByUid: params.actorUid,
        exportedByEmail: params.actorEmail,
      })
      .returning();

    await tx.insert(exportItems).values(
      targetDocs.map((doc) => ({
        organizationId: params.organizationId,
        batchId: createdBatch.id,
        documentId: Number(doc.id),
        documentNumber: doc.extraction.documentNumber ?? doc.originalFilename,
        vendorName: doc.extraction.vendorName ?? 'Unknown Supplier',
        amount: toNumericOrZero(doc.documentType === 'packing_slip' ? '0' : doc.extraction.totalAmount),
        currency: doc.extraction.currency || 'USD',
        externalTransactionId: `EXT-${batchCode}-DOC${doc.id}`,
        status: 'exported',
      })),
    );

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'export_batch',
      entityId: batchCode,
      action: 'EXPORT_BATCH_CREATED',
      reason: `Created idempotent ${params.format.toUpperCase()} export batch ${batchCode} with ${targetDocs.length} verified document(s)`,
      beforeJson: null,
      afterJson: {
        batchId: createdBatch.id,
        batchCode,
        idempotencyKey: cleanKey,
        documentIds: targetDocs.map((d) => d.id),
        totalAmount: formatDecimal(totalAmountDec, 2),
        payloadSha256,
      },
    });

    const hydrated = await hydrateExportBatchTx(tx, createdBatch);
    return { batch: hydrated, replayed: false };
  });
}

export async function listOrganizationExportBatches(
  organizationId: number,
): Promise<ExportBatchRecord[]> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const batches = await tx
      .select()
      .from(exportBatches)
      .where(eq(exportBatches.organizationId, organizationId))
      .orderBy(desc(exportBatches.createdAt))
      .limit(50);

    const out: ExportBatchRecord[] = [];
    for (const b of batches) {
      const { payloadText: _omit, ...rest } = await hydrateExportBatchTx(tx, b);
      out.push(rest);
    }
    return out;
  });
}

export async function getOrganizationExportBatch(
  organizationId: number,
  batchId: number,
): Promise<(ExportBatchRecord & { payloadText: string }) | null> {
  return withOrgRlsContext(organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(exportBatches)
      .where(
        and(eq(exportBatches.id, batchId), eq(exportBatches.organizationId, organizationId)),
      )
      .limit(1);
    if (rows.length === 0) return null;
    return hydrateExportBatchTx(tx, rows[0]);
  });
}

export async function reconcileExportBatch(params: {
  organizationId: number;
  batchId: number;
  status: 'reconciled' | 'failed';
  externalSystemRef?: string | null;
  errorMessage?: string | null;
  actorUid: string;
  actorEmail: string;
}): Promise<ExportBatchRecord> {
  return withOrgRlsContext(params.organizationId, async (tx) => {
    const rows = await tx
      .select()
      .from(exportBatches)
      .where(
        and(
          eq(exportBatches.id, params.batchId),
          eq(exportBatches.organizationId, params.organizationId),
        ),
      )
      .limit(1);

    if (rows.length === 0) {
      throw new Error('EXPORT_BATCH_NOT_FOUND');
    }

    const before = rows[0];
    const now = new Date();

    const [updated] = await tx
      .update(exportBatches)
      .set({
        status: params.status,
        externalSystemRef: params.externalSystemRef ?? before.externalSystemRef,
        reconciledByUid: params.actorUid,
        reconciledAt: params.status === 'reconciled' ? now : null,
        errorMessage: params.status === 'failed' ? params.errorMessage ?? 'External sync failed' : null,
        updatedAt: now,
      })
      .where(eq(exportBatches.id, before.id))
      .returning();

    await tx
      .update(exportItems)
      .set({ status: params.status === 'reconciled' ? 'reconciled' : 'failed' })
      .where(
        and(
          eq(exportItems.batchId, before.id),
          eq(exportItems.organizationId, params.organizationId),
        ),
      );

    await tx.insert(auditLogs).values({
      organizationId: params.organizationId,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      entityType: 'export_batch',
      entityId: before.batchCode,
      action:
        params.status === 'reconciled' ? 'EXPORT_BATCH_RECONCILED' : 'EXPORT_BATCH_MARKED_FAILED',
      reason:
        params.status === 'reconciled'
          ? `Reconciled against external ref ${params.externalSystemRef ?? 'N/A'}`
          : params.errorMessage ?? 'Export marked failed for safe retry',
      beforeJson: { status: before.status },
      afterJson: {
        status: params.status,
        externalSystemRef: params.externalSystemRef ?? null,
      },
    });

    const { payloadText: _omit, ...rest } = await hydrateExportBatchTx(tx, updated);
    return rest;
  });
}
