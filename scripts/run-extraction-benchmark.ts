import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BenchmarkDatasetManifest,
  BenchmarkPacketSpec,
  BenchmarkRunReport,
  compileBenchmarkRunReport,
  DocumentEvaluationResult,
  evaluateExtractedDocument,
  evaluateFailedDocument,
  evaluatePacketMatchResults,
  GroundTruthDocument,
  MatchEvaluationResult,
} from '../src/lib/benchmarkEvaluator.ts';
import { validateAndReconcileExtraction } from '../src/lib/extractionValidator.ts';
import { runOrganizationThreeWayMatches } from '../src/lib/threeWayMatch.ts';
import { scanUploadedDocumentSecurity } from '../src/server/documentSecurity.ts';
import {
  classifyGeminiError,
  extractStructuredDocument,
  PRIMARY_EXTRACTION_MODEL,
} from '../src/server/geminiService.ts';
import { DocumentRecord, DocumentStatus, ExtractionRecord } from '../src/types/ap.ts';

interface CliArgs {
  datasetVersion: string;
  mode: 'live' | 'simulate';
  subset: 'representative' | 'all' | 'model-comparison';
  planFile: string | null;
  packetsFilter: string[] | null;
  docsFilter: string[] | null;
  maxApiCalls: number;
  maxTokens: number;
  batchDelayMs: number;
  modelOverride: string | undefined;
  fallbackModel: string | null | undefined;
  resume: boolean;
  retryFailed: boolean;
  stopOnQuota: boolean;
  runId: string;
}

function parseArgs(argv: string[]): CliArgs {
  const map = new Map<string, string>();
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        map.set(arg.slice(2, eq), arg.slice(eq + 1));
      } else {
        map.set(arg.slice(2), 'true');
      }
    }
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const rawDataset = (map.get('dataset') ?? '1.0.0').replace(/^v/i, '');
  const mode = map.get('mode') === 'simulate' ? 'simulate' : 'live';
  const subsetRaw = map.get('subset');
  const subset =
    subsetRaw === 'all'
      ? 'all'
      : subsetRaw === 'model-comparison'
        ? 'model-comparison'
        : 'representative';
  const packetsRaw = map.get('packets');
  const docsRaw = map.get('docs');
  const maxApiCalls = Number(
    map.get('max-api-calls') ?? map.get('limit') ?? (subset === 'representative' ? '9' : '150'),
  );
  const maxTokens = Number(map.get('max-tokens') ?? '2000000');
  const batchDelayMs = Number(map.get('batch-delay-ms') ?? '250');
  const fbRaw = map.get('fallback-model');
  const fallbackModel = fbRaw === 'none' ? null : fbRaw;
  const modelRaw = map.get('model')?.trim();

  return {
    datasetVersion: rawDataset,
    mode,
    subset,
    planFile: map.get('plan') ?? null,
    packetsFilter: packetsRaw ? packetsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null,
    docsFilter: docsRaw ? docsRaw.split(',').map((s) => s.trim()).filter(Boolean) : null,
    maxApiCalls: Number.isFinite(maxApiCalls) && maxApiCalls >= 0 ? Math.floor(maxApiCalls) : 9,
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 2_000_000,
    batchDelayMs: Number.isFinite(batchDelayMs) && batchDelayMs >= 0 ? Math.floor(batchDelayMs) : 250,
    modelOverride: modelRaw || undefined,
    fallbackModel,
    resume: map.get('resume') === 'true',
    retryFailed: map.get('retry-failed') === 'true',
    stopOnQuota: map.get('stop-on-quota') === 'true',
    runId: map.get('run-id') ?? `run-${mode}-${ts}`,
  };
}

