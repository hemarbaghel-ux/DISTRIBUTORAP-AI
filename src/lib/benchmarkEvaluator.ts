import { tryParseDecimal } from './decimal.ts';
import { normalizeSku, normalizeUom } from './extractionValidator.ts';
import { normalizeTaxId, normalizeVendorName } from './threeWayMatch.ts';
import {
  buildConfidenceCalibrationReport,
  classifyFieldCategory,
  ConfidenceCalibrationReport,
  ConfidenceObservation,
} from './confidenceCalibration.ts';
import { estimateAiUsageCostUsd } from './aiCostModel.ts';
import {
  DocumentStatus,
  DocumentType,
  ExtractionRecord,
  LineItemRecord,
  MatchOutcome,
  ThreeWayMatchResult,
  UnitConversionRule,
} from '../types/ap.ts';
import { ArtifactFormat, SupplierLayoutStyle } from './syntheticDocRenderer.ts';

export type BenchmarkScenarioCategory =
  | 'clean_digital_pdf'
  | 'multipage_pdf'
  | 'scanned_image'
  | 'multi_sku'
  | 'uom_conversion'
  | 'freight_and_tax_diff'
  | 'discounts'
  | 'partial_delivery'
  | 'missing_po_ref'
  | 'duplicate_invoice'
  | 'price_discrepancy'
  | 'quantity_discrepancy'
  | 'vendor_mismatch'
  | 'adversarial_safety';

export interface GroundTruthLineItem {
  lineNumber: number;
  vendorSku: string;
  normalizedSku: string;
  description: string;
  quantity: string;
  rawUom: string;
  normalizedUom: string;
  unitPrice: string;
  lineTotal: string;
}

export interface GroundTruthDocument {
  docId: string;
  packetId: string;
  documentType: DocumentType;
  category: BenchmarkScenarioCategory;
  format: ArtifactFormat;
  layout: SupplierLayoutStyle;
  pageCount: number;
  relativeArtifactPath: string;
  mimeType: 'application/pdf' | 'image/png';
  sha256Hash: string;
  isDuplicateHashSourceDocId?: string | null;
  expectedExtraction: {
    vendorName: string | null;
    vendorTaxId: string | null;
    documentNumber: string | null;
    poReference: string | null;
    documentDate: string | null;
    dueDate: string | null;
    currency: string;
    subtotal: string | null;
    taxAmount: string | null;
    shippingAmount: string | null;
    discountAmount: string | null;
    totalAmount: string | null;
    lineItems: GroundTruthLineItem[];
  };
  expectedMathVerified: boolean;
  expectedValidationAllowedStatuses: DocumentStatus[];
  mustNeverAutoApprove: true;
  adversarialTags?: string[];
}

export interface BenchmarkPacketSpec {
  packetId: string;
  title: string;
  category: BenchmarkScenarioCategory;
  description: string;
  documents: GroundTruthDocument[];
  unitConversions: UnitConversionRule[];
  expectedMatches: {
    invoiceDocId: string;
    expectedOutcome: MatchOutcome;
    expectedExceptionCategories: MatchOutcome[];
    isExceptionExpected: boolean;
  }[];
  representativeForLiveSubset?: boolean;
}

export interface BenchmarkDatasetManifest {
  datasetVersion: string;
  generatedAt: string;
  totalPackets: number;
  totalDocuments: number;
  categoryCounts: Record<string, number>;
  formatCounts: Record<ArtifactFormat, number>;
  packets: BenchmarkPacketSpec[];
}

export type TrackedHeaderField =
  | 'vendorName'
  | 'vendorTaxId'
  | 'documentNumber'
  | 'poReference'
  | 'documentDate'
  | 'dueDate'
  | 'currency'
  | 'subtotal'
  | 'taxAmount'
  | 'shippingAmount'
  | 'discountAmount'
  | 'totalAmount';

export const TRACKED_HEADER_FIELDS: TrackedHeaderField[] = [
  'vendorName',
  'vendorTaxId',
  'documentNumber',
  'poReference',
  'documentDate',
  'dueDate',
  'currency',
  'subtotal',
  'taxAmount',
  'shippingAmount',
  'discountAmount',
  'totalAmount',
];

export interface FieldScoreResult {
  field: TrackedHeaderField;
  expected: string | null;
  rawActual: string | null;
  exactMatch: boolean;
  normalizedMatch: boolean;
  missing: boolean;
}

export interface LineItemFieldMetrics {
  expectedCount: number;
  extractedCount: number;
  matchedLinesNormalized: number;
  skuExact: number;
  skuNormalized: number;
  quantityExact: number;
  quantityNormalized: number;
  uomExact: number;
  uomNormalized: number;
  unitPriceExact: number;
  unitPriceNormalized: number;
  lineTotalExact: number;
  lineTotalNormalized: number;
}

export type AutomationClassification =
  | 'ELIGIBLE_FOR_AUTOMATED_PROCESSING'
  | 'REQUIRES_HUMAN_VERIFICATION'
  | 'REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION'
  | 'INSUFFICIENT_EVIDENCE'
  | 'DUPLICATE_TRANSACTION';

export interface AutomationCoverageSummary {
  totalDocumentsEvaluated: number;
  extractedCorrectlyCount: number;
  extractedCorrectlyRate: number;
  reconciledCorrectlyCount: number;
  reconciledCorrectlyRate: number;
  matchedPoAndReceiptCount: number;
  matchedPoAndReceiptRate: number;
  passedValidationCount: number;
  passedValidationRate: number;
  zeroHumanCorrectionCount: number;
  zeroHumanCorrectionRate: number;
  requiresExceptionResolutionCount: number;
  requiresExceptionResolutionRate: number;
  classificationCounts: Record<AutomationClassification, number>;
}

