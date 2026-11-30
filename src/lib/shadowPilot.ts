import {
  buildModelComparisonSummary,
  classifyAutomationCoverage,
  compileBenchmarkRunReport,
  evaluateExtractedDocument,
  evaluateFailedDocument,
  evaluatePacketMatchResults,
  FieldScoreResult,
  GroundTruthDocument,
  LineItemFieldMetrics,
  ModelComparisonSummary,
  scoreHeaderField,
  scoreLineItems,
  TRACKED_HEADER_FIELDS,
} from './benchmarkEvaluator.ts';
import {
  buildConfidenceCalibrationReport,
  ConfidenceCalibrationReport,
} from './confidenceCalibration.ts';
import { validateAndReconcileExtraction } from './extractionValidator.ts';
import { runOrganizationThreeWayMatches } from './threeWayMatch.ts';
import {
  DocumentRecord,
  DocumentStatus,
  DocumentType,
  ExtractionRecord,
  MatchOutcome,
  UnitConversionRule,
} from '../types/ap.ts';

export type ShadowSourceOrigin =
  | 'authorized_redacted_external'
  | 'internal_sandbox_fixture';

export type ShadowDocumentCategory =
  | 'inconsistent_layout'
  | 'scanned_invoice'
  | 'multipage_invoice'
  | 'complex_table'
  | 'handwritten_annotation'
  | 'foreign_currency'
  | 'complex_tax'
  | 'freight_and_discount'
  | 'uom_conversion'
  | 'sku_alias'
  | 'missing_invoice_number'
  | 'partial_goods_receipt'
  | 'duplicate_invoice'
  | 'clean_digital';

export interface ShadowDocumentProvenance {
  sourceOrigin: ShadowSourceOrigin;
  authorizationAttested: boolean;
  redactionAttested: boolean;
  dpaReference: string | null;
  authorizedBy: string;
  responsibleReviewer?: string;
  participatingOrgLabel: string;
  supplierAlias: string;
  documentCategory: ShadowDocumentCategory;
  layoutNotes?: string;
}

export interface ShadowHumanWorkloadInput {
  reviewerEmail: string;
  reviewedAt: string;
  humanReviewDurationMs: number;
  exceptionResolutionDurationMs: number;
  notes?: string;
}

export interface ShadowHumanGroundTruth {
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
  mathVerified: boolean;
  expectedPacketOutcome?: MatchOutcome;
  lineItems: {
    lineNumber: number;
    vendorSku: string;
    normalizedSku: string;
    description: string;
    quantity: string;
    rawUom: string;
    normalizedUom: string;
    unitPrice: string;
    lineTotal: string;
  }[];
  workload: ShadowHumanWorkloadInput;
}

export interface ShadowExtractionFourWayComparison {
  docId: string;
  documentType: DocumentType;
  category: ShadowDocumentCategory;
  modelUsed: string | null;
  /** Raw AI extraction errors vs human-verified ground truth */
  rawAiVsGroundTruth: {
    fieldScores: FieldScoreResult[];
    lineMetrics: LineItemFieldMetrics;
    missingExpectedFieldsCount: number;
    headerExactAccuracy: number;
    headerNormalizedAccuracy: number;
    financialHeaderAccuracy: number;
  };
  /** Reviewer-corrected extraction vs human-verified ground truth */
  correctedVsGroundTruth: {
    hasSeparateCorrection: boolean;
    remainingDisagreementFields: string[];
    headerNormalizedAccuracyAfterCorrection: number;
  };
  /** Disagreement metric: fields modified between raw AI and corrected extraction */
  rawAiVsCorrectedDisagreement: {
    modifiedHeaderFields: string[];
    modifiedLineCountDelta: number;
    manualCorrectionsPerDoc: number;
  };
  deterministicValidation: {
    recommendedStatus: DocumentStatus;
    mathVerified: boolean;
    issueCodes: string[];
  };
}

