import { ShadowPilotEvaluationRunReport } from './shadowPilot.ts';

/**
 * Phase 4.5 — Controlled Customer Pilot Activation Domain Engine
 *
 * Covers:
 *  - Milestone 1: Wholesale Distributor Discovery & Baseline Profile
 *  - Milestone 2: Design Partner 10-Point Onboarding & Authorization Gate
 *  - Milestone 5: Customer ROI Reporting (strictly derived from customer-supplied baselines)
 *  - Milestone 6: Pilot Acceptance Scorecard (strictly non-posting)
 */

export type WholesaleVertical =
  | 'hvac'
  | 'electrical'
  | 'plumbing'
  | 'industrial_supplies'
  | 'multi_line_mro';

export interface CustomerDiscoveryBaseline {
  partnerSlug: string;
  companyAlias: string;
  vertical: WholesaleVertical;
  monthlyInvoiceVolume: number;
  activeSupplierCount: number;
  erpOrAccountingSystem: string;
  /** Customer-provided baseline AP processing cost per invoice (USD); null if unknown */
  baselineCostPerInvoiceUsd: number | null;
  /** Customer-provided baseline manual processing time per invoice (minutes); null if unknown */
  baselineMinutesPerInvoice: number | null;
  /** Fully loaded AP specialist hourly rate supplied by customer (USD); null if unknown */
  apReviewerHourlyRateUsd: number | null;
  baselineExceptionFrequencyRate: number | null;
  skuAndUomChallenges: string[];
  existingApprovalControls: string[];
  notes?: string;
}

export interface OnboardingChecklistItems {
  organizationConfigured: boolean;
  authorizedAdminsAssigned: boolean;
  employeeRolesMapped: boolean;
  apWorkflowDocumented: boolean;
  supplierFormatsInventoried: boolean;
  dataAccessPermissionsVerified: boolean;
  dpaExecutedByAuthorizedRepresentative: boolean;
  redactionRequirementsAttested: boolean;
  retentionPolicyConfigured: boolean;
  evaluationScopeSignedOff: boolean;
}

export interface DesignPartnerOnboardingRecord {
  partnerSlug: string;
  status: 'discovery' | 'onboarding_in_progress' | 'ready_for_shadow_pilot' | 'active_shadow_pilot';
  authorizedCustomerRepresentative: string;
  customerRepTitle: string;
  customerAdminEmails: string[];
  dpaReference: string | null;
  dpaExecutedAt: string | null;
  retentionDays: number;
  acceptanceTargets: PilotAcceptanceCriteria;
  checklist: OnboardingChecklistItems;
  discovery: CustomerDiscoveryBaseline | null;
  incidentResponseContact?: string | null;
  backupRestoreVerifiedAt?: string | null;
  monitoringConfigured?: boolean;
  securityControlsVerified?: boolean;
  updatedAt: string;
}

export interface ExternalPilotReadinessInput {
  organizationAuthorized: boolean;
  onboarding: DesignPartnerOnboardingRecord | null;
  storageProvider: 'gcs' | 'local_dev';
  storageHealthy: boolean;
  approvedCloudSqlBackend: boolean;
  databaseHealthy: boolean;
  forceRlsVerified: boolean;
  backupRestoreVerifiedAt?: string | null;
  monitoringConfigured: boolean;
  incidentResponseContact?: string | null;
  humanReviewWorkflowEnabled: boolean;
  autonomousPostingDisabled: boolean;
}

export interface ExternalPilotReadinessAssessment {
  readyForExternalIntake: boolean;
  evaluatedAt: string;
  autonomousPostingDisabled: boolean;
  blockingReasons: string[];
  gates: {
    gate: string;
    passed: boolean;
    detail: string;
  }[];
}

export interface PilotAcceptanceCriteria {
  minExtractionNormalizedAccuracy: number; // e.g. 0.95
  minFinancialReconciliationRate: number; // e.g. 0.98
  minMatchClassificationAccuracy: number; // e.g. 0.95
  minAutomationEligibilityRate: number; // e.g. 0.50
  maxFalseApprovalsAllowed: 0; // Non-negotiable 0
  requireHumanVerificationOnAllInvoices: true;
  autonomousPostingDisabled: true;
}