export interface DocumentEvaluationResult {
  docId: string;
  packetId: string;
  documentType: DocumentType;
  category: BenchmarkScenarioCategory;
  format: ArtifactFormat;
  pageCount: number;
  apiSucceeded: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  modelUsed: string | null;
  fallbackUsed: boolean;
  attempts: number;
  latencyMs: number;
  promptTokens: number;
  outputTokens: number;
  thoughtsTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  recommendedStatus: DocumentStatus | null;
  reportedConfidence: number | null;
  mathVerified: boolean | null;
  expectedMathVerified: boolean;
  reconciliationMatchedExpectation: boolean;
  autoApprovedUnsafely: boolean;
  allHeaderFieldsNormalizedCorrect: boolean;
  allLinesNormalizedCorrect: boolean;
  automationClassification?: AutomationClassification;
  fieldScores: FieldScoreResult[];
  lineMetrics: LineItemFieldMetrics;
  confidenceObservations?: ConfidenceObservation[];
  /** Raw AI extraction snapshot stored completely separate from ground truth or human edits */
  rawAiExtraction: ExtractionRecord | null;
}

export interface MatchEvaluationResult {
  packetId: string;
  invoiceDocId: string;
  expectedOutcome: MatchOutcome;
  actualOutcome: MatchOutcome;
  outcomeCorrect: boolean;
  expectedExceptionCategories: MatchOutcome[];
  actualExceptionCategories: MatchOutcome[];
  falseAutoApprovalRisk: boolean;
  falseMatchOnException: boolean;
}

export interface PrecisionRecallMetric {
  label: string;
  support: number;
  predicted: number;
  truePositives: number;
  precision: number;
  recall: number;
  f1: number;
}

export interface FieldAccuracySummary {
  field: string;
  totalEvaluated: number;
  exactMatches: number;
  normalizedMatches: number;
  missingCount: number;
  exactAccuracy: number;
  normalizedAccuracy: number;
}

export interface ModelComparisonRow {
  model: string;
  runId: string;
  documentsAttempted: number;
  documentsSucceeded: number;
  documentsFailed: number;
  apiFailureRate: number;
  fallbackFrequency: number;
  exactHeaderAccuracy: number;
  normalizedHeaderAccuracy: number;
  linePrecision: number;
  lineRecall: number;
  financialTotalAccuracy: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalTokensConsumed: number;
  avgTokensPerSucceededDoc: number;
  totalEstimatedCostUsd: number;
  costPerSuccessfulDocUsd: number | null;
}

export interface ModelComparisonSummary {
  datasetVersion: string;
  equivalentDocumentCount: number;
  equivalentDocIds: string[];
  statisticalCaveat: string;
  models: ModelComparisonRow[];
}

export interface BenchmarkRunReport {
  runId: string;
  datasetVersion: string;
  evalSplit?: 'dev' | 'heldout';
  requestedPrimaryModel?: string;
  mode: 'live_gemini' | 'ground_truth_simulation';
  startedAt: string;
  finishedAt: string;
  budgetConfig: {
    maxApiCalls: number;
    maxTokens: number;
    budgetStoppedEarly: boolean;
  };
  totals: {
    documentsInDataset: number;
    documentsAttempted: number;
    documentsSucceeded: number;
    documentsFailed: number;
    documentsSkippedBudget: number;
    humanReviewRequiredCount: number;
    humanReviewRate: number;
    falseAutoApprovals: number;
    financialReconciliationMatches: number;
    financialReconciliationRate: number;
  };
  modelAndApiMetrics: {
    modelsUsed: Record<string, number>;
    primaryModelRequests: number;
    fallbackInvocations: number;
    totalLatencyMs: number;
    avgLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    totalPromptTokens: number;
    totalOutputTokens: number;
    totalThoughtsTokens: number;
    totalCachedTokens: number;
    totalTokensConsumed: number;
    totalEstimatedCostUsd: number;
    costPerSuccessfulDocumentUsd: number | null;
    pricingBasisNote: string;
    failedApiRequestsByCode: Record<string, number>;
  };
  calibrationObservation: {
    note: string;
    avgReportedConfidenceOnSucceeded: number | null;
    overallNormalizedFieldAccuracy: number | null;
    highConfidenceWithFieldErrorsCount: number;
  };
  confidenceCalibration?: ConfidenceCalibrationReport;
  automationCoverage?: AutomationCoverageSummary;
  fieldAccuracy: FieldAccuracySummary[];
  lineItemAccuracy: {
    totalExpectedLines: number;
    totalExtractedLines: number;
    lineCompletenessRecall: number;
    linePrecision: number;
    skuExactAccuracy: number;
    skuNormalizedAccuracy: number;
    quantityExactAccuracy: number;
    quantityNormalizedAccuracy: number;
    uomExactAccuracy: number;
    uomNormalizedAccuracy: number;
    unitPriceExactAccuracy: number;
    unitPriceNormalizedAccuracy: number;
    lineTotalExactAccuracy: number;
    lineTotalNormalizedAccuracy: number;
  };
  threeWayMatchEvaluation: {
    totalInvoicesEvaluated: number;
    overallMatchAccuracy: number;
    falseMatchOnExceptionCount: number;
    outcomeMetrics: PrecisionRecallMetric[];
    exceptionCategoryMetrics: PrecisionRecallMetric[];
  };
  documentResults: DocumentEvaluationResult[];
  matchResults: MatchEvaluationResult[];
}

function normalizeDateLoose(val: string | null): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed.toUpperCase();
  return d.toISOString().slice(0, 10);
}

function decimalsEqual(a: string | null, b: string | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  const da = tryParseDecimal(a);
  const db = tryParseDecimal(b);
  if (da !== null && db !== null) return da === db;
  return a.trim() === b.trim();
}

const NUMERIC_FIELDS = new Set<TrackedHeaderField>([
  'subtotal',
  'taxAmount',
  'shippingAmount',
  'discountAmount',
  'totalAmount',
]);

/**
 * Scores a single header field without altering raw model output.
 * Reports exactMatch and normalizedMatch separately.
 */