export interface ShadowPilotDocumentRecord {
  shadowDocId: string;
  packetId: string;
  organizationSlug: string;
  documentType: DocumentType;
  originalFilename: string;
  mimeType: 'application/pdf' | 'image/png' | 'image/jpeg';
  fileSizeBytes: number;
  sha256Hash: string;
  storageObjectKey: string;
  storageProvider?: 'gcs' | 'local_dev';
  storageBucket?: string | null;
  storageGeneration?: string | null;
  uploadState?: 'uploading' | 'committed' | 'upload_failed' | 'orphan_cleaned' | 'soft_deleted';
  retentionUntil: string;
  pageCount: number;
  provenance: ShadowDocumentProvenance;
  evaluationMode: 'shadow_pilot';
  autonomousPostingBlocked: true;
  createdAt: string;
  updatedAt: string;
  /** Immutable original AI extraction snapshot — NEVER overwritten by human edits */
  rawAiExtraction: ExtractionRecord | null;
  aiUsage: {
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
  } | null;
  /** Reviewer-corrected extraction (preserves rawAiExtraction separately) */
  correctedExtraction: ExtractionRecord | null;
  /** Independently established human-verified ground truth */
  humanGroundTruth: ShadowHumanGroundTruth | null;
  /** Deterministic validation outcome on current effective extraction */
  validationOutcome: {
    recommendedStatus: DocumentStatus;
    mathVerified: boolean;
    issueCodes: string[];
  } | null;
  /** Alternate model runs on the exact same authorized document for Milestone 6 comparison */
  alternateModelRuns?: Record<
    string,
    {
      rawAiExtraction: ExtractionRecord | null;
      aiUsage: ShadowPilotDocumentRecord['aiUsage'];
      recommendedStatus: DocumentStatus | null;
      mathVerified: boolean | null;
    }
  >;
}

export interface ShadowPilotCategorySummary {
  category: ShadowDocumentCategory;
  documentCount: number;
  succeededCount: number;
  failedCount: number;
  exactHeaderAccuracy: number;
  normalizedHeaderAccuracy: number;
  financialFieldAccuracy: number;
  lineRecall: number;
  linePrecision: number;
  missingFieldRate: number;
  manualCorrectionsPerDoc: number;
}

export interface ShadowPilotWorkloadMetrics {
  documentsWithGroundTruth: number;
  invoicesEvaluated: number;
  manualCorrectionsTotal: number;
  manualCorrectionsPerInvoice: number;
  avgHumanReviewTimeMs: number;
  avgExceptionResolutionTimeMs: number;
  requiresManualVerificationRate: number;
  requiresFinancialExceptionHandlingRate: number;
  eligibleForStraightThroughRate: number;
  /** Initial shadow pilot strictly disables autonomous posting: always 0 */
  actualStraightThroughProcessingRate: 0;
  autonomousPostingEnabled: false;
  falseApprovalCount: number;
}

export interface ShadowPilotEvaluationRunReport {
  runId: string;
  organizationSlug: string;
  evalScopeNote: string;
  participatingExternalOrgsCount: number;
  authorizedExternalDocsCount: number;
  internalSandboxDocsCount: number;
  generatedAt: string;
  totals: {
    totalDocuments: number;
    succeededExtractions: number;
    failedExtractions: number;
    humanVerifiedDocuments: number;
    totalInvoicesMatched: number;
  };
  byDocumentType: Record<
    DocumentType,
    { count: number; normalizedHeaderAccuracy: number; financialFieldAccuracy: number }
  >;
  byCategory: ShadowPilotCategorySummary[];
  financialFieldAccuracy: Record<string, { evaluated: number; exactRate: number; normalizedRate: number }>;
  lineItemMetrics: {
    expectedTotal: number;
    extractedTotal: number;
    precision: number;
    recall: number;
  };
  fourWayComparisons: ShadowExtractionFourWayComparison[];
  shadowMatching: {
    autonomousPostingEnabled: false;
    invoicesEvaluated: number;
    overallAccuracy: number;
    falseMatchOnExceptionCount: number;
    outcomeCounts: Partial<Record<MatchOutcome, number>>;
    precisionRecallByOutcome: {
      outcome: MatchOutcome;
      support: number;
      predicted: number;
      precision: number;
      recall: number;
      f1: number;
    }[];
  };
  confidenceCalibration: ConfidenceCalibrationReport;
  workloadMetrics: ShadowPilotWorkloadMetrics;
  costAndPerformance: {
    avgLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    totalTokens: number;
    totalEstimatedCostUsd: number;
    costPerSuccessfulDocUsd: number | null;
    fallbackRate: number;
    failedApiRequests: number;
  };
  modelComparison: ModelComparisonSummary | null;
}