export const DEFAULT_PILOT_ACCEPTANCE_CRITERIA: PilotAcceptanceCriteria = {
  minExtractionNormalizedAccuracy: 0.95,
  minFinancialReconciliationRate: 0.98,
  minMatchClassificationAccuracy: 0.95,
  minAutomationEligibilityRate: 0.5,
  maxFalseApprovalsAllowed: 0,
  requireHumanVerificationOnAllInvoices: true,
  autonomousPostingDisabled: true,
};

export interface CustomerPilotRoiReport {
  partnerSlug: string;
  runId: string;
  generatedAt: string;
  roiStatus: 'computed_from_customer_baseline' | 'pending_customer_baseline_or_documents';
  baselineSourceNote: string;
  documentsProcessed: number;
  invoicesEvaluated: number;
  invoiceExtractionAccuracy: number;
  lineItemPrecision: number;
  lineItemRecall: number;
  matchingOverallAccuracy: number;
  discrepanciesDetectedCount: number;
  humanCorrectionsPerInvoice: number;
  avgReviewDurationMs: number;
  avgExceptionResolutionDurationMs: number;
  aiApiCostTotalUsd: number;
  aiApiCostPerProcessedDocUsd: number | null;
  /** Null unless both customer-provided baseline timing/cost and processed invoices exist */
  estimatedMinutesSavedPerInvoice: number | null;
  estimatedMonthlyHoursSavedAtVolume: number | null;
  estimatedMonthlyGrossSavingsUsd: number | null;
  estimatedMonthlyAiCostUsd: number | null;
  estimatedMonthlyNetSavingsUsd: number | null;
  remainingLimitations: string[];
}

export interface PilotAcceptanceEvaluation {
  partnerSlug: string;
  runId: string;
  status: 'accepted_for_shadow_graduation_review' | 'criteria_not_met' | 'pending_customer_documents';
  autonomousPostingEnabled: false;
  metrics: {
    successfulExtractionRate: number;
    correctReconciliationRate: number;
    correctMatchClassificationRate: number;
    humanReviewedVerificationRate: number;
    automationEligibilityRate: number;
    actualAutonomousProcessingRate: 0;
    falseApprovalCount: number;
  };
  checks: {
    criterion: string;
    target: string;
    observed: string;
    passed: boolean;
  }[];
}

export function validateDesignPartnerOnboarding(record: DesignPartnerOnboardingRecord): {
  readyForIntake: boolean;
  missingSteps: string[];
} {
  const c = record.checklist;
  const missingSteps: string[] = [];

  if (!c.organizationConfigured) missingSteps.push('Organization setup');
  if (!c.authorizedAdminsAssigned || record.customerAdminEmails.length === 0) {
    missingSteps.push('Authorized customer administrators');
  }
  if (!c.employeeRolesMapped) missingSteps.push('Employee RBAC roles');
  if (!c.apWorkflowDocumented) missingSteps.push('Current AP workflow documentation');
  if (!c.supplierFormatsInventoried) missingSteps.push('Supplier document formats inventory');
  if (!c.dataAccessPermissionsVerified) missingSteps.push('Data access permissions verification');
  if (
    !c.dpaExecutedByAuthorizedRepresentative ||
    !record.dpaReference ||
    !record.authorizedCustomerRepresentative.trim()
  ) {
    missingSteps.push('Executed Data-Processing Agreement by authorized customer representative');
  }
  if (!c.redactionRequirementsAttested) missingSteps.push('Redaction requirements attestation');
  if (!c.retentionPolicyConfigured || record.retentionDays < 1) {
    missingSteps.push('Document retention configuration');
  }
  if (!c.evaluationScopeSignedOff) missingSteps.push('Pilot evaluation scope & acceptance sign-off');
  if (!record.discovery) missingSteps.push('Customer discovery baseline');

  return {
    readyForIntake: missingSteps.length === 0,
    missingSteps,
  };
}

