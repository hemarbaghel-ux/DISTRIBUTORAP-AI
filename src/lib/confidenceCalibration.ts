import { DocumentType } from '../types/ap.ts';

/**
 * Milestone 2 — Confidence Calibration & Overconfidence Diagnostics
 *
 * Strictly preserves raw Gemini-reported confidence values while measuring
 * empirical calibration across confidence bins, Expected Calibration Error (ECE),
 * Brier score, field categories, document types, and models.
 *
 * Non-negotiable rule: Confidence values (raw or calibrated) NEVER bypass
 * exact-decimal validation, three-way matching, or human approval requirements.
 */

export type CalibrationFieldCategory =
  | 'vendor_identity'
  | 'document_references'
  | 'dates_and_currency'
  | 'financial_totals'
  | 'line_items';

export interface ConfidenceObservation {
  docId: string;
  documentType: DocumentType;
  modelUsed: string;
  field: string;
  fieldCategory: CalibrationFieldCategory;
  /** Unaltered confidence reported by model (or doc-level evidence average when field evidence omitted) */
  rawConfidence: number;
  confidenceSource: 'field_evidence' | 'document_average' | 'default_fallback';
  expectedPresent: boolean;
  wasOmittedByModel: boolean;
  correctNormalized: boolean;
  correctExact: boolean;
}

export interface ConfidenceBinSummary {
  binLabel: string;
  lowerInclusive: number;
  upperInclusive: number;
  sampleCount: number;
  avgRawConfidence: number;
  empiricalNormalizedAccuracy: number;
  empiricalExactAccuracy: number;
  calibrationGap: number; // avgRawConfidence - empiricalNormalizedAccuracy (+ means overconfident)
  calibratedEmpiricalProbability: number;
}

export interface CalibrationSliceSummary {
  slice: string;
  sampleCount: number;
  avgRawConfidence: number;
  empiricalNormalizedAccuracy: number;
  empiricalExactAccuracy: number;
  overconfidenceGap: number;
  ece: number;
  brierScore: number;
}

export interface ConfidenceCalibrationReport {
  note: string;
  totalObservations: number;
  omittedExpectedFieldsCount: number;
  fieldEvidenceSourceCount: number;
  documentAverageSourceCount: number;
  avgRawConfidence: number | null;
  empiricalNormalizedAccuracy: number | null;
  empiricalExactAccuracy: number | null;
  overconfidenceGap: number | null;
  expectedCalibrationError: number | null;
  brierScore: number | null;
  systematicallyOverconfident: boolean;
  bins: ConfidenceBinSummary[];
  byFieldCategory: CalibrationSliceSummary[];
  byDocumentType: CalibrationSliceSummary[];
  byModel: CalibrationSliceSummary[];
}

interface BinRange {
  label: string;
  min: number;
  max: number;
  upperStrictMax: boolean;
}

const CONFIDENCE_BINS: BinRange[] = [
  { label: '0.00-0.50', min: 0.0, max: 0.5, upperStrictMax: false },
  { label: '0.50-0.70', min: 0.5, max: 0.7, upperStrictMax: false },
  { label: '0.70-0.80', min: 0.7, max: 0.8, upperStrictMax: false },
  { label: '0.80-0.90', min: 0.8, max: 0.9, upperStrictMax: false },
  { label: '0.90-0.95', min: 0.9, max: 0.95, upperStrictMax: false },
  { label: '0.95-1.00', min: 0.95, max: 1.0, upperStrictMax: true },
];

export function classifyFieldCategory(field: string): CalibrationFieldCategory {
  switch (field) {
    case 'vendorName':
    case 'vendorTaxId':
      return 'vendor_identity';
    case 'documentNumber':
    case 'poReference':
      return 'document_references';
    case 'documentDate':
    case 'dueDate':
    case 'currency':
      return 'dates_and_currency';
    case 'subtotal':
    case 'taxAmount':
    case 'shippingAmount':
    case 'discountAmount':
    case 'totalAmount':
      return 'financial_totals';
    default:
      return 'line_items';
  }
}