const FINANCIAL_HEADER_FIELDS = new Set([
  'subtotal',
  'taxAmount',
  'shippingAmount',
  'discountAmount',
  'totalAmount',
]);

/**
 * Fail-closed intake guard ensuring only redacted, authorized documents (or explicitly labeled
 * internal sandbox test fixtures) can enter the Shadow Pilot evaluation store.
 */
export function assertShadowIntakeAuthorized(provenance: ShadowDocumentProvenance): void {
  if (!provenance.authorizationAttested) {
    throw new Error(
      'SHADOW_INTAKE_UNAUTHORIZED: Explicit authorization attestation is required before ingesting documents.',
    );
  }
  if (!provenance.redactionAttested) {
    throw new Error(
      'SHADOW_INTAKE_UNREDACTED: Only redacted documents are permitted in the shadow evaluation workspace.',
    );
  }
  if (!provenance.authorizedBy || provenance.authorizedBy.trim().length < 3) {
    throw new Error('SHADOW_INTAKE_INVALID_PROVENANCE: authorizedBy identity is required.');
  }
  const reviewer = provenance.responsibleReviewer ?? provenance.authorizedBy;
  if (!reviewer || reviewer.trim().length < 3) {
    throw new Error('SHADOW_INTAKE_INVALID_PROVENANCE: responsibleReviewer identity is required.');
  }
  if (!provenance.supplierAlias || provenance.supplierAlias.trim().length < 2) {
    throw new Error('SHADOW_INTAKE_INVALID_PROVENANCE: supplierAlias / supplier identifier is required.');
  }
  if (
    provenance.sourceOrigin === 'authorized_redacted_external' &&
    (!provenance.dpaReference || provenance.dpaReference.trim().length < 3)
  ) {
    throw new Error(
      'SHADOW_INTAKE_MISSING_DPA: External authorized documents require an approved DPA reference (dpaReference).',
    );
  }
}

function toGroundTruthAdapter(doc: ShadowPilotDocumentRecord): GroundTruthDocument {
  const gt = doc.humanGroundTruth;
  if (!gt) {
    throw new Error(`Document ${doc.shadowDocId} lacks human-verified ground truth.`);
  }
  return {
    docId: doc.shadowDocId,
    packetId: doc.packetId,
    documentType: doc.documentType,
    category: 'clean_digital_pdf',
    format: doc.mimeType === 'image/png' ? 'png' : 'pdf',
    layout: 'tabular_standard',
    pageCount: doc.pageCount,
    relativeArtifactPath: doc.storageObjectKey,
    mimeType: doc.mimeType === 'image/png' ? 'image/png' : 'application/pdf',
    sha256Hash: doc.sha256Hash,
    expectedExtraction: {
      vendorName: gt.vendorName,
      vendorTaxId: gt.vendorTaxId,
      documentNumber: gt.documentNumber,
      poReference: gt.poReference,
      documentDate: gt.documentDate,
      dueDate: gt.dueDate,
      currency: gt.currency,
      subtotal: gt.subtotal,
      taxAmount: gt.taxAmount,
      shippingAmount: gt.shippingAmount,
      discountAmount: gt.discountAmount,
      totalAmount: gt.totalAmount,
      lineItems: gt.lineItems,
    },
    expectedMathVerified: gt.mathVerified,
    expectedValidationAllowedStatuses: ['needs_review', 'exception'],
    mustNeverAutoApprove: true,
  };
}