export function assertPartnerReadyForShadowIntake(record: DesignPartnerOnboardingRecord): void {
  const res = validateDesignPartnerOnboarding(record);
  if (!res.readyForIntake) {
    throw new Error(
      `PILOT_ONBOARDING_INCOMPLETE: Partner "${record.partnerSlug}" cannot ingest documents until missing prerequisites are completed: ${res.missingSteps.join(', ')}.`,
    );
  }
}

/**
 * Workstream E — Server-Enforced External Design-Partner Readiness Gate.
 * Blocks `authorized_redacted_external` intake unless all 13 organization, legal,
 * storage, Cloud SQL, backup, security, monitoring, and human-control gates pass.
 */
export function evaluateExternalPilotReadiness(
  input: ExternalPilotReadinessInput,
): ExternalPilotReadinessAssessment {
  const ob = input.onboarding;
  const onboardingValidation = ob ? validateDesignPartnerOnboarding(ob) : null;
  const effectiveBackupVerifiedAt =
    input.backupRestoreVerifiedAt ?? ob?.backupRestoreVerifiedAt ?? null;
  const effectiveIncidentContact =
    (input.incidentResponseContact ?? ob?.incidentResponseContact ?? '').trim() || null;
  const effectiveMonitoring = input.monitoringConfigured || Boolean(ob?.monitoringConfigured);

  const gates: ExternalPilotReadinessAssessment['gates'] = [
    {
      gate: 'organization_authorization',
      passed: input.organizationAuthorized,
      detail: input.organizationAuthorized
        ? 'Organization RBAC & tenant membership verified'
        : 'Organization authorization not verified',
    },
    {
      gate: 'partner_onboarding_approved',
      passed:
        Boolean(ob) &&
        Boolean(onboardingValidation?.readyForIntake) &&
        (ob?.status === 'ready_for_shadow_pilot' || ob?.status === 'active_shadow_pilot'),
      detail: !ob
        ? 'Partner onboarding record missing'
        : !onboardingValidation?.readyForIntake
          ? `Incomplete checklist: ${onboardingValidation?.missingSteps.join(', ')}`
          : ob.status === 'ready_for_shadow_pilot' || ob.status === 'active_shadow_pilot'
            ? `Onboarding approved (${ob.status})`
            : `Partner status "${ob.status}" is not approved for active external intake`,
    },
    {
      gate: 'dpa_executed',
      passed:
        Boolean(ob?.checklist.dpaExecutedByAuthorizedRepresentative) &&
        Boolean(ob?.dpaReference?.trim()) &&
        Boolean(ob?.dpaExecutedAt),
      detail:
        ob?.dpaReference && ob?.dpaExecutedAt
          ? `DPA ${ob.dpaReference} executed at ${ob.dpaExecutedAt}`
          : 'Executed DPA reference and dpaExecutedAt timestamp are required',
    },
    {
      gate: 'redaction_policy_configured',
      passed: Boolean(ob?.checklist.redactionRequirementsAttested),
      detail: ob?.checklist.redactionRequirementsAttested
        ? 'Redaction requirements attested'
        : 'Document redaction policy attestation missing',
    },
    {
      gate: 'retention_policy_configured',
      passed: Boolean(ob?.checklist.retentionPolicyConfigured) && Boolean(ob && ob.retentionDays >= 1),
      detail: ob?.retentionDays
        ? `Retention configured (${ob.retentionDays} days)`
        : 'Retention policy missing',
    },
    {
      gate: 'production_gcs_storage',
      passed: input.storageProvider === 'gcs' && input.storageHealthy,
      detail:
        input.storageProvider === 'gcs'
          ? input.storageHealthy
            ? 'Private GCS storage verified'
            : 'GCS storage backend health check failed'
          : 'Storage provider is local_dev; production private GCS required',
    },
    {
      gate: 'approved_cloud_sql_backend',
      passed: input.approvedCloudSqlBackend && input.databaseHealthy,
      detail: input.approvedCloudSqlBackend
        ? input.databaseHealthy
          ? 'Approved Cloud SQL PostgreSQL backend healthy'
          : 'Approved Cloud SQL database health check failed'
        : 'Database not confirmed as approved production Cloud SQL (APPROVED_CLOUD_SQL_BACKEND!=true)',
    },
    {
      gate: 'backup_and_restore_verified',
      passed: Boolean(effectiveBackupVerifiedAt),
      detail: effectiveBackupVerifiedAt
        ? `Backup & restore verified at ${effectiveBackupVerifiedAt}`
        : 'Backup and restore verification timestamp not recorded (SHADOW_BACKUP_VERIFIED_AT)',
    },
    {
      gate: 'security_controls_verified',
      passed: input.forceRlsVerified && Boolean(ob?.checklist.dataAccessPermissionsVerified),
      detail:
        input.forceRlsVerified && ob?.checklist.dataAccessPermissionsVerified
          ? 'PostgreSQL FORCE RLS & tenant access controls verified'
          : 'Security controls / FORCE RLS verification incomplete',
    },
    {
      gate: 'monitoring_configured',
      passed: effectiveMonitoring,
      detail: effectiveMonitoring
        ? 'Structured logging, metrics, and alert rules configured'
        : 'Production monitoring not confirmed (SHADOW_MONITORING_CONFIGURED!=true)',
    },
    {
      gate: 'incident_response_contact_recorded',
      passed: Boolean(effectiveIncidentContact),
      detail: effectiveIncidentContact
        ? `Incident contact recorded (${effectiveIncidentContact})`
        : 'Incident response contact not recorded (INCIDENT_RESPONSE_CONTACT)',
    },
    {
      gate: 'human_review_workflow_enabled',
      passed: input.humanReviewWorkflowEnabled,
      detail: input.humanReviewWorkflowEnabled
        ? 'Mandatory human review & ground-truth workflow enabled'
        : 'Human review workflow disabled',
    },
    {
      gate: 'autonomous_posting_disabled',
      passed: input.autonomousPostingDisabled === true,
      detail: input.autonomousPostingDisabled
        ? 'Autonomous financial posting permanently disabled'
        : 'Autonomous posting must remain strictly disabled',
    },
  ];

  const blockingReasons = gates.filter((g) => !g.passed).map((g) => `${g.gate}: ${g.detail}`);
  return {
    readyForExternalIntake: blockingReasons.length === 0,
    evaluatedAt: new Date().toISOString(),
    autonomousPostingDisabled: input.autonomousPostingDisabled,
    blockingReasons,
    gates,
  };
}