function groundTruthToRawExtraction(gt: GroundTruthDocument): ExtractionRecord {
  const exp = gt.expectedExtraction;
  return {
    modelUsed: 'ground-truth-simulator',
    vendorName: exp.vendorName,
    vendorTaxId: exp.vendorTaxId,
    vendorAddress: null,
    documentNumber: exp.documentNumber,
    poReference: exp.poReference,
    documentDate: exp.documentDate,
    dueDate: exp.dueDate,
    currency: exp.currency,
    subtotal: exp.subtotal,
    taxAmount: exp.taxAmount,
    shippingAmount: exp.shippingAmount,
    discountAmount: exp.discountAmount,
    totalAmount: exp.totalAmount,
    fieldEvidence: {},
    issues: [],
    mathVerified: gt.expectedMathVerified,
    lineItems: exp.lineItems.map((l, idx) => ({
      id: `${gt.docId}-li-${idx + 1}`,
      lineNumber: l.lineNumber,
      vendorSku: l.vendorSku,
      normalizedSku: l.normalizedSku,
      description: l.description,
      quantity: l.quantity,
      rawUom: l.rawUom,
      normalizedUom: l.normalizedUom,
      unitPrice: l.unitPrice,
      lineTotal: l.lineTotal,
      evidence: { rawExcerpt: `${l.vendorSku} ${l.description}`, pageNumber: 1, confidence: 1.0 },
      mathStatus: 'exact',
      mathDelta: '0.00',
    })),
  };
}

