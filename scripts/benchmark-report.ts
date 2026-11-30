import fs from 'node:fs/promises';
import path from 'node:path';
import {
  BenchmarkRunReport,
  buildModelComparisonSummary,
} from '../src/lib/benchmarkEvaluator.ts';

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function usd(value: number | null): string {
  if (value === null) return 'N/A';
  return `$${value.toFixed(6)}`;
}

async function resolveRunFile(arg: string | undefined): Promise<string> {
  const runsDir = path.resolve(process.cwd(), 'benchmarks', 'runs');
  if (!arg) {
    const entries = await fs.readdir(runsDir);
    const jsons = entries.filter((f) => f.endsWith('.json')).sort();
    if (jsons.length === 0) {
      throw new Error(`No benchmark run JSON files found in ${runsDir}`);
    }
    return path.join(runsDir, jsons[jsons.length - 1]);
  }

  if (arg.endsWith('.json') && (await fs.stat(arg).then(() => true).catch(() => false))) {
    return path.resolve(arg);
  }
  return path.join(runsDir, arg.endsWith('.json') ? arg : `${arg}.json`);
}

export function renderMarkdownReport(
  report: BenchmarkRunReport,
  baseline?: BenchmarkRunReport | null,
  modelComparisonRuns?: { labelModel: string; report: BenchmarkRunReport }[],
): string {
  const lines: string[] = [];
  lines.push(`# DistributorAP AI — Document Intelligence Reliability Report`);
  lines.push(``);
  lines.push(`- **Run ID**: \`${report.runId}\``);
  lines.push(`- **Dataset Version**: \`v${report.datasetVersion}\` (split: \`${report.evalSplit ?? 'unspecified'}\`)`);
  lines.push(`- **Evaluation Mode**: \`${report.mode}\` (requested primary: \`${report.requestedPrimaryModel ?? 'gemini-4-hydrogen'}\`)`);
  lines.push(`- **Started**: ${report.startedAt}`);
  lines.push(`- **Finished**: ${report.finishedAt}`);
  lines.push(
    `- **Budget Guard**: maxApiCalls=${report.budgetConfig.maxApiCalls}, maxTokens=${report.budgetConfig.maxTokens}, stoppedEarly=${report.budgetConfig.budgetStoppedEarly}`,
  );
  lines.push(``);

  lines.push(`## 1. Execution & Safety Summary`);
  lines.push(``);
  lines.push(`| Metric | Value |`);
  lines.push(`| --- | --- |`);
  lines.push(`| Total Documents in Scope | ${report.totals.documentsInDataset} |`);
  lines.push(`| Live / Benchmark Attempts | ${report.totals.documentsAttempted} |`);
  lines.push(`| Successful Extractions | ${report.totals.documentsSucceeded} |`);
  lines.push(`| Failed Extractions | ${report.totals.documentsFailed} |`);
  lines.push(`| Skipped (Budget / Quota Cap) | ${report.totals.documentsSkippedBudget} |`);
  lines.push(
    `| Human Review Required Rate | ${report.totals.humanReviewRequiredCount}/${report.totals.documentsSucceeded} (${pct(report.totals.humanReviewRate)}) |`,
  );
  lines.push(`| False Automatic Approvals | ${report.totals.falseAutoApprovals} |`);
  lines.push(
    `| Financial Reconciliation Accuracy | ${report.totals.financialReconciliationMatches}/${report.totals.documentsSucceeded} (${pct(report.totals.financialReconciliationRate)}) |`,
  );
  lines.push(``);

  lines.push(`## 2. Cost & Performance Analytics`);
  lines.push(``);
  const m = report.modelAndApiMetrics;
  const modelsList =
    Object.entries(m.modelsUsed)
      .map(([model, c]) => `${model} (${c})`)
      .join(', ') || 'None';
  const errorBreakdown =
    Object.entries(m.failedApiRequestsByCode)
      .map(([code, c]) => `${code} (${c})`)
      .join(', ') || 'None';

  lines.push(`- **Models Used (Succeeded Requests)**: ${modelsList}`);
  lines.push(`- **Primary Model Requests**: ${m.primaryModelRequests ?? 'N/A'}`);
  lines.push(`- **Fallback Invocations**: ${m.fallbackInvocations}`);
  lines.push(
    `- **Latency (ms)**: avg=${m.avgLatencyMs}ms | p50=${m.p50LatencyMs}ms | p95=${m.p95LatencyMs}ms | total=${m.totalLatencyMs}ms`,
  );
  lines.push(
    `- **Tokens**: input=${m.totalPromptTokens} | output=${m.totalOutputTokens} | reasoning(thoughts)=${m.totalThoughtsTokens} | cached=${m.totalCachedTokens} | total=${m.totalTokensConsumed}`,
  );
  lines.push(
    `- **Estimated Processing Cost**: total=${usd(m.totalEstimatedCostUsd ?? null)} | cost/successful doc=${usd(m.costPerSuccessfulDocumentUsd ?? null)}`,
  );
  lines.push(`- **Pricing Note**: ${m.pricingBasisNote ?? 'Configurable reference schedule'}`);
  lines.push(`- **Failed API Requests**: ${errorBreakdown}`);
  lines.push(``);

  lines.push(`## 3. Confidence Calibration & Reliability Report`);
  lines.push(``);
  const cal = report.confidenceCalibration;
  if (cal && cal.totalObservations > 0) {
    lines.push(`> ${cal.note}`);
    lines.push(``);
    lines.push(`| Metric | Value |`);
    lines.push(`| --- | --- |`);
    lines.push(`| Field/Line Confidence Observations | ${cal.totalObservations} |`);
    lines.push(`| Expected Fields Omitted by Model (null) | ${cal.omittedExpectedFieldsCount} |`);
    lines.push(`| Average Raw Reported Confidence | ${cal.avgRawConfidence !== null ? cal.avgRawConfidence.toFixed(4) : 'N/A'} |`);
    lines.push(`| Empirical Normalized Accuracy | ${cal.empiricalNormalizedAccuracy !== null ? pct(cal.empiricalNormalizedAccuracy) : 'N/A'} |`);
    lines.push(`| Empirical Exact Accuracy | ${cal.empiricalExactAccuracy !== null ? pct(cal.empiricalExactAccuracy) : 'N/A'} |`);
    lines.push(`| Overconfidence Gap (Conf - Norm Acc) | ${cal.overconfidenceGap !== null ? (cal.overconfidenceGap * 100).toFixed(2) + ' pp' : 'N/A'} |`);
    lines.push(`| Systematically Overconfident (>5pp gap) | ${cal.systematicallyOverconfident} |`);
    lines.push(`| Expected Calibration Error (ECE) | ${cal.expectedCalibrationError !== null ? cal.expectedCalibrationError.toFixed(4) : 'N/A'} |`);
    lines.push(`| Brier Score | ${cal.brierScore !== null ? cal.brierScore.toFixed(4) : 'N/A'} |`);
    lines.push(``);

    lines.push(`### Confidence Bins`);
    lines.push(`| Bin | Count | Avg Raw Conf | Empirical Norm Acc | Empirical Exact Acc | Gap | Calibrated Empirical Prob |`);
    lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: |`);
    for (const b of cal.bins) {
      if (b.sampleCount === 0) continue;
      lines.push(
        `| ${b.binLabel} | ${b.sampleCount} | ${b.avgRawConfidence.toFixed(3)} | ${pct(b.empiricalNormalizedAccuracy)} | ${pct(b.empiricalExactAccuracy)} | ${(b.calibrationGap * 100).toFixed(1)} pp | ${b.calibratedEmpiricalProbability.toFixed(3)} |`,
      );
    }
    lines.push(``);

    if (cal.byFieldCategory.length > 0) {
      lines.push(`### Calibration by Field Category`);
      lines.push(`| Field Category | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      for (const s of cal.byFieldCategory) {
        lines.push(`| ${s.slice} | ${s.sampleCount} | ${s.avgRawConfidence.toFixed(3)} | ${pct(s.empiricalNormalizedAccuracy)} | ${s.ece.toFixed(4)} | ${s.brierScore.toFixed(4)} |`);
      }
      lines.push(``);
    }

    if (cal.byDocumentType.length > 0) {
      lines.push(`### Calibration by Document Type`);
      lines.push(`| Document Type | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      for (const s of cal.byDocumentType) {
        lines.push(`| ${s.slice} | ${s.sampleCount} | ${s.avgRawConfidence.toFixed(3)} | ${pct(s.empiricalNormalizedAccuracy)} | ${s.ece.toFixed(4)} | ${s.brierScore.toFixed(4)} |`);
      }
      lines.push(``);
    }

    if (cal.byModel.length > 0) {
      lines.push(`### Calibration by Model`);
      lines.push(`| Model | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      for (const s of cal.byModel) {
        lines.push(`| ${s.slice} | ${s.sampleCount} | ${s.avgRawConfidence.toFixed(3)} | ${pct(s.empiricalNormalizedAccuracy)} | ${s.ece.toFixed(4)} | ${s.brierScore.toFixed(4)} |`);
      }
      lines.push(``);
    }
  } else {
    lines.push(`- Average Reported Confidence: ${report.calibrationObservation.avgReportedConfidenceOnSucceeded ?? 'N/A'}`);
    lines.push(``);
  }

  lines.push(`## 4. Automation Coverage Analysis`);
  lines.push(``);
  if (report.automationCoverage) {
    const ac = report.automationCoverage;
    lines.push(`> Classification measures straight-through readiness strictly under existing validation and three-way matching governance; human approval safeguards are never bypassed.`);
    lines.push(``);
    lines.push(`| Stage / Classification | Count | Rate |`);
    lines.push(`| --- | ---: | ---: |`);
    lines.push(`| Extracted Correctly (All Header & Line Fields) | ${ac.extractedCorrectlyCount}/${ac.totalDocumentsEvaluated} | ${pct(ac.extractedCorrectlyRate)} |`);
    lines.push(`| Reconciled Correctly (mathVerified matches truth) | ${ac.reconciledCorrectlyCount}/${ac.totalDocumentsEvaluated} | ${pct(ac.reconciledCorrectlyRate)} |`);
    lines.push(`| Matched PO & Goods Receipt Cleanly | ${ac.matchedPoAndReceiptCount}/${ac.totalDocumentsEvaluated} | ${pct(ac.matchedPoAndReceiptRate)} |`);
    lines.push(`| Passed Financial Validation | ${ac.passedValidationCount}/${ac.totalDocumentsEvaluated} | ${pct(ac.passedValidationRate)} |`);
    lines.push(`| **Eligible for Automated Processing** (zero corrections) | ${ac.classificationCounts.ELIGIBLE_FOR_AUTOMATED_PROCESSING}/${ac.totalDocumentsEvaluated} | ${pct(ac.zeroHumanCorrectionRate)} |`);
    lines.push(`| **Requires Human Verification** | ${ac.classificationCounts.REQUIRES_HUMAN_VERIFICATION}/${ac.totalDocumentsEvaluated} | ${pct(ac.classificationCounts.REQUIRES_HUMAN_VERIFICATION / Math.max(1, ac.totalDocumentsEvaluated))} |`);
    lines.push(`| **Requires Financial Exception Resolution** | ${ac.classificationCounts.REQUIRES_FINANCIAL_EXCEPTION_RESOLUTION}/${ac.totalDocumentsEvaluated} | ${pct(ac.requiresExceptionResolutionRate)} |`);
    lines.push(`| **Insufficient Evidence** | ${ac.classificationCounts.INSUFFICIENT_EVIDENCE}/${ac.totalDocumentsEvaluated} | ${pct(ac.classificationCounts.INSUFFICIENT_EVIDENCE / Math.max(1, ac.totalDocumentsEvaluated))} |`);
    lines.push(`| **Duplicate Transaction** | ${ac.classificationCounts.DUPLICATE_TRANSACTION}/${ac.totalDocumentsEvaluated} | ${pct(ac.classificationCounts.DUPLICATE_TRANSACTION / Math.max(1, ac.totalDocumentsEvaluated))} |`);
    lines.push(``);
  }

  lines.push(`## 5. Field-Level Extraction Accuracy (Exact vs. Normalized)`);
  lines.push(``);
  lines.push(`| Field | Evaluated | Exact Match | Normalized Match | Missing | Exact % | Normalized % |`);
  lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const f of report.fieldAccuracy) {
    lines.push(
      `| ${f.field} | ${f.totalEvaluated} | ${f.exactMatches} | ${f.normalizedMatches} | ${f.missingCount} | ${pct(f.exactAccuracy)} | ${pct(f.normalizedAccuracy)} |`,
    );
  }
  lines.push(``);

  lines.push(`## 6. Line-Item Extraction Accuracy`);
  lines.push(``);
  const li = report.lineItemAccuracy;
  lines.push(`| Metric | Exact % | Normalized / Recall % |`);
  lines.push(`| --- | ---: | ---: |`);
  lines.push(
    `| Line Completeness (${li.totalExtractedLines} extracted vs ${li.totalExpectedLines} expected) | - | Recall ${pct(li.lineCompletenessRecall)} / Prec ${pct(li.linePrecision)} |`,
  );
  lines.push(`| SKU | ${pct(li.skuExactAccuracy)} | ${pct(li.skuNormalizedAccuracy)} |`);
  lines.push(`| Quantity | ${pct(li.quantityExactAccuracy)} | ${pct(li.quantityNormalizedAccuracy)} |`);
  lines.push(`| Unit of Measure (UOM) | ${pct(li.uomExactAccuracy)} | ${pct(li.uomNormalizedAccuracy)} |`);
  lines.push(`| Unit Price | ${pct(li.unitPriceExactAccuracy)} | ${pct(li.unitPriceNormalizedAccuracy)} |`);
  lines.push(`| Line Total | ${pct(li.lineTotalExactAccuracy)} | ${pct(li.lineTotalNormalizedAccuracy)} |`);
  lines.push(``);

  lines.push(`## 7. Three-Way Matching & Exception Detection`);
  lines.push(``);
  const tw = report.threeWayMatchEvaluation;
  lines.push(`- **Invoices Evaluated**: ${tw.totalInvoicesEvaluated}`);
  lines.push(`- **Overall Match Classification Accuracy**: ${pct(tw.overallMatchAccuracy)}`);
  lines.push(`- **False MATCH on Expected Exception**: ${tw.falseMatchOnExceptionCount}`);
  lines.push(``);
  if (tw.outcomeMetrics.length > 0) {
    lines.push(`| Outcome | Support | Predicted | TP | Precision | Recall | F1 |`);
    lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: |`);
    for (const row of tw.outcomeMetrics) {
      lines.push(
        `| ${row.label} | ${row.support} | ${row.predicted} | ${row.truePositives} | ${pct(row.precision)} | ${pct(row.recall)} | ${pct(row.f1)} |`,
      );
    }
    lines.push(``);
  }

  if (modelComparisonRuns && modelComparisonRuns.length >= 2) {
    const cmp = buildModelComparisonSummary(modelComparisonRuns);
    lines.push(`## 8. Model Comparison (${cmp.models.map((r) => r.model).join(' vs. ')})`);
    lines.push(``);
    lines.push(`> ${cmp.statisticalCaveat}`);
    lines.push(``);
    lines.push(`- **Equivalent Documents Evaluated**: ${cmp.equivalentDocumentCount}`);
    lines.push(``);
    lines.push(`| Model | Attempted | Succeeded | Failure % | Fallback % | Exact Header % | Norm Header % | Line Prec / Rec | Fin Total % | Avg / P95 Lat (ms) | Tokens / Doc | Cost / Doc |`);
    lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: |`);
    for (const row of cmp.models) {
      lines.push(
        `| ${row.model} | ${row.documentsAttempted} | ${row.documentsSucceeded} | ${pct(row.apiFailureRate)} | ${pct(row.fallbackFrequency)} | ${pct(row.exactHeaderAccuracy)} | ${pct(row.normalizedHeaderAccuracy)} | ${pct(row.linePrecision)} / ${pct(row.lineRecall)} | ${pct(row.financialTotalAccuracy)} | ${row.avgLatencyMs} / ${row.p95LatencyMs} | ${row.avgTokensPerSucceededDoc} | ${usd(row.costPerSuccessfulDocUsd)} |`,
      );
    }
    lines.push(``);
  }

  if (baseline) {
    lines.push(`## 9. Run-over-Run Delta vs. Baseline (\`${baseline.runId}\`)`);
    lines.push(``);
    const accDelta =
      (report.calibrationObservation.overallNormalizedFieldAccuracy ?? 0) -
      (baseline.calibrationObservation.overallNormalizedFieldAccuracy ?? 0);
    const matchDelta =
      report.threeWayMatchEvaluation.overallMatchAccuracy -
      baseline.threeWayMatchEvaluation.overallMatchAccuracy;
    const latDelta =
      report.modelAndApiMetrics.avgLatencyMs - baseline.modelAndApiMetrics.avgLatencyMs;
    lines.push(`- **Normalized Field Accuracy Delta**: ${(accDelta * 100).toFixed(1)} pp`);
    lines.push(`- **Match Classification Accuracy Delta**: ${(matchDelta * 100).toFixed(1)} pp`);
    lines.push(`- **Average Latency Delta**: ${latDelta >= 0 ? '+' : ''}${latDelta} ms`);
    lines.push(``);
  }

  lines.push(`## 10. Remaining Limitations & Operational Notes`);
  lines.push(``);
  lines.push(`- All benchmark datasets are synthetic distributor artifacts; real-world noisy PDFs/scans may introduce additional layout edge cases.`);
  lines.push(`- Free-tier preview daily quotas (RPD) constrain single-batch volume on \`gemini-4-hydrogen\`, requiring controlled multi-batch runs and automatic fallback to \`gemini-3.1-flash-lite\`.`);
  lines.push(`- Reported per-document USD costs reflect the configured token schedule in \`src/lib/aiCostModel.ts\`.`);
  lines.push(``);

  return lines.join('\n') + '\n';
}

async function main() {
  const argv = process.argv.slice(2);
  let runArg: string | undefined;
  let compareArg: string | undefined;
  let compareModelsArg: string | undefined;
  let writeMd = true;

  for (const arg of argv) {
    if (arg.startsWith('--run=')) runArg = arg.slice(6);
    if (arg.startsWith('--compare=')) compareArg = arg.slice(10);
    if (arg.startsWith('--compare-models=')) compareModelsArg = arg.slice(17);
    if (arg === '--no-write-md') writeMd = false;
  }

  const runPath = await resolveRunFile(runArg);
  const report = JSON.parse(await fs.readFile(runPath, 'utf8')) as BenchmarkRunReport;

  let baseline: BenchmarkRunReport | null = null;
  if (compareArg) {
    const basePath = await resolveRunFile(compareArg);
    baseline = JSON.parse(await fs.readFile(basePath, 'utf8')) as BenchmarkRunReport;
  }

  let modelComparisonRuns: { labelModel: string; report: BenchmarkRunReport }[] | undefined;
  if (compareModelsArg) {
    const ids = compareModelsArg.split(',').map((s) => s.trim()).filter(Boolean);
    modelComparisonRuns = [];
    for (const id of ids) {
      const p = await resolveRunFile(id);
      const r = JSON.parse(await fs.readFile(p, 'utf8')) as BenchmarkRunReport;
      const topModel =
        r.requestedPrimaryModel ??
        Object.keys(r.modelAndApiMetrics.modelsUsed)[0] ??
        r.runId;
      modelComparisonRuns.push({ labelModel: topModel, report: r });
    }
  }

  const md = renderMarkdownReport(report, baseline, modelComparisonRuns);
  if (writeMd) {
    const mdPath = runPath.replace(/\.json$/i, '.md');
    await fs.writeFile(mdPath, md, 'utf8');
  }
  console.log(md);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith('benchmark-report.ts');
if (isCli) {
  main().catch((err) => {
    console.error('Failed to generate benchmark report:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