function clampProbability(p: number): number {
  if (!Number.isFinite(p)) return 0.5;
  return Math.max(0, Math.min(1, p));
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function inBin(p: number, bin: BinRange): boolean {
  if (bin.upperStrictMax) {
    return p >= bin.min && p <= bin.max;
  }
  return p >= bin.min && p < bin.max;
}

export function computeBins(observations: ConfidenceObservation[]): ConfidenceBinSummary[] {
  return CONFIDENCE_BINS.map((bin) => {
    const bucket = observations.filter((o) => inBin(clampProbability(o.rawConfidence), bin));
    if (bucket.length === 0) {
      return {
        binLabel: bin.label,
        lowerInclusive: bin.min,
        upperInclusive: bin.max,
        sampleCount: 0,
        avgRawConfidence: 0,
        empiricalNormalizedAccuracy: 0,
        empiricalExactAccuracy: 0,
        calibrationGap: 0,
        calibratedEmpiricalProbability: 0,
      };
    }

    const avgConf = bucket.reduce((s, o) => s + clampProbability(o.rawConfidence), 0) / bucket.length;
    const normAcc = bucket.filter((o) => o.correctNormalized).length / bucket.length;
    const exactAcc = bucket.filter((o) => o.correctExact).length / bucket.length;

    return {
      binLabel: bin.label,
      lowerInclusive: bin.min,
      upperInclusive: bin.max,
      sampleCount: bucket.length,
      avgRawConfidence: round4(avgConf),
      empiricalNormalizedAccuracy: round4(normAcc),
      empiricalExactAccuracy: round4(exactAcc),
      calibrationGap: round4(avgConf - normAcc),
      // Laplace-smoothed reliability lookup (preserved strictly separately from raw confidence)
      calibratedEmpiricalProbability: round4(
        (bucket.filter((o) => o.correctNormalized).length + 1) / (bucket.length + 2),
      ),
    };
  });
}

export function computeExpectedCalibrationError(
  observations: ConfidenceObservation[],
  bins: ConfidenceBinSummary[],
): number {
  if (observations.length === 0) return 0;
  let ece = 0;
  for (const b of bins) {
    if (b.sampleCount === 0) continue;
    ece += (b.sampleCount / observations.length) * Math.abs(b.empiricalNormalizedAccuracy - b.avgRawConfidence);
  }
  return round4(ece);
}

export function computeBrierScore(observations: ConfidenceObservation[]): number {
  if (observations.length === 0) return 0;
  let sumSq = 0;
  for (const o of observations) {
    const p = clampProbability(o.rawConfidence);
    const y = o.correctNormalized ? 1 : 0;
    sumSq += (p - y) * (p - y);
  }
  return round4(sumSq / observations.length);
}

function summarizeSlices(
  observations: ConfidenceObservation[],
  getKey: (o: ConfidenceObservation) => string,
): CalibrationSliceSummary[] {
  const groups = new Map<string, ConfidenceObservation[]>();
  for (const obs of observations) {
    const k = getKey(obs);
    const list = groups.get(k);
    if (list) list.push(obs);
    else groups.set(k, [obs]);
  }

  return Array.from(groups.entries())
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
    .map(([slice, list]) => {
      const bins = computeBins(list);
      const avgConf = list.reduce((s, o) => s + clampProbability(o.rawConfidence), 0) / list.length;
      const normAcc = list.filter((o) => o.correctNormalized).length / list.length;
      const exactAcc = list.filter((o) => o.correctExact).length / list.length;
      return {
        slice,
        sampleCount: list.length,
        avgRawConfidence: round4(avgConf),
        empiricalNormalizedAccuracy: round4(normAcc),
        empiricalExactAccuracy: round4(exactAcc),
        overconfidenceGap: round4(avgConf - normAcc),
        ece: computeExpectedCalibrationError(list, bins),
        brierScore: computeBrierScore(list),
      };
    });
}

/**
 * Post-hoc calibrated probability lookup preserving rawConfidence untouched.
 * Useful solely as an advisory telemetry signal; NEVER used for approval bypass.
 */
export function lookupCalibratedConfidence(
  rawConfidence: number,
  bins: ConfidenceBinSummary[],
): { rawConfidence: number; calibratedConfidence: number } {
  const clamped = clampProbability(rawConfidence);
  const idx = CONFIDENCE_BINS.findIndex((b) => inBin(clamped, b));
  const bin = idx >= 0 ? bins[idx] : undefined;
  if (!bin || bin.sampleCount === 0) {
    return { rawConfidence: round4(clamped), calibratedConfidence: round4(clamped) };
  }
  return {
    rawConfidence: round4(clamped),
    calibratedConfidence: bin.calibratedEmpiricalProbability,
  };
}

export function buildConfidenceCalibrationReport(
  observations: ConfidenceObservation[],
): ConfidenceCalibrationReport {
  if (observations.length === 0) {
    return {
      note: 'No field-level confidence observations available.',
      totalObservations: 0,
      omittedExpectedFieldsCount: 0,
      fieldEvidenceSourceCount: 0,
      documentAverageSourceCount: 0,
      avgRawConfidence: null,
      empiricalNormalizedAccuracy: null,
      empiricalExactAccuracy: null,
      overconfidenceGap: null,
      expectedCalibrationError: null,
      brierScore: null,
      systematicallyOverconfident: false,
      bins: computeBins([]),
      byFieldCategory: [],
      byDocumentType: [],
      byModel: [],
    };
  }

  const bins = computeBins(observations);
  const avgRawConfidence = round4(
    observations.reduce((s, o) => s + clampProbability(o.rawConfidence), 0) / observations.length,
  );
  const empiricalNormalizedAccuracy = round4(
    observations.filter((o) => o.correctNormalized).length / observations.length,
  );
  const empiricalExactAccuracy = round4(
    observations.filter((o) => o.correctExact).length / observations.length,
  );
  const overconfidenceGap = round4(avgRawConfidence - empiricalNormalizedAccuracy);
  const expectedCalibrationError = computeExpectedCalibrationError(observations, bins);
  const brierScore = computeBrierScore(observations);

  return {
    note: 'Raw Gemini self-reported confidence values are preserved unaltered. Average document confidence excludes omitted/null fields that failed extraction unless scored at the field level; calibrated values are empirical reliability estimates and NEVER bypass human approval or deterministic validation.',
    totalObservations: observations.length,
    omittedExpectedFieldsCount: observations.filter((o) => o.wasOmittedByModel).length,
    fieldEvidenceSourceCount: observations.filter((o) => o.confidenceSource === 'field_evidence').length,
    documentAverageSourceCount: observations.filter((o) => o.confidenceSource === 'document_average').length,
    avgRawConfidence,
    empiricalNormalizedAccuracy,
    empiricalExactAccuracy,
    overconfidenceGap,
    expectedCalibrationError,
    brierScore,
    systematicallyOverconfident: overconfidenceGap > 0.05,
    bins,
    byFieldCategory: summarizeSlices(observations, (o) => o.fieldCategory),
    byDocumentType: summarizeSlices(observations, (o) => o.documentType),
    byModel: summarizeSlices(observations, (o) => o.modelUsed),
  };
}