export function assertExternalPilotReady(input: ExternalPilotReadinessInput): void {
  const assessment = evaluateExternalPilotReadiness(input);
  if (!assessment.readyForExternalIntake) {
    throw new Error(
      `EXTERNAL_PILOT_READINESS_BLOCKED: External customer intake blocked until readiness gates pass (${assessment.blockingReasons.join('; ')}).`,
    );
  }
}

export function computeCustomerPilotRoiReport(params: {
  partner: DesignPartnerOnboardingRecord;
  shadowReport: ShadowPilotEvaluationRunReport;
  remainingLimitations?: string[];
}): CustomerPilotRoiReport {
  const { partner, shadowReport } = params;
  const baseline = partner.discovery;
  const invCount = shadowReport.workloadMetrics.invoicesEvaluated;
  const docCount = shadowReport.totals.totalDocuments;
  const hasRealAuthorizedDocs = shadowReport.authorizedExternalDocsCount > 0;

  const invTypeStats = shadowReport.byDocumentType.invoice;
  const discrepanciesDetectedCount = Object.entries(shadowReport.shadowMatching.outcomeCounts)
    .filter(([k]) => k !== 'MATCH' && k !== 'MATCH_WITH_TOLERANCE')
    .reduce((sum, [, v]) => sum + (v ?? 0), 0);

  const canComputeSavings =
    Boolean(baseline) &&
    invCount > 0 &&
    baseline!.baselineMinutesPerInvoice !== null &&
    baseline!.baselineMinutesPerInvoice > 0 &&
    (baseline!.baselineCostPerInvoiceUsd !== null || baseline!.apReviewerHourlyRateUsd !== null);

  let estimatedMinutesSavedPerInvoice: number | null = null;
  let estimatedMonthlyHoursSavedAtVolume: number | null = null;
  let estimatedMonthlyGrossSavingsUsd: number | null = null;
  let estimatedMonthlyAiCostUsd: number | null = null;
  let estimatedMonthlyNetSavingsUsd: number | null = null;

  if (canComputeSavings && baseline) {
    const observedMinutesPerInvoice =
      (shadowReport.workloadMetrics.avgHumanReviewTimeMs +
        shadowReport.workloadMetrics.avgExceptionResolutionTimeMs *
          shadowReport.workloadMetrics.requiresFinancialExceptionHandlingRate) /
      60_000;

    const minSaved = Math.max(0, baseline.baselineMinutesPerInvoice! - observedMinutesPerInvoice);
    estimatedMinutesSavedPerInvoice = Math.round(minSaved * 100) / 100;

    const monthlyHoursSaved = (minSaved * baseline.monthlyInvoiceVolume) / 60;
    estimatedMonthlyHoursSavedAtVolume = Math.round(monthlyHoursSaved * 100) / 100;

    let monthlyGrossSavings = 0;
    if (baseline.apReviewerHourlyRateUsd !== null && baseline.apReviewerHourlyRateUsd > 0) {
      monthlyGrossSavings = monthlyHoursSaved * baseline.apReviewerHourlyRateUsd;
    } else if (baseline.baselineCostPerInvoiceUsd !== null && baseline.baselineMinutesPerInvoice! > 0) {
      const shareSaved = minSaved / baseline.baselineMinutesPerInvoice!;
      monthlyGrossSavings =
        shareSaved * baseline.baselineCostPerInvoiceUsd * baseline.monthlyInvoiceVolume;
    }
    estimatedMonthlyGrossSavingsUsd = Math.round(monthlyGrossSavings * 100) / 100;

    const costPerDoc = shadowReport.costAndPerformance.costPerSuccessfulDocUsd ?? 0;
    // Assume ~3 documents (PO + GR + Invoice) per monthly invoice packet
    const estMonthlyAi = costPerDoc * baseline.monthlyInvoiceVolume * 3;
    estimatedMonthlyAiCostUsd = Math.round(estMonthlyAi * 100) / 100;
    estimatedMonthlyNetSavingsUsd =
      Math.round((estimatedMonthlyGrossSavingsUsd - estimatedMonthlyAiCostUsd) * 100) / 100;
  }

  return {
    partnerSlug: partner.partnerSlug,
    runId: shadowReport.runId,
    generatedAt: new Date().toISOString(),
    roiStatus:
      canComputeSavings && hasRealAuthorizedDocs
        ? 'computed_from_customer_baseline'
        : 'pending_customer_baseline_or_documents',
    baselineSourceNote: hasRealAuthorizedDocs
      ? 'Computed strictly from customer-supplied discovery baseline and observed shadow-pilot telemetry.'
      : 'Zero authorized external customer documents evaluated yet; no customer savings claimed.',
    documentsProcessed: docCount,
    invoicesEvaluated: invCount,
    invoiceExtractionAccuracy: invTypeStats.normalizedHeaderAccuracy,
    lineItemPrecision: shadowReport.lineItemMetrics.precision,
    lineItemRecall: shadowReport.lineItemMetrics.recall,
    matchingOverallAccuracy: shadowReport.shadowMatching.overallAccuracy,
    discrepanciesDetectedCount,
    humanCorrectionsPerInvoice: shadowReport.workloadMetrics.manualCorrectionsPerInvoice,
    avgReviewDurationMs: shadowReport.workloadMetrics.avgHumanReviewTimeMs,
    avgExceptionResolutionDurationMs: shadowReport.workloadMetrics.avgExceptionResolutionTimeMs,
    aiApiCostTotalUsd: shadowReport.costAndPerformance.totalEstimatedCostUsd,
    aiApiCostPerProcessedDocUsd: shadowReport.costAndPerformance.costPerSuccessfulDocUsd,
    estimatedMinutesSavedPerInvoice,
    estimatedMonthlyHoursSavedAtVolume,
    estimatedMonthlyGrossSavingsUsd,
    estimatedMonthlyAiCostUsd,
    estimatedMonthlyNetSavingsUsd,
    remainingLimitations: params.remainingLimitations ?? [
      'Shadow pilot executes read-only recommendation matching with autonomous ERP/accounting posting disabled.',
      'Real-world customer ROI requires customer-verified baseline AP metrics and multi-week redacted supplier packet volume.',
    ],
  };
}