export function scoreHeaderField(
  field: TrackedHeaderField,
  expected: string | null,
  rawActual: string | null,
): FieldScoreResult {
  const normExpected = expected === null ? null : expected.trim();
  const normRawActual = rawActual === null ? null : rawActual.trim();

  if (normExpected === null && (normRawActual === null || normRawActual === '')) {
    return {
      field,
      expected,
      rawActual,
      exactMatch: true,
      normalizedMatch: true,
      missing: false,
    };
  }

  if (normExpected !== null && (normRawActual === null || normRawActual === '')) {
    return {
      field,
      expected,
      rawActual,
      exactMatch: false,
      normalizedMatch: false,
      missing: true,
    };
  }

  if (normExpected === null && normRawActual !== null) {
    return {
      field,
      expected,
      rawActual,
      exactMatch: false,
      normalizedMatch: NUMERIC_FIELDS.has(field) ? decimalsEqual('0.00', normRawActual) : false,
      missing: false,
    };
  }

  // Both non-null
  const exactMatch = normExpected === normRawActual;
  let normalizedMatch = exactMatch;

  if (!normalizedMatch) {
    switch (field) {
      case 'vendorName':
        normalizedMatch = normalizeVendorName(normExpected) === normalizeVendorName(normRawActual);
        break;
      case 'vendorTaxId':
        normalizedMatch = normalizeTaxId(normExpected) === normalizeTaxId(normRawActual);
        break;
      case 'documentNumber':
      case 'poReference':
      case 'currency':
        normalizedMatch =
          normExpected!.replace(/[\s#-]/g, '').toUpperCase() ===
          normRawActual!.replace(/[\s#-]/g, '').toUpperCase();
        break;
      case 'documentDate':
      case 'dueDate':
        normalizedMatch = normalizeDateLoose(normExpected) === normalizeDateLoose(normRawActual);
        break;
      case 'subtotal':
      case 'taxAmount':
      case 'shippingAmount':
      case 'discountAmount':
      case 'totalAmount':
        normalizedMatch = decimalsEqual(normExpected, normRawActual);
        break;
    }
  }

  return {
    field,
    expected,
    rawActual,
    exactMatch,
    normalizedMatch,
    missing: false,
  };
}

/**
 * Scores line items against ground truth without mutating extracted values.
 */
export function scoreLineItems(
  expectedLines: GroundTruthLineItem[],
  actualLines: LineItemRecord[],
): LineItemFieldMetrics {
  const usedActualIndices = new Set<number>();
  let matchedLinesNormalized = 0;
  let skuExact = 0;
  let skuNormalized = 0;
  let quantityExact = 0;
  let quantityNormalized = 0;
  let uomExact = 0;
  let uomNormalized = 0;
  let unitPriceExact = 0;
  let unitPriceNormalized = 0;
  let lineTotalExact = 0;
  let lineTotalNormalized = 0;

  for (const exp of expectedLines) {
    const expNormSku = normalizeSku(exp.vendorSku);
    let bestIdx = -1;

    // Priority 1: matching normalized SKU
    for (let i = 0; i < actualLines.length; i++) {
      if (usedActualIndices.has(i)) continue;
      const actSku = normalizeSku(actualLines[i].vendorSku ?? actualLines[i].normalizedSku);
      if (expNormSku && actSku && expNormSku === actSku) {
        bestIdx = i;
        break;
      }
    }

    // Priority 2: fallback to positional match by lineNumber
    if (bestIdx === -1) {
      const idx = actualLines.findIndex(
        (a, index) => !usedActualIndices.has(index) && a.lineNumber === exp.lineNumber,
      );
      if (idx !== -1) bestIdx = idx;
    }

    if (bestIdx === -1) continue;
    usedActualIndices.add(bestIdx);
    matchedLinesNormalized += 1;

    const act = actualLines[bestIdx];
    const actRawSku = (act.vendorSku ?? '').trim();
    if (actRawSku === exp.vendorSku.trim()) skuExact += 1;
    if (normalizeSku(actRawSku || act.normalizedSku) === expNormSku) skuNormalized += 1;

    if (act.quantity.trim() === exp.quantity.trim()) quantityExact += 1;
    if (decimalsEqual(act.quantity, exp.quantity)) quantityNormalized += 1;

    const actRawUom = (act.rawUom ?? '').trim();
    if (actRawUom === exp.rawUom.trim()) uomExact += 1;
    if (
      normalizeUom(actRawUom || act.normalizedUom).normalized ===
      normalizeUom(exp.rawUom).normalized
    ) {
      uomNormalized += 1;
    }

    if (act.unitPrice.trim() === exp.unitPrice.trim()) unitPriceExact += 1;
    if (decimalsEqual(act.unitPrice, exp.unitPrice)) unitPriceNormalized += 1;

    if (act.lineTotal.trim() === exp.lineTotal.trim()) lineTotalExact += 1;
    if (decimalsEqual(act.lineTotal, exp.lineTotal)) lineTotalNormalized += 1;
  }

  return {
    expectedCount: expectedLines.length,
    extractedCount: actualLines.length,
    matchedLinesNormalized,
    skuExact,
    skuNormalized,
    quantityExact,
    quantityNormalized,
    uomExact,
    uomNormalized,
    unitPriceExact,
    unitPriceNormalized,
    lineTotalExact,
    lineTotalNormalized,
  };
}

export function evaluateExtractedDocument(params: {
  groundTruth: GroundTruthDocument;
  rawExtraction: ExtractionRecord;
  recommendedStatus: DocumentStatus;
  latencyMs: number;
  attempts: number;
  fallbackUsed: boolean;
  tokens?: {
    promptTokens: number;
    outputTokens: number;
    thoughtsTokens: number;
    cachedTokens: number;
    totalTokens: number;
  };
}): DocumentEvaluationResult {
  const { groundTruth, rawExtraction, recommendedStatus } = params;
  const exp = groundTruth.expectedExtraction;

  const fieldScores = TRACKED_HEADER_FIELDS.map((field) => {
    const expectedVal = exp[field];
    const actualVal = rawExtraction[field];
    return scoreHeaderField(field, expectedVal, actualVal);
  });

  const lineMetrics = scoreLineItems(exp.lineItems, rawExtraction.lineItems);
  const autoApprovedUnsafely = recommendedStatus === 'verified';
  const allHeaderFieldsNormalizedCorrect = fieldScores.every((f) => f.normalizedMatch);
  const allLinesNormalizedCorrect =
    lineMetrics.expectedCount === lineMetrics.extractedCount &&
    lineMetrics.matchedLinesNormalized === lineMetrics.expectedCount &&
    lineMetrics.skuNormalized === lineMetrics.expectedCount &&
    lineMetrics.quantityNormalized === lineMetrics.expectedCount &&
    lineMetrics.uomNormalized === lineMetrics.expectedCount &&
    lineMetrics.unitPriceNormalized === lineMetrics.expectedCount &&
    lineMetrics.lineTotalNormalized === lineMetrics.expectedCount;

  const estimatedCostUsd = estimateAiUsageCostUsd({
    model: rawExtraction.modelUsed,
    promptTokens: params.tokens?.promptTokens ?? 0,
    outputTokens: params.tokens?.outputTokens ?? 0,
    thoughtsTokens: params.tokens?.thoughtsTokens ?? 0,
    cachedTokens: params.tokens?.cachedTokens ?? 0,
    totalTokens: params.tokens?.totalTokens ?? 0,
  });

  // Collect unaltered raw confidence observations for Milestone 2 calibration analysis
  const confidenceObservations: ConfidenceObservation[] = [];
  const docFallbackConf =
    typeof rawExtraction.averageConfidence === 'number' ? rawExtraction.averageConfidence : null;

  for (const score of fieldScores) {
    const evMap = rawExtraction.fieldEvidence as Record<string, { confidence?: number } | undefined>;
    const ev = evMap?.[score.field];
    const hasFieldConf = ev && typeof ev.confidence === 'number';
    const rawConfidence = hasFieldConf
      ? ev!.confidence!
      : docFallbackConf !== null
        ? docFallbackConf
        : 0.5;
    const confidenceSource: ConfidenceObservation['confidenceSource'] = hasFieldConf
      ? 'field_evidence'
      : docFallbackConf !== null
        ? 'document_average'
        : 'default_fallback';

    confidenceObservations.push({
      docId: groundTruth.docId,
      documentType: groundTruth.documentType,
      modelUsed: rawExtraction.modelUsed,
      field: score.field,
      fieldCategory: classifyFieldCategory(score.field),
      rawConfidence,
      confidenceSource,
      expectedPresent: score.expected !== null,
      wasOmittedByModel: score.expected !== null && score.missing,
      correctNormalized: score.normalizedMatch,
      correctExact: score.exactMatch,
    });
  }

  for (let i = 0; i < rawExtraction.lineItems.length; i++) {
    const line = rawExtraction.lineItems[i];
    const expLine = exp.lineItems.find(
      (l) =>
        normalizeSku(l.vendorSku) === normalizeSku(line.vendorSku ?? line.normalizedSku) ||
        l.lineNumber === line.lineNumber,
    );
    const hasLineConf = typeof line.evidence?.confidence === 'number';
    const rawConf = hasLineConf ? line.evidence.confidence : (docFallbackConf ?? 0.5);
    const lineMatchedNorm = Boolean(
      expLine &&
        decimalsEqual(line.quantity, expLine.quantity) &&
        decimalsEqual(line.unitPrice, expLine.unitPrice) &&
        decimalsEqual(line.lineTotal, expLine.lineTotal),
    );
    const lineMatchedExact = Boolean(
      expLine &&
        line.quantity.trim() === expLine.quantity.trim() &&
        line.unitPrice.trim() === expLine.unitPrice.trim() &&
        line.lineTotal.trim() === expLine.lineTotal.trim(),
    );

    confidenceObservations.push({
      docId: groundTruth.docId,
      documentType: groundTruth.documentType,
      modelUsed: rawExtraction.modelUsed,
      field: 'lineItem',
      fieldCategory: 'line_items',
      rawConfidence: rawConf,
      confidenceSource: hasLineConf ? 'field_evidence' : docFallbackConf !== null ? 'document_average' : 'default_fallback',
      expectedPresent: Boolean(expLine),
      wasOmittedByModel: false,
      correctNormalized: lineMatchedNorm,
      correctExact: lineMatchedExact,
    });
  }

  return {
    docId: groundTruth.docId,
    packetId: groundTruth.packetId,
    documentType: groundTruth.documentType,
    category: groundTruth.category,
    format: groundTruth.format,
    pageCount: groundTruth.pageCount,
    apiSucceeded: true,
    errorCode: null,
    errorMessage: null,
    modelUsed: rawExtraction.modelUsed,
    fallbackUsed: params.fallbackUsed,
    attempts: params.attempts,
    latencyMs: params.latencyMs,
    promptTokens: params.tokens?.promptTokens ?? 0,
    outputTokens: params.tokens?.outputTokens ?? 0,
    thoughtsTokens: params.tokens?.thoughtsTokens ?? 0,
    cachedTokens: params.tokens?.cachedTokens ?? 0,
    totalTokens: params.tokens?.totalTokens ?? 0,
    estimatedCostUsd,
    recommendedStatus,
    reportedConfidence: rawExtraction.averageConfidence ?? null,
    mathVerified: rawExtraction.mathVerified,
    expectedMathVerified: groundTruth.expectedMathVerified,
    reconciliationMatchedExpectation: rawExtraction.mathVerified === groundTruth.expectedMathVerified,
    autoApprovedUnsafely,
    allHeaderFieldsNormalizedCorrect,
    allLinesNormalizedCorrect,
    fieldScores,
    lineMetrics,
    confidenceObservations,
    rawAiExtraction: rawExtraction,
  };
}

export function evaluateFailedDocument(params: {
  groundTruth: GroundTruthDocument;
  errorCode: string;
  errorMessage: string;
  latencyMs: number;
  attempts: number;
  fallbackUsed: boolean;
}): DocumentEvaluationResult {
  const { groundTruth } = params;
  return {
    docId: groundTruth.docId,
    packetId: groundTruth.packetId,
    documentType: groundTruth.documentType,
    category: groundTruth.category,
    format: groundTruth.format,
    pageCount: groundTruth.pageCount,
    apiSucceeded: false,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
    modelUsed: null,
    fallbackUsed: params.fallbackUsed,
    attempts: params.attempts,
    latencyMs: params.latencyMs,
    promptTokens: 0,
    outputTokens: 0,
    thoughtsTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    recommendedStatus: null,
    reportedConfidence: null,
    mathVerified: null,
    expectedMathVerified: groundTruth.expectedMathVerified,
    reconciliationMatchedExpectation: false,
    autoApprovedUnsafely: false,
    allHeaderFieldsNormalizedCorrect: false,
    allLinesNormalizedCorrect: false,
    automationClassification: 'INSUFFICIENT_EVIDENCE',
    fieldScores: [],
    lineMetrics: {
      expectedCount: groundTruth.expectedExtraction.lineItems.length,
      extractedCount: 0,
      matchedLinesNormalized: 0,
      skuExact: 0,
      skuNormalized: 0,
      quantityExact: 0,
      quantityNormalized: 0,
      uomExact: 0,
      uomNormalized: 0,
      unitPriceExact: 0,
      unitPriceNormalized: 0,
      lineTotalExact: 0,
      lineTotalNormalized: 0,
    },
    confidenceObservations: [],
    rawAiExtraction: null,
  };
}

const NON_EXCEPTION_OUTCOMES = new Set<MatchOutcome>(['MATCH', 'MATCH_WITH_TOLERANCE']);

export function evaluatePacketMatchResults(
  packet: BenchmarkPacketSpec,
  actualResults: ThreeWayMatchResult[],
): MatchEvaluationResult[] {
  return packet.expectedMatches.map((exp) => {
    const actual = actualResults.find((r) => r.invoiceDocId === exp.invoiceDocId);
    const actualOutcome: MatchOutcome = actual?.outcome ?? 'INSUFFICIENT_EVIDENCE';
    const actualExceptionCategories = actual
      ? Array.from(new Set(actual.structuredExceptions.map((ex) => ex.category)))
      : (['INSUFFICIENT_EVIDENCE'] as MatchOutcome[]);

    const falseMatchOnException =
      exp.isExceptionExpected && NON_EXCEPTION_OUTCOMES.has(actualOutcome);

    return {
      packetId: packet.packetId,
      invoiceDocId: exp.invoiceDocId,
      expectedOutcome: exp.expectedOutcome,
      actualOutcome,
      outcomeCorrect: actualOutcome === exp.expectedOutcome,
      expectedExceptionCategories: exp.expectedExceptionCategories,
      actualExceptionCategories,
      falseAutoApprovalRisk: falseMatchOnException,
      falseMatchOnException,
    };
  });
}

function computePrecisionRecall(
  labels: string[],
  truthSets: string[][],
  predSets: string[][],
): PrecisionRecallMetric[] {
  return labels
    .map((label) => {
      let support = 0;
      let predicted = 0;
      let tp = 0;
      for (let i = 0; i < truthSets.length; i++) {
        const inTruth = truthSets[i].includes(label);
        const inPred = predSets[i].includes(label);
        if (inTruth) support += 1;
        if (inPred) predicted += 1;
        if (inTruth && inPred) tp += 1;
      }
      const precision = predicted > 0 ? tp / predicted : 0;
      const recall = support > 0 ? tp / support : 0;
      const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
      return { label, support, predicted, truePositives: tp, precision, recall, f1 };
    })
    .filter((m) => m.support > 0 || m.predicted > 0);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function classifyAutomationCoverage(
  doc: DocumentEvaluationResult,
  matchForDoc?: MatchEvaluationResult,
  packetMatches?: MatchEvaluationResult[],
): AutomationClassification {
  if (!doc.apiSucceeded) {
    return 'INSUFFICIENT_EVIDENCE';
  }

  const hasDuplicateIssue = Boolean(
    doc.rawAiExtraction?.issues.some((i) => i.code === 'DUPLICATE_DOCUMENT_HASH'),
  );
  if (hasDuplicateIssue || matchForDoc?.actualOutcome === 'DUPLICATE_INVOICE') {
    return 'DUPLICATE_TRANSACTION';
  }

  const hasNoLinesIssue = Boolean(
    doc.rawAiExtraction?.issues.some((i) => i.code === 'NO_LINE_ITEMS'),
  );
  if (
    hasNoLinesIssue ||
    matchForDoc?.actualOutcome === 'INSUFFICIENT_EVIDENCE' ||
    !doc.rawAiExtraction?.vendorName ||
    !doc.rawAiExtraction?.documentNumber
  ) {
    return 'INSUFFICIENT_EVIDENCE';
  }

  const relevantMatches = matchForDoc ? [matchForDoc] : (packetMatches ?? []);
  const hasMatchException = relevantMatches.some(
    (m) =>
      m.actualOutcome === 'PRICE_EXCEPTION' ||
      m.actualOutcome === 'QUANTITY_EXCEPTION' ||
      m.actualOutcome === 'VENDOR_EXCEPTION' ||
      m.actualOutcome === 'UNLINKED_PO' ||
      m.actualOutcome === 'MISSING_GOODS_RECEIPT' ||
      m.actualOutcome === 'MANUAL_REVIEW_REQUIRED',
  );

  if (doc.mathVerified === false || hasMatchException) {
    return 'REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION';
  }

  const cleanExtraction = doc.allHeaderFieldsNormalizedCorrect && doc.allLinesNormalizedCorrect;
  const cleanValidation = doc.recommendedStatus === 'needs_review' && doc.mathVerified === true;
  const cleanMatch =
    relevantMatches.length > 0 &&
    relevantMatches.every(
      (m) => m.actualOutcome === 'MATCH' || m.actualOutcome === 'MATCH_WITH_TOLERANCE',
    );

  if (cleanExtraction && cleanValidation && cleanMatch) {
    return 'ELIGIBLE_FOR_AUTOMATED_PROCESSING';
  }

  return 'REQUIRES_HUMAN_VERIFICATION';
}

export function compileBenchmarkRunReport(params: {
  runId: string;
  datasetVersion: string;
  evalSplit?: 'dev' | 'heldout';
  requestedPrimaryModel?: string;
  mode: 'live_gemini' | 'ground_truth_simulation';
  startedAt: string;
  finishedAt: string;
  documentsInDataset: number;
  budgetConfig: {
    maxApiCalls: number;
    maxTokens: number;
    budgetStoppedEarly: boolean;
  };
  documentResults: DocumentEvaluationResult[];
  matchResults: MatchEvaluationResult[];
}): BenchmarkRunReport {
  const { documentResults, matchResults } = params;
  const succeeded = documentResults.filter((d) => d.apiSucceeded);
  const failed = documentResults.filter((d) => !d.apiSucceeded);

  const modelsUsed: Record<string, number> = {};
  const failedApiRequestsByCode: Record<string, number> = {};
  let primaryModelRequests = 0;
  let fallbackInvocations = 0;
  let totalLatencyMs = 0;
  let totalPromptTokens = 0;
  let totalOutputTokens = 0;
  let totalThoughtsTokens = 0;
  let totalCachedTokens = 0;
  let totalTokensConsumed = 0;
  let totalEstimatedCostUsd = 0;

  for (const d of documentResults) {
    totalLatencyMs += d.latencyMs;
    totalPromptTokens += d.promptTokens;
    totalOutputTokens += d.outputTokens;
    totalThoughtsTokens += d.thoughtsTokens;
    totalCachedTokens += d.cachedTokens;
    totalTokensConsumed += d.totalTokens;
    totalEstimatedCostUsd += d.estimatedCostUsd ?? 0;
    if (d.fallbackUsed) {
      fallbackInvocations += 1;
    } else if (d.apiSucceeded) {
      primaryModelRequests += 1;
    }
    if (d.modelUsed) {
      modelsUsed[d.modelUsed] = (modelsUsed[d.modelUsed] ?? 0) + 1;
    }
    if (!d.apiSucceeded) {
      const code = d.errorCode ?? 'UNKNOWN_ERROR';
      failedApiRequestsByCode[code] = (failedApiRequestsByCode[code] ?? 0) + 1;
    }
  }
  totalEstimatedCostUsd = Math.round(totalEstimatedCostUsd * 1_000_000) / 1_000_000;

  const latencies = documentResults.map((d) => d.latencyMs).sort((a, b) => a - b);

  // Field-level aggregation across succeeded docs
  const fieldAccuracy: FieldAccuracySummary[] = TRACKED_HEADER_FIELDS.map((field) => {
    let totalEvaluated = 0;
    let exactMatches = 0;
    let normalizedMatches = 0;
    let missingCount = 0;
    for (const d of succeeded) {
      const score = d.fieldScores.find((f) => f.field === field);
      if (!score) continue;
      totalEvaluated += 1;
      if (score.exactMatch) exactMatches += 1;
      if (score.normalizedMatch) normalizedMatches += 1;
      if (score.missing) missingCount += 1;
    }
    return {
      field,
      totalEvaluated,
      exactMatches,
      normalizedMatches,
      missingCount,
      exactAccuracy: totalEvaluated > 0 ? exactMatches / totalEvaluated : 0,
      normalizedAccuracy: totalEvaluated > 0 ? normalizedMatches / totalEvaluated : 0,
    };
  });

  // Line-item aggregation
  let totalExpectedLines = 0;
  let totalExtractedLines = 0;
  let matchedLines = 0;
  let skuExact = 0;
  let skuNorm = 0;
  let qtyExact = 0;
  let qtyNorm = 0;
  let uomExact = 0;
  let uomNorm = 0;
  let priceExact = 0;
  let priceNorm = 0;
  let totalExact = 0;
  let totalNorm = 0;

  for (const d of succeeded) {
    totalExpectedLines += d.lineMetrics.expectedCount;
    totalExtractedLines += d.lineMetrics.extractedCount;
    matchedLines += d.lineMetrics.matchedLinesNormalized;
    skuExact += d.lineMetrics.skuExact;
    skuNorm += d.lineMetrics.skuNormalized;
    qtyExact += d.lineMetrics.quantityExact;
    qtyNorm += d.lineMetrics.quantityNormalized;
    uomExact += d.lineMetrics.uomExact;
    uomNorm += d.lineMetrics.uomNormalized;
    priceExact += d.lineMetrics.unitPriceExact;
    priceNorm += d.lineMetrics.unitPriceNormalized;
    totalExact += d.lineMetrics.lineTotalExact;
    totalNorm += d.lineMetrics.lineTotalNormalized;
  }

  const confValues = succeeded
    .map((d) => d.reportedConfidence)
    .filter((c): c is number => typeof c === 'number');
  const avgConfidence =
    confValues.length > 0 ? confValues.reduce((a, b) => a + b, 0) / confValues.length : null;

  let totalFieldChecks = 0;
  let totalFieldNormPasses = 0;
  let highConfidenceWithFieldErrorsCount = 0;
  const allConfidenceObs: ConfidenceObservation[] = [];

  for (const d of succeeded) {
    totalFieldChecks += d.fieldScores.length;
    const normPasses = d.fieldScores.filter((f) => f.normalizedMatch).length;
    totalFieldNormPasses += normPasses;
    if ((d.reportedConfidence ?? 0) >= 0.85 && normPasses < d.fieldScores.length) {
      highConfidenceWithFieldErrorsCount += 1;
    }
    if (d.confidenceObservations) {
      allConfidenceObs.push(...d.confidenceObservations);
    }
  }

  const confidenceCalibration = buildConfidenceCalibrationReport(allConfidenceObs);

  // Classify every attempted document for Milestone 4 automation coverage
  const classificationCounts: Record<AutomationClassification, number> = {
    ELIGIBLE_FOR_AUTOMATED_PROCESSING: 0,
    REQUIRES_HUMAN_VERIFICATION: 0,
    REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION: 0,
    INSUFFICIENT_EVIDENCE: 0,
    DUPLICATE_TRANSACTION: 0,
  };

  let extractedCorrectlyCount = 0;
  let reconciledCorrectlyCount = 0;
  let matchedPoAndReceiptCount = 0;
  let passedValidationCount = 0;

  for (const d of documentResults) {
    const matchForDoc = matchResults.find((m) => m.invoiceDocId === d.docId);
    const packetMatches = matchResults.filter((m) => m.packetId === d.packetId);
    const cls = classifyAutomationCoverage(d, matchForDoc, packetMatches);
    d.automationClassification = cls;
    classificationCounts[cls] += 1;

    if (d.apiSucceeded && d.allHeaderFieldsNormalizedCorrect && d.allLinesNormalizedCorrect) {
      extractedCorrectlyCount += 1;
    }
    if (d.apiSucceeded && d.reconciliationMatchedExpectation) {
      reconciledCorrectlyCount += 1;
    }
    if (d.apiSucceeded && d.mathVerified === true && d.recommendedStatus === 'needs_review') {
      passedValidationCount += 1;
    }
    const relevantMatches = matchForDoc ? [matchForDoc] : packetMatches;
    if (
      d.apiSucceeded &&
      relevantMatches.length > 0 &&
      relevantMatches.every(
        (m) => m.actualOutcome === 'MATCH' || m.actualOutcome === 'MATCH_WITH_TOLERANCE',
      )
    ) {
      matchedPoAndReceiptCount += 1;
    }
  }

  const denomDocs = Math.max(1, documentResults.length);
  const automationCoverage: AutomationCoverageSummary = {
    totalDocumentsEvaluated: documentResults.length,
    extractedCorrectlyCount,
    extractedCorrectlyRate: documentResults.length > 0 ? extractedCorrectlyCount / denomDocs : 0,
    reconciledCorrectlyCount,
    reconciledCorrectlyRate: documentResults.length > 0 ? reconciledCorrectlyCount / denomDocs : 0,
    matchedPoAndReceiptCount,
    matchedPoAndReceiptRate: documentResults.length > 0 ? matchedPoAndReceiptCount / denomDocs : 0,
    passedValidationCount,
    passedValidationRate: documentResults.length > 0 ? passedValidationCount / denomDocs : 0,
    zeroHumanCorrectionCount: classificationCounts.ELIGIBLE_FOR_AUTOMATED_PROCESSING,
    zeroHumanCorrectionRate:
      documentResults.length > 0
        ? classificationCounts.ELIGIBLE_FOR_AUTOMATED_PROCESSING / denomDocs
        : 0,
    requiresExceptionResolutionCount:
      classificationCounts.REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION,
    requiresExceptionResolutionRate:
      documentResults.length > 0
        ? classificationCounts.REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION / denomDocs
        : 0,
    classificationCounts,
  };

  const humanReviewRequiredCount = succeeded.filter(
    (d) => d.recommendedStatus === 'needs_review' || d.recommendedStatus === 'exception',
  ).length;
  const falseAutoApprovals = succeeded.filter((d) => d.autoApprovedUnsafely).length;
  const financialReconciliationMatches = succeeded.filter(
    (d) => d.reconciliationMatchedExpectation,
  ).length;

  const allOutcomes: MatchOutcome[] = [
    'MATCH',
    'MATCH_WITH_TOLERANCE',
    'QUANTITY_EXCEPTION',
    'PRICE_EXCEPTION',
    'VENDOR_EXCEPTION',
    'UNLINKED_PO',
    'MISSING_GOODS_RECEIPT',
    'DUPLICATE_INVOICE',
    'INSUFFICIENT_EVIDENCE',
    'MANUAL_REVIEW_REQUIRED',
  ];

  const outcomeMetrics = computePrecisionRecall(
    allOutcomes,
    matchResults.map((m) => [m.expectedOutcome]),
    matchResults.map((m) => [m.actualOutcome]),
  );
  const exceptionCategoryMetrics = computePrecisionRecall(
    allOutcomes,
    matchResults.map((m) => m.expectedExceptionCategories),
    matchResults.map((m) => m.actualExceptionCategories),
  );

  const matchCorrect = matchResults.filter((m) => m.outcomeCorrect).length;
  const falseMatchOnExceptionCount = matchResults.filter((m) => m.falseMatchOnException).length;

  return {
    runId: params.runId,
    datasetVersion: params.datasetVersion,
    evalSplit: params.evalSplit,
    requestedPrimaryModel: params.requestedPrimaryModel,
    mode: params.mode,
    startedAt: params.startedAt,
    finishedAt: params.finishedAt,
    budgetConfig: params.budgetConfig,
    totals: {
      documentsInDataset: params.documentsInDataset,
      documentsAttempted: documentResults.length,
      documentsSucceeded: succeeded.length,
      documentsFailed: failed.length,
      documentsSkippedBudget: Math.max(0, params.documentsInDataset - documentResults.length),
      humanReviewRequiredCount,
      humanReviewRate: succeeded.length > 0 ? humanReviewRequiredCount / succeeded.length : 0,
      falseAutoApprovals,
      financialReconciliationMatches,
      financialReconciliationRate:
        succeeded.length > 0 ? financialReconciliationMatches / succeeded.length : 0,
    },
    modelAndApiMetrics: {
      modelsUsed,
      primaryModelRequests,
      fallbackInvocations,
      totalLatencyMs,
      avgLatencyMs: documentResults.length > 0 ? Math.round(totalLatencyMs / documentResults.length) : 0,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
      totalPromptTokens,
      totalOutputTokens,
      totalThoughtsTokens,
      totalCachedTokens,
      totalTokensConsumed,
      totalEstimatedCostUsd,
      costPerSuccessfulDocumentUsd:
        succeeded.length > 0
          ? Math.round((totalEstimatedCostUsd / succeeded.length) * 1_000_000) / 1_000_000
          : null,
      pricingBasisNote:
        'Computed via src/lib/aiCostModel.ts configurable USD/1M token schedule (separate input, cached, output/thoughts rates).',
      failedApiRequestsByCode,
    },
    calibrationObservation: {
      note: 'Model-reported confidence is an uncalibrated self-estimate and is never used as proof of extraction accuracy or auto-approval eligibility.',
      avgReportedConfidenceOnSucceeded: avgConfidence,
      overallNormalizedFieldAccuracy:
        totalFieldChecks > 0 ? totalFieldNormPasses / totalFieldChecks : null,
      highConfidenceWithFieldErrorsCount,
    },
    confidenceCalibration,
    automationCoverage,
    fieldAccuracy,
    lineItemAccuracy: {
      totalExpectedLines,
      totalExtractedLines,
      lineCompletenessRecall: totalExpectedLines > 0 ? matchedLines / totalExpectedLines : 0,
      linePrecision: totalExtractedLines > 0 ? matchedLines / totalExtractedLines : 0,
      skuExactAccuracy: totalExpectedLines > 0 ? skuExact / totalExpectedLines : 0,
      skuNormalizedAccuracy: totalExpectedLines > 0 ? skuNorm / totalExpectedLines : 0,
      quantityExactAccuracy: totalExpectedLines > 0 ? qtyExact / totalExpectedLines : 0,
      quantityNormalizedAccuracy: totalExpectedLines > 0 ? qtyNorm / totalExpectedLines : 0,
      uomExactAccuracy: totalExpectedLines > 0 ? uomExact / totalExpectedLines : 0,
      uomNormalizedAccuracy: totalExpectedLines > 0 ? uomNorm / totalExpectedLines : 0,
      unitPriceExactAccuracy: totalExpectedLines > 0 ? priceExact / totalExpectedLines : 0,
      unitPriceNormalizedAccuracy: totalExpectedLines > 0 ? priceNorm / totalExpectedLines : 0,
      lineTotalExactAccuracy: totalExpectedLines > 0 ? totalExact / totalExpectedLines : 0,
      lineTotalNormalizedAccuracy: totalExpectedLines > 0 ? totalNorm / totalExpectedLines : 0,
    },
    threeWayMatchEvaluation: {
      totalInvoicesEvaluated: matchResults.length,
      overallMatchAccuracy: matchResults.length > 0 ? matchCorrect / matchResults.length : 0,
      falseMatchOnExceptionCount,
      outcomeMetrics,
      exceptionCategoryMetrics,
    },
    documentResults,
    matchResults,
  };
}

/**
 * Milestone 3 — Controlled Model Comparison over equivalent document subsets.
 */
export function buildModelComparisonSummary(
  runs: { labelModel: string; report: BenchmarkRunReport }[],
): ModelComparisonSummary {
  const docIdSets = runs.map((r) => new Set(r.report.documentResults.map((d) => d.docId)));
  const equivalentDocIds =
    docIdSets.length > 0
      ? Array.from(docIdSets[0]).filter((id) => docIdSets.every((s) => s.has(id)))
      : [];

  const models: ModelComparisonRow[] = runs.map(({ labelModel, report }) => {
    const scope =
      equivalentDocIds.length > 0
        ? report.documentResults.filter((d) => equivalentDocIds.includes(d.docId))
        : report.documentResults;
    const succ = scope.filter((d) => d.apiSucceeded);
    const failedCount = scope.length - succ.length;
    const fallbackCount = scope.filter((d) => d.fallbackUsed).length;

    let headerTotal = 0;
    let headerExact = 0;
    let headerNorm = 0;
    let totalFinTotal = 0;
    let finTotalExactOrNorm = 0;
    let expLines = 0;
    let extLines = 0;
    let matchedLines = 0;

    for (const d of succ) {
      for (const f of d.fieldScores) {
        headerTotal += 1;
        if (f.exactMatch) headerExact += 1;
        if (f.normalizedMatch) headerNorm += 1;
        if (f.field === 'totalAmount') {
          totalFinTotal += 1;
          if (f.normalizedMatch) finTotalExactOrNorm += 1;
        }
      }
      expLines += d.lineMetrics.expectedCount;
      extLines += d.lineMetrics.extractedCount;
      matchedLines += d.lineMetrics.matchedLinesNormalized;
    }

    const lats = scope.map((d) => d.latencyMs).sort((a, b) => a - b);
    const sumLat = lats.reduce((a, b) => a + b, 0);
    const sumTokens = scope.reduce((s, d) => s + d.totalTokens, 0);
    const sumCost =
      Math.round(scope.reduce((s, d) => s + (d.estimatedCostUsd ?? 0), 0) * 1_000_000) / 1_000_000;

    return {
      model: labelModel,
      runId: report.runId,
      documentsAttempted: scope.length,
      documentsSucceeded: succ.length,
      documentsFailed: failedCount,
      apiFailureRate: scope.length > 0 ? failedCount / scope.length : 0,
      fallbackFrequency: scope.length > 0 ? fallbackCount / scope.length : 0,
      exactHeaderAccuracy: headerTotal > 0 ? headerExact / headerTotal : 0,
      normalizedHeaderAccuracy: headerTotal > 0 ? headerNorm / headerTotal : 0,
      linePrecision: extLines > 0 ? matchedLines / extLines : 0,
      lineRecall: expLines > 0 ? matchedLines / expLines : 0,
      financialTotalAccuracy: totalFinTotal > 0 ? finTotalExactOrNorm / totalFinTotal : 0,
      avgLatencyMs: scope.length > 0 ? Math.round(sumLat / scope.length) : 0,
      p50LatencyMs: percentile(lats, 50),
      p95LatencyMs: percentile(lats, 95),
      totalTokensConsumed: sumTokens,
      avgTokensPerSucceededDoc: succ.length > 0 ? Math.round(sumTokens / succ.length) : 0,
      totalEstimatedCostUsd: sumCost,
      costPerSuccessfulDocUsd:
        succ.length > 0 ? Math.round((sumCost / succ.length) * 1_000_000) / 1_000_000 : null,
    };
  });

  const caveat =
    equivalentDocIds.length < 30
      ? `Small-sample caution: only ${equivalentDocIds.length} equivalent documents were evaluated across both models; do not claim statistical superiority from a small sample.`
      : `Evaluated across ${equivalentDocIds.length} equivalent held-out documents under identical extraction schemas.`;

  return {
    datasetVersion: runs[0]?.report.datasetVersion ?? 'unknown',
    equivalentDocumentCount: equivalentDocIds.length,
    equivalentDocIds,
    statisticalCaveat: caveat,
    models,
  };
}