function buildDocumentRecord(
  gt: GroundTruthDocument,
  extraction: ExtractionRecord,
  status: DocumentStatus,
  byteLength: number,
): DocumentRecord {
  const now = new Date().toISOString();
  return {
    id: gt.docId,
    organizationId: 'benchmark-isolated-org',
    documentType: gt.documentType,
    originalFilename: path.basename(gt.relativeArtifactPath),
    mimeType: gt.mimeType,
    fileSizeBytes: byteLength,
    sha256Hash: gt.sha256Hash,
    status,
    processingStatus: 'completed',
    uploadedByEmail: 'benchmark-runner@distributorap.local',
    createdAt: now,
    updatedAt: now,
    originalSnapshot: extraction,
    extraction,
  };
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const datasetDir = path.resolve(process.cwd(), 'benchmarks', 'datasets', `v${args.datasetVersion}`);
  const manifestPath = path.join(datasetDir, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as BenchmarkDatasetManifest;
  const evalSplit: 'dev' | 'heldout' = args.datasetVersion.includes('heldout') ? 'heldout' : 'dev';

  let allowedDocIds: Set<string> | null = null;
  if (args.docsFilter && args.docsFilter.length > 0) {
    allowedDocIds = new Set(args.docsFilter);
  } else if (args.planFile) {
    const planRaw = JSON.parse(await fs.readFile(path.join(datasetDir, args.planFile), 'utf8')) as {
      planDocIds?: string[];
      modelComparisonDocIds?: string[];
    };
    const ids =
      args.subset === 'model-comparison'
        ? (planRaw.modelComparisonDocIds ?? [])
        : (planRaw.planDocIds ?? []);
    allowedDocIds = new Set(ids);
  }

  let selectedPackets: BenchmarkPacketSpec[] = manifest.packets;
  if (args.packetsFilter && args.packetsFilter.length > 0) {
    const wanted = new Set(args.packetsFilter);
    selectedPackets = manifest.packets.filter((p) => wanted.has(p.packetId));
  } else if (allowedDocIds) {
    selectedPackets = manifest.packets.filter((p) => p.documents.some((d) => allowedDocIds!.has(d.docId)));
  } else if (args.subset === 'representative' && args.mode === 'live') {
    const reps = manifest.packets.filter((p) => p.representativeForLiveSubset);
    if (reps.length > 0) {
      selectedPackets = reps;
    }
  }

  const runsDir = path.resolve(process.cwd(), 'benchmarks', 'runs');
  await fs.mkdir(runsDir, { recursive: true });
  const runFilePath = path.join(runsDir, `${args.runId}.json`);

  const existingDocResults = new Map<string, DocumentEvaluationResult>();
  let startedAt = new Date().toISOString();

  if (args.resume) {
    const prevRaw = await fs.readFile(runFilePath, 'utf8').catch(() => null);
    if (prevRaw) {
      const prev = JSON.parse(prevRaw) as BenchmarkRunReport;
      startedAt = prev.startedAt;
      for (const r of prev.documentResults) {
        if (r.apiSucceeded || !args.retryFailed) {
          existingDocResults.set(r.docId, r);
        }
      }
    }
  }

  const seenHashes = new Set<string>();
  let apiCallsUsed = 0;
  let tokensUsed = 0;
  let budgetStoppedEarly = false;
  let processedSinceSave = 0;

  const selectedDocIdsCount = selectedPackets.reduce(
    (sum, p) => sum + p.documents.filter((d) => !allowedDocIds || allowedDocIds.has(d.docId)).length,
    0,
  );
  const totalScopeDocs =
    args.subset === 'all' && !allowedDocIds ? manifest.totalDocuments : selectedDocIdsCount;

  const persistSnapshot = async () => {
    const docResultsArr = Array.from(existingDocResults.values());
    const matchResults: MatchEvaluationResult[] = [];

    for (const packet of selectedPackets) {
      const packetGtDocs = packet.documents;
      const packetReady = packetGtDocs.every((gt) => existingDocResults.get(gt.docId)?.apiSucceeded);
      if (!packetReady) continue;

      const recs: DocumentRecord[] = [];
      for (const gt of packetGtDocs) {
        const res = existingDocResults.get(gt.docId)!;
        if (!res.rawAiExtraction || !res.recommendedStatus) continue;
        const bufStat = await fs.stat(path.join(datasetDir, gt.relativeArtifactPath));
        recs.push(buildDocumentRecord(gt, res.rawAiExtraction, res.recommendedStatus, bufStat.size));
      }
      if (recs.length === packetGtDocs.length) {
        const actualMatches = runOrganizationThreeWayMatches(recs, {
          unitConversions: packet.unitConversions,
        });
        matchResults.push(...evaluatePacketMatchResults(packet, actualMatches));
      }
    }

    const report = compileBenchmarkRunReport({
      runId: args.runId,
      datasetVersion: manifest.datasetVersion,
      evalSplit,
      requestedPrimaryModel: args.modelOverride ?? PRIMARY_EXTRACTION_MODEL,
      mode: args.mode === 'simulate' ? 'ground_truth_simulation' : 'live_gemini',
      startedAt,
      finishedAt: new Date().toISOString(),
      documentsInDataset: totalScopeDocs,
      budgetConfig: {
        maxApiCalls: args.maxApiCalls,
        maxTokens: args.maxTokens,
        budgetStoppedEarly,
      },
      documentResults: docResultsArr,
      matchResults,
    });

    await fs.writeFile(runFilePath, JSON.stringify(report, null, 2), 'utf8');
    return report;
  };

  for (const packet of selectedPackets) {
    for (const gtDoc of packet.documents) {
      if (allowedDocIds && !allowedDocIds.has(gtDoc.docId)) {
        continue;
      }

      const alreadyHashSeen = seenHashes.has(gtDoc.sha256Hash);
      seenHashes.add(gtDoc.sha256Hash);

      if (existingDocResults.has(gtDoc.docId)) {
        continue;
      }

      if (args.mode === 'live') {
        if (apiCallsUsed >= args.maxApiCalls || tokensUsed >= args.maxTokens) {
          budgetStoppedEarly = true;
          break;
        }
      }

      const artifactAbsPath = path.join(datasetDir, gtDoc.relativeArtifactPath);
      const buffer = await fs.readFile(artifactAbsPath);
      const scan = scanUploadedDocumentSecurity(buffer, gtDoc.mimeType);
      if (!scan.safe) {
        existingDocResults.set(
          gtDoc.docId,
          evaluateFailedDocument({
            groundTruth: gtDoc,
            errorCode: scan.errorCode ?? 'SECURITY_SCAN_REJECTED',
            errorMessage: scan.reason ?? 'Rejected by security pre-scan',
            latencyMs: 0,
            attempts: 0,
            fallbackUsed: false,
          }),
        );
        continue;
      }

      if (args.mode === 'simulate') {
        const simRaw = groundTruthToRawExtraction(gtDoc);
        const validated = validateAndReconcileExtraction(gtDoc.documentType, simRaw, {
          isDuplicateHash: alreadyHashSeen,
        });
        existingDocResults.set(
          gtDoc.docId,
          evaluateExtractedDocument({
            groundTruth: gtDoc,
            rawExtraction: validated.extraction,
            recommendedStatus: validated.recommendedStatus,
            latencyMs: 1,
            attempts: 1,
            fallbackUsed: false,
          }),
        );
      } else {
        apiCallsUsed += 1;
        try {
          const outcome = await extractStructuredDocument(
            buffer,
            gtDoc.mimeType,
            path.basename(gtDoc.relativeArtifactPath),
            gtDoc.documentType,
            {
              isDuplicateHash: alreadyHashSeen,
              modelOverride: args.modelOverride,
              fallbackModel: args.fallbackModel,
            },
          );

          tokensUsed += outcome.usage.totalTokens;
          existingDocResults.set(
            gtDoc.docId,
            evaluateExtractedDocument({
              groundTruth: gtDoc,
              rawExtraction: outcome.extraction,
              recommendedStatus: outcome.recommendedStatus,
              latencyMs: outcome.usage.latencyMs,
              attempts: outcome.usage.attempts,
              fallbackUsed: outcome.usage.fallbackUsed ?? false,
              tokens: {
                promptTokens: outcome.usage.promptTokens,
                outputTokens: outcome.usage.outputTokens,
                thoughtsTokens: outcome.usage.thoughtsTokens ?? 0,
                cachedTokens: outcome.usage.cachedTokens ?? 0,
                totalTokens: outcome.usage.totalTokens,
              },
            }),
          );
        } catch (err) {
          const classified = classifyGeminiError(err);
          existingDocResults.set(
            gtDoc.docId,
            evaluateFailedDocument({
              groundTruth: gtDoc,
              errorCode: classified.code,
              errorMessage: classified.message,
              latencyMs: 0,
              attempts: 1,
              fallbackUsed: false,
            }),
          );
          if (args.stopOnQuota && classified.errorCategory === 'QUOTA_EXHAUSTED') {
            budgetStoppedEarly = true;
            break;
          }
        }
        processedSinceSave += 1;
        if (processedSinceSave >= 5) {
          processedSinceSave = 0;
          await persistSnapshot();
        }
        if (args.batchDelayMs > 0) {
          await sleep(args.batchDelayMs);
        }
      }
    }
    if (budgetStoppedEarly) break;
  }

  const finalReport = await persistSnapshot();

  console.log(
    JSON.stringify(
      {
        status: 'BENCHMARK_RUN_COMPLETE',
        runId: finalReport.runId,
        datasetVersion: finalReport.datasetVersion,
        evalSplit: finalReport.evalSplit,
        requestedPrimaryModel: finalReport.requestedPrimaryModel,
        mode: finalReport.mode,
        runFilePath,
        totals: finalReport.totals,
        modelAndApiMetrics: finalReport.modelAndApiMetrics,
        automationCoverage: finalReport.automationCoverage,
        confidenceCalibrationSummary: finalReport.confidenceCalibration
          ? {
              totalObservations: finalReport.confidenceCalibration.totalObservations,
              avgRawConfidence: finalReport.confidenceCalibration.avgRawConfidence,
              empiricalNormalizedAccuracy:
                finalReport.confidenceCalibration.empiricalNormalizedAccuracy,
              ece: finalReport.confidenceCalibration.expectedCalibrationError,
              brierScore: finalReport.confidenceCalibration.brierScore,
              overconfidenceGap: finalReport.confidenceCalibration.overconfidenceGap,
            }
          : null,
        threeWayMatchSummary: {
          totalInvoicesEvaluated: finalReport.threeWayMatchEvaluation.totalInvoicesEvaluated,
          overallMatchAccuracy: finalReport.threeWayMatchEvaluation.overallMatchAccuracy,
          falseMatchOnExceptionCount:
            finalReport.threeWayMatchEvaluation.falseMatchOnExceptionCount,
        },
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('Benchmark run failed unexpectedly:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