export function compareShadowFourWay(
  doc: ShadowPilotDocumentRecord,
): ShadowExtractionFourWayComparison {
  if (!doc.humanGroundTruth) {
    throw new Error(`Cannot compare ${doc.shadowDocId} without humanGroundTruth.`);
  }
  const gt = doc.humanGroundTruth;
  const raw = doc.rawAiExtraction;
  const corrected = doc.correctedExtraction ?? raw;

  const rawFieldScores = TRACKED_HEADER_FIELDS.map((field) =>
    scoreHeaderField(field, gt[field], raw ? raw[field] : null),
  );
  const rawLineMetrics = scoreLineItems(gt.lineItems, raw ? raw.lineItems : []);
  const finScores = rawFieldScores.filter((f) => FINANCIAL_HEADER_FIELDS.has(f.field));

  const correctedFieldScores = TRACKED_HEADER_FIELDS.map((field) =>
    scoreHeaderField(field, gt[field], corrected ? corrected[field] : null),
  );
  const remainingDisagreementFields = correctedFieldScores
    .filter((f) => !f.normalizedMatch)
    .map((f) => f.field);

  const modifiedHeaderFields: string[] = [];
  if (raw && corrected) {
    for (const field of TRACKED_HEADER_FIELDS) {
      if ((raw[field] ?? '') !== (corrected[field] ?? '')) {
        modifiedHeaderFields.push(field);
      }
    }
  }
  const modifiedLineCountDelta =
    raw && corrected ? Math.abs(corrected.lineItems.length - raw.lineItems.length) : 0;

  const effectiveForValidation = corrected ?? raw;
  const validation = effectiveForValidation
    ? validateAndReconcileExtraction(doc.documentType, effectiveForValidation)
    : {
        recommendedStatus: 'exception' as DocumentStatus,
        mathVerified: false,
        extraction: { issues: [] as { code: string }[] },
      };

  return {
    docId: doc.shadowDocId,
    documentType: doc.documentType,
    category: doc.provenance.documentCategory,
    modelUsed: raw?.modelUsed ?? doc.aiUsage?.model ?? null,
    rawAiVsGroundTruth: {
      fieldScores: rawFieldScores,
      lineMetrics: rawLineMetrics,
      missingExpectedFieldsCount: rawFieldScores.filter((f) => f.missing).length,
      headerExactAccuracy:
        rawFieldScores.filter((f) => f.exactMatch).length / TRACKED_HEADER_FIELDS.length,
      headerNormalizedAccuracy:
        rawFieldScores.filter((f) => f.normalizedMatch).length / TRACKED_HEADER_FIELDS.length,
      financialHeaderAccuracy:
        finScores.filter((f) => f.normalizedMatch).length / Math.max(1, finScores.length),
    },
    correctedVsGroundTruth: {
      hasSeparateCorrection: Boolean(doc.correctedExtraction),
      remainingDisagreementFields,
      headerNormalizedAccuracyAfterCorrection:
        correctedFieldScores.filter((f) => f.normalizedMatch).length /
        TRACKED_HEADER_FIELDS.length,
    },
    rawAiVsCorrectedDisagreement: {
      modifiedHeaderFields,
      modifiedLineCountDelta,
      manualCorrectionsPerDoc: modifiedHeaderFields.length + modifiedLineCountDelta,
    },
    deterministicValidation: {
      recommendedStatus: validation.recommendedStatus,
      mathVerified: validation.mathVerified,
      issueCodes: validation.extraction.issues.map((i) => i.code),
    },
  };
}

/**
 * Executes a full Milestone 1–6 Shadow Pilot evaluation over verified documents & packets
 * without writing to production financial ledgers or authorizing autonomous posting.
 */