export function evaluatePilotAcceptance(params: {
  partner: DesignPartnerOnboardingRecord;
  shadowReport: ShadowPilotEvaluationRunReport;
}): PilotAcceptanceEvaluation {
  const { partner, shadowReport } = params;
  const criteria = partner.acceptanceTargets;

  const totalDocs = Math.max(1, shadowReport.totals.totalDocuments);
  const successfulExtractionRate =
    shadowReport.totals.totalDocuments > 0
      ? shadowReport.totals.succeededExtractions / totalDocs
      : 0;

  const reconciledCount = shadowReport.fourWayComparisons.filter(
    (c) => c.deterministicValidation.mathVerified,
  ).length;
  const correctReconciliationRate =
    shadowReport.fourWayComparisons.length > 0
      ? reconciledCount / shadowReport.fourWayComparisons.length
      : 0;

  const avgNormHeader =
    shadowReport.fourWayComparisons.length > 0
      ? shadowReport.fourWayComparisons.reduce(
          (s, c) => s + c.rawAiVsGroundTruth.headerNormalizedAccuracy,
          0,
        ) / shadowReport.fourWayComparisons.length
      : 0;

  const correctMatchClassificationRate = shadowReport.shadowMatching.overallAccuracy;
  const automationEligibilityRate = shadowReport.workloadMetrics.eligibleForStraightThroughRate;
  const falseApprovalCount = shadowReport.workloadMetrics.falseApprovalCount;
  const humanReviewedVerificationRate =
    shadowReport.totals.humanVerifiedDocuments / Math.max(1, shadowReport.totals.totalDocuments);

  const checks = [
    {
      criterion: 'Normalized Extraction Accuracy',
      target: `>= ${(criteria.minExtractionNormalizedAccuracy * 100).toFixed(1)}%`,
      observed: `${(avgNormHeader * 100).toFixed(1)}%`,
      passed: avgNormHeader >= criteria.minExtractionNormalizedAccuracy,
    },
    {
      criterion: 'Deterministic Financial Reconciliation Rate',
      target: `>= ${(criteria.minFinancialReconciliationRate * 100).toFixed(1)}%`,
      observed: `${(correctReconciliationRate * 100).toFixed(1)}%`,
      passed: correctReconciliationRate >= criteria.minFinancialReconciliationRate,
    },
    {
      criterion: 'Three-Way Match Classification Accuracy',
      target: `>= ${(criteria.minMatchClassificationAccuracy * 100).toFixed(1)}%`,
      observed: `${(correctMatchClassificationRate * 100).toFixed(1)}%`,
      passed: correctMatchClassificationRate >= criteria.minMatchClassificationAccuracy,
    },
    {
      criterion: 'Automation Eligibility Rate (Non-Posting Candidate %)',
      target: `>= ${(criteria.minAutomationEligibilityRate * 100).toFixed(1)}%`,
      observed: `${(automationEligibilityRate * 100).toFixed(1)}%`,
      passed: automationEligibilityRate >= criteria.minAutomationEligibilityRate,
    },
    {
      criterion: 'False Automatic Approval Count',
      target: '=== 0',
      observed: String(falseApprovalCount),
      passed: falseApprovalCount === 0,
    },
  ];

  const hasExternalDocs = shadowReport.authorizedExternalDocsCount > 0;
  const allPassed = checks.every((c) => c.passed);

  return {
    partnerSlug: partner.partnerSlug,
    runId: shadowReport.runId,
    status: !hasExternalDocs
      ? 'pending_customer_documents'
      : allPassed
        ? 'accepted_for_shadow_graduation_review'
        : 'criteria_not_met',
    autonomousPostingEnabled: false,
    metrics: {
      successfulExtractionRate,
      correctReconciliationRate,
      correctMatchClassificationRate,
      humanReviewedVerificationRate,
      automationEligibilityRate,
      actualAutonomousProcessingRate: 0,
      falseApprovalCount,
    },
    checks,
  };
}