export function evaluateShadowPilotCorpus(params: {
  runId: string;
  organizationSlug: string;
  documents: ShadowPilotDocumentRecord[];
  unitConversions?: UnitConversionRule[];
}): ShadowPilotEvaluationRunReport {
  const { documents } = params;
  const verifiedDocs = documents.filter((d) => Boolean(d.humanGroundTruth));
  const seenHashes = new Set<string>();

  const evalDocs = verifiedDocs.map((doc) => {
    const gt = toGroundTruthAdapter(doc);
    const isDupHash = seenHashes.has(doc.sha256Hash);
    seenHashes.add(doc.sha256Hash);

    if (!doc.rawAiExtraction || doc.aiUsage?.status === 'error') {
      return evaluateFailedDocument({
        groundTruth: gt,
        errorCode: doc.aiUsage?.errorCode ?? 'EXTRACTION_MISSING',
        errorMessage: 'Shadow extraction failed or absent.',
        latencyMs: doc.aiUsage?.latencyMs ?? 0,
        attempts: doc.aiUsage?.attempts ?? 1,
        fallbackUsed: doc.aiUsage?.fallbackUsed ?? false,
      });
    }

    const validated = validateAndReconcileExtraction(doc.documentType, doc.rawAiExtraction, {
      isDuplicateHash: isDupHash,
    });
    return evaluateExtractedDocument({
      groundTruth: gt,
      rawExtraction: validated.extraction,
      recommendedStatus: validated.recommendedStatus,
      latencyMs: doc.aiUsage?.latencyMs ?? 0,
      attempts: doc.aiUsage?.attempts ?? 1,
      fallbackUsed: doc.aiUsage?.fallbackUsed ?? false,
      tokens: doc.aiUsage ?? undefined,
    });
  });

  // Group into procurement packets and run deterministic shadow matching
  const packetsMap = new Map<string, ShadowPilotDocumentRecord[]>();
  for (const doc of verifiedDocs) {
    const arr = packetsMap.get(doc.packetId) ?? [];
    arr.push(doc);
    packetsMap.set(doc.packetId, arr);
  }

  const allMatchEvals = [];
  const outcomeCounts: Partial<Record<MatchOutcome, number>> = {};

  for (const [packetId, packetDocs] of packetsMap.entries()) {
    const apDocs: DocumentRecord[] = [];
    const expectedMatches = [];

    for (const doc of packetDocs) {
      const effectiveExtraction = doc.correctedExtraction ?? doc.rawAiExtraction;
      if (!effectiveExtraction) continue;
      const validated = validateAndReconcileExtraction(doc.documentType, effectiveExtraction);

      apDocs.push({
        id: doc.shadowDocId,
        organizationId: doc.organizationSlug,
        documentType: doc.documentType,
        originalFilename: doc.originalFilename,
        mimeType: doc.mimeType,
        fileSizeBytes: doc.fileSizeBytes,
        sha256Hash: doc.sha256Hash,
        status: validated.recommendedStatus,
        uploadedByEmail: doc.humanGroundTruth?.workload.reviewerEmail ?? 'shadow@distributorap.local',
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        originalSnapshot: doc.rawAiExtraction,
        extraction: validated.extraction,
      });

      if (doc.documentType === 'invoice' && doc.humanGroundTruth?.expectedPacketOutcome) {
        const expOut = doc.humanGroundTruth.expectedPacketOutcome;
        const isExc = expOut !== 'MATCH' && expOut !== 'MATCH_WITH_TOLERANCE';
        expectedMatches.push({
          invoiceDocId: doc.shadowDocId,
          expectedOutcome: expOut,
          expectedExceptionCategories: isExc ? [expOut] : [],
          isExceptionExpected: isExc,
        });
      }
    }

    const matchResults = runOrganizationThreeWayMatches(apDocs, {
      unitConversions: params.unitConversions ?? [],
    });

    for (const m of matchResults) {
      outcomeCounts[m.outcome] = (outcomeCounts[m.outcome] ?? 0) + 1;
    }

    if (expectedMatches.length > 0) {
      allMatchEvals.push(
        ...evaluatePacketMatchResults(
          {
            packetId,
            title: packetId,
            category: 'clean_digital_pdf',
            description: 'Shadow packet',
            documents: [],
            unitConversions: params.unitConversions ?? [],
            expectedMatches,
          },
          matchResults,
        ),
      );
    }
  }

  const coreReport = compileBenchmarkRunReport({
    runId: params.runId,
    datasetVersion: 'shadow-pilot',
    mode: 'live_gemini',
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    documentsInDataset: verifiedDocs.length,
    budgetConfig: { maxApiCalls: verifiedDocs.length, maxTokens: 10_000_000, budgetStoppedEarly: false },
    documentResults: evalDocs,
    matchResults: allMatchEvals,
  });

  // Separate four-way comparisons
  const fourWayComparisons = verifiedDocs.map(compareShadowFourWay);

  // Category metrics
  const byCategoryMap = new Map<ShadowDocumentCategory, ShadowExtractionFourWayComparison[]>();
  for (const c of fourWayComparisons) {
    const arr = byCategoryMap.get(c.category) ?? [];
    arr.push(c);
    byCategoryMap.set(c.category, arr);
  }
  const byCategory: ShadowPilotCategorySummary[] = Array.from(byCategoryMap.entries()).map(
    ([category, list]) => {
      const succList = list.filter((x) =>
        verifiedDocs.find((d) => d.shadowDocId === x.docId)?.aiUsage?.status !== 'error',
      );
      const docCount = list.length;
      const denom = Math.max(1, succList.length);
      const exactAcc =
        succList.reduce((s, x) => s + x.rawAiVsGroundTruth.headerExactAccuracy, 0) / denom;
      const normAcc =
        succList.reduce((s, x) => s + x.rawAiVsGroundTruth.headerNormalizedAccuracy, 0) / denom;
      const finAcc =
        succList.reduce((s, x) => s + x.rawAiVsGroundTruth.financialHeaderAccuracy, 0) / denom;
      const expLines = succList.reduce((s, x) => s + x.rawAiVsGroundTruth.lineMetrics.expectedCount, 0);
      const extLines = succList.reduce((s, x) => s + x.rawAiVsGroundTruth.lineMetrics.extractedCount, 0);
      const matched = succList.reduce((s, x) => s + x.rawAiVsGroundTruth.lineMetrics.matchedLinesNormalized, 0);
      const missingFields = succList.reduce((s, x) => s + x.rawAiVsGroundTruth.missingExpectedFieldsCount, 0);
      const corrTotal = list.reduce((s, x) => s + x.rawAiVsCorrectedDisagreement.manualCorrectionsPerDoc, 0);

      return {
        category,
        documentCount: docCount,
        succeededCount: succList.length,
        failedCount: docCount - succList.length,
        exactHeaderAccuracy: exactAcc,
        normalizedHeaderAccuracy: normAcc,
        financialFieldAccuracy: finAcc,
        lineRecall: expLines > 0 ? matched / expLines : 0,
        linePrecision: extLines > 0 ? matched / extLines : 0,
        missingFieldRate: succList.length > 0 ? missingFields / (succList.length * TRACKED_HEADER_FIELDS.length) : 0,
        manualCorrectionsPerDoc: docCount > 0 ? corrTotal / docCount : 0,
      };
    },
  );

  // Document-type breakdown
  const byDocumentType: ShadowPilotEvaluationRunReport['byDocumentType'] = {
    invoice: { count: 0, normalizedHeaderAccuracy: 0, financialFieldAccuracy: 0 },
    purchase_order: { count: 0, normalizedHeaderAccuracy: 0, financialFieldAccuracy: 0 },
    packing_slip: { count: 0, normalizedHeaderAccuracy: 0, financialFieldAccuracy: 0 },
  };
  for (const dt of ['invoice', 'purchase_order', 'packing_slip'] as const) {
    const items = fourWayComparisons.filter((c) => c.documentType === dt);
    byDocumentType[dt] = {
      count: items.length,
      normalizedHeaderAccuracy:
        items.length > 0
          ? items.reduce((s, x) => s + x.rawAiVsGroundTruth.headerNormalizedAccuracy, 0) / items.length
          : 0,
      financialFieldAccuracy:
        items.length > 0
          ? items.reduce((s, x) => s + x.rawAiVsGroundTruth.financialHeaderAccuracy, 0) / items.length
          : 0,
    };
  }

  // Financial field accuracy map
  const financialFieldAccuracy: Record<
    string,
    { evaluated: number; exactRate: number; normalizedRate: number }
  > = {};
  for (const fa of coreReport.fieldAccuracy) {
    if (FINANCIAL_HEADER_FIELDS.has(fa.field)) {
      financialFieldAccuracy[fa.field] = {
        evaluated: fa.totalEvaluated,
        exactRate: fa.exactAccuracy,
        normalizedRate: fa.normalizedAccuracy,
      };
    }
  }

  // Human workload metrics (Milestone 5)
  const invoiceDocs = verifiedDocs.filter((d) => d.documentType === 'invoice');
  const totalCorrections = fourWayComparisons.reduce(
    (s, x) => s + x.rawAiVsCorrectedDisagreement.manualCorrectionsPerDoc,
    0,
  );
  const reviewTimes = verifiedDocs.map((d) => d.humanGroundTruth!.workload.humanReviewDurationMs);
  const excTimes = verifiedDocs
    .map((d) => d.humanGroundTruth!.workload.exceptionResolutionDurationMs)
    .filter((ms) => ms > 0);
  const clsCounts = coreReport.automationCoverage?.classificationCounts;
  const totalEval = Math.max(1, evalDocs.length);

  const workloadMetrics: ShadowPilotWorkloadMetrics = {
    documentsWithGroundTruth: verifiedDocs.length,
    invoicesEvaluated: invoiceDocs.length,
    manualCorrectionsTotal: totalCorrections,
    manualCorrectionsPerInvoice:
      invoiceDocs.length > 0 ? totalCorrections / invoiceDocs.length : 0,
    avgHumanReviewTimeMs:
      reviewTimes.length > 0
        ? Math.round(reviewTimes.reduce((a, b) => a + b, 0) / reviewTimes.length)
        : 0,
    avgExceptionResolutionTimeMs:
      excTimes.length > 0
        ? Math.round(excTimes.reduce((a, b) => a + b, 0) / excTimes.length)
        : 0,
    requiresManualVerificationRate: clsCounts
      ? clsCounts.REQUIRES_HUMAN_VERIFICATION / totalEval
      : 1,
    requiresFinancialExceptionHandlingRate: clsCounts
      ? clsCounts.REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION / totalEval
      : 0,
    eligibleForStraightThroughRate: clsCounts
      ? clsCounts.ELIGIBLE_FOR_AUTOMATED_PROCESSING / totalEval
      : 0,
    actualStraightThroughProcessingRate: 0,
    autonomousPostingEnabled: false,
    falseApprovalCount: coreReport.totals.falseAutoApprovals,
  };

  // Optional Milestone 6 model comparison if alternateModelRuns exist
  let modelComparison: ModelComparisonSummary | null = null;
  const altModels = new Set<string>();
  for (const d of verifiedDocs) {
    if (d.alternateModelRuns) {
      for (const m of Object.keys(d.alternateModelRuns)) altModels.add(m);
    }
  }
  if (altModels.size > 0) {
    const runsForCmp: { labelModel: string; report: ReturnType<typeof compileBenchmarkRunReport> }[] = [
      {
        labelModel:
          Object.keys(coreReport.modelAndApiMetrics.modelsUsed)[0] ?? 'gemini-4-hydrogen',
        report: coreReport,
      },
    ];
    for (const altModel of altModels) {
      const altDocResults = verifiedDocs
        .filter((d) => d.alternateModelRuns?.[altModel])
        .map((doc) => {
          const alt = doc.alternateModelRuns![altModel];
          const gt = toGroundTruthAdapter(doc);
          if (!alt.rawAiExtraction || alt.aiUsage?.status === 'error') {
            return evaluateFailedDocument({
              groundTruth: gt,
              errorCode: alt.aiUsage?.errorCode ?? 'ALT_MODEL_FAILED',
              errorMessage: 'Alternate model extraction failed.',
              latencyMs: alt.aiUsage?.latencyMs ?? 0,
              attempts: alt.aiUsage?.attempts ?? 1,
              fallbackUsed: false,
            });
          }
          const validated = validateAndReconcileExtraction(doc.documentType, alt.rawAiExtraction);
          return evaluateExtractedDocument({
            groundTruth: gt,
            rawExtraction: validated.extraction,
            recommendedStatus: validated.recommendedStatus,
            latencyMs: alt.aiUsage?.latencyMs ?? 0,
            attempts: alt.aiUsage?.attempts ?? 1,
            fallbackUsed: false,
            tokens: alt.aiUsage ?? undefined,
          });
        });

      const altReport = compileBenchmarkRunReport({
        runId: `${params.runId}-${altModel}`,
        datasetVersion: 'shadow-pilot',
        requestedPrimaryModel: altModel,
        mode: 'live_gemini',
        startedAt: coreReport.startedAt,
        finishedAt: coreReport.finishedAt,
        documentsInDataset: altDocResults.length,
        budgetConfig: { maxApiCalls: altDocResults.length, maxTokens: 10_000_000, budgetStoppedEarly: false },
        documentResults: altDocResults,
        matchResults: [],
      });
      runsForCmp.push({ labelModel: altModel, report: altReport });
    }
    modelComparison = buildModelComparisonSummary(runsForCmp);
  }

  const authorizedExternalDocsCount = documents.filter(
    (d) => d.provenance.sourceOrigin === 'authorized_redacted_external',
  ).length;
  const internalSandboxDocsCount = documents.filter(
    (d) => d.provenance.sourceOrigin === 'internal_sandbox_fixture',
  ).length;
  const externalOrgLabels = new Set(
    documents
      .filter((d) => d.provenance.sourceOrigin === 'authorized_redacted_external')
      .map((d) => d.provenance.participatingOrgLabel),
  );

  return {
    runId: params.runId,
    organizationSlug: params.organizationSlug,
    evalScopeNote:
      authorizedExternalDocsCount === 0
        ? 'Internal shadow-pilot sandbox verification only (0 external customer/supplier organizations ingested yet).'
        : `Shadow pilot across ${externalOrgLabels.size} participating authorized organization(s); zero autonomous posting enabled.`,
    participatingExternalOrgsCount: externalOrgLabels.size,
    authorizedExternalDocsCount,
    internalSandboxDocsCount,
    generatedAt: new Date().toISOString(),
    totals: {
      totalDocuments: documents.length,
      succeededExtractions: coreReport.totals.documentsSucceeded,
      failedExtractions: coreReport.totals.documentsFailed,
      humanVerifiedDocuments: verifiedDocs.length,
      totalInvoicesMatched: coreReport.threeWayMatchEvaluation.totalInvoicesEvaluated,
    },
    byDocumentType,
    byCategory,
    financialFieldAccuracy,
    lineItemMetrics: {
      expectedTotal: coreReport.lineItemAccuracy.totalExpectedLines,
      extractedTotal: coreReport.lineItemAccuracy.totalExtractedLines,
      precision: coreReport.lineItemAccuracy.linePrecision,
      recall: coreReport.lineItemAccuracy.lineCompletenessRecall,
    },
    fourWayComparisons,
    shadowMatching: {
      autonomousPostingEnabled: false,
      invoicesEvaluated: coreReport.threeWayMatchEvaluation.totalInvoicesEvaluated,
      overallAccuracy: coreReport.threeWayMatchEvaluation.overallMatchAccuracy,
      falseMatchOnExceptionCount: coreReport.threeWayMatchEvaluation.falseMatchOnExceptionCount,
      outcomeCounts,
      precisionRecallByOutcome: coreReport.threeWayMatchEvaluation.outcomeMetrics.map((m) => ({
        outcome: m.label as MatchOutcome,
        support: m.support,
        predicted: m.predicted,
        precision: m.precision,
        recall: m.recall,
        f1: m.f1,
      })),
    },
    confidenceCalibration:
      coreReport.confidenceCalibration ?? buildConfidenceCalibrationReport([]),
    workloadMetrics,
    costAndPerformance: {
      avgLatencyMs: coreReport.modelAndApiMetrics.avgLatencyMs,
      p50LatencyMs: coreReport.modelAndApiMetrics.p50LatencyMs,
      p95LatencyMs: coreReport.modelAndApiMetrics.p95LatencyMs,
      totalTokens: coreReport.modelAndApiMetrics.totalTokensConsumed,
      totalEstimatedCostUsd: coreReport.modelAndApiMetrics.totalEstimatedCostUsd,
      costPerSuccessfulDocUsd: coreReport.modelAndApiMetrics.costPerSuccessfulDocumentUsd,
      fallbackRate:
        documents.length > 0
          ? coreReport.modelAndApiMetrics.fallbackInvocations / documents.length
          : 0,
      failedApiRequests: coreReport.totals.documentsFailed,
    },
    modelComparison,
  };
}
