# DistributorAP AI — Document Intelligence Reliability Report

- **Run ID**: `heldout-cmp-flashlite`
- **Dataset Version**: `v2.0.0-heldout` (split: `heldout`)
- **Evaluation Mode**: `live_gemini` (requested primary: `gemini-3.1-flash-lite`)
- **Started**: 2026-11-29T04:52:05.531Z
- **Finished**: 2026-11-29T04:54:56.341Z
- **Budget Guard**: maxApiCalls=15, maxTokens=2000000, stoppedEarly=false

## 1. Execution & Safety Summary

| Metric | Value |
| --- | --- |
| Total Documents in Scope | 15 |
| Live / Benchmark Attempts | 15 |
| Successful Extractions | 15 |
| Failed Extractions | 0 |
| Skipped (Budget / Quota Cap) | 0 |
| Human Review Required Rate | 15/15 (100.0%) |
| False Automatic Approvals | 0 |
| Financial Reconciliation Accuracy | 15/15 (100.0%) |

## 2. Cost & Performance Analytics

- **Models Used (Succeeded Requests)**: gemini-3.1-flash-lite (15)
- **Primary Model Requests**: 15
- **Fallback Invocations**: 0
- **Latency (ms)**: avg=11063ms | p50=5155ms | p95=58267ms | total=165949ms
- **Tokens**: input=15445 | output=17479 | reasoning(thoughts)=0 | cached=0 | total=32924
- **Estimated Processing Cost**: total=$0.006401 | cost/successful doc=$0.000427
- **Pricing Note**: Computed via src/lib/aiCostModel.ts configurable USD/1M token schedule (separate input, cached, output/thoughts rates).
- **Failed API Requests**: None

## 3. Confidence Calibration & Reliability Report

> Raw Gemini self-reported confidence values are preserved unaltered. Average document confidence excludes omitted/null fields that failed extraction unless scored at the field level; calibrated values are empirical reliability estimates and NEVER bypass human approval or deterministic validation.

| Metric | Value |
| --- | --- |
| Field/Line Confidence Observations | 214 |
| Expected Fields Omitted by Model (null) | 0 |
| Average Raw Reported Confidence | 0.9949 |
| Empirical Normalized Accuracy | 100.0% |
| Empirical Exact Accuracy | 99.1% |
| Overconfidence Gap (Conf - Norm Acc) | -0.51 pp |
| Systematically Overconfident (>5pp gap) | false |
| Expected Calibration Error (ECE) | 0.0051 |
| Brier Score | 0.0001 |

### Confidence Bins
| Bin | Count | Avg Raw Conf | Empirical Norm Acc | Empirical Exact Acc | Gap | Calibrated Empirical Prob |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.95-1.00 | 214 | 0.995 | 100.0% | 99.1% | -0.5 pp | 0.995 |

### Calibration by Field Category
| Field Category | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |
| --- | ---: | ---: | ---: | ---: | ---: |
| financial_totals | 75 | 0.994 | 100.0% | 0.0065 | 0.0002 |
| dates_and_currency | 45 | 0.995 | 100.0% | 0.0050 | 0.0001 |
| line_items | 34 | 0.994 | 100.0% | 0.0062 | 0.0001 |
| document_references | 30 | 0.997 | 100.0% | 0.0027 | 0.0000 |
| vendor_identity | 30 | 0.997 | 100.0% | 0.0030 | 0.0000 |

### Calibration by Document Type
| Document Type | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |
| --- | ---: | ---: | ---: | ---: | ---: |
| invoice | 171 | 0.996 | 100.0% | 0.0040 | 0.0001 |
| purchase_order | 29 | 0.993 | 100.0% | 0.0070 | 0.0002 |
| packing_slip | 14 | 0.985 | 100.0% | 0.0149 | 0.0002 |

### Calibration by Model
| Model | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |
| --- | ---: | ---: | ---: | ---: | ---: |
| gemini-3.1-flash-lite | 214 | 0.995 | 100.0% | 0.0051 | 0.0001 |

## 4. Automation Coverage Analysis

> Classification measures straight-through readiness strictly under existing validation and three-way matching governance; human approval safeguards are never bypassed.

| Stage / Classification | Count | Rate |
| --- | ---: | ---: |
| Extracted Correctly (All Header & Line Fields) | 7/15 | 46.7% |
| Reconciled Correctly (mathVerified matches truth) | 15/15 | 100.0% |
| Matched PO & Goods Receipt Cleanly | 0/15 | 0.0% |
| Passed Financial Validation | 14/15 | 93.3% |
| **Eligible for Automated Processing** (zero corrections) | 0/15 | 0.0% |
| **Requires Human Verification** | 13/15 | 86.7% |
| **Requires Financial Exception Resolution** | 2/15 | 13.3% |
| **Insufficient Evidence** | 0/15 | 0.0% |
| **Duplicate Transaction** | 0/15 | 0.0% |

## 5. Field-Level Extraction Accuracy (Exact vs. Normalized)

| Field | Evaluated | Exact Match | Normalized Match | Missing | Exact % | Normalized % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| vendorName | 15 | 13 | 15 | 0 | 86.7% | 100.0% |
| vendorTaxId | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| documentNumber | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| poReference | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| documentDate | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| dueDate | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| currency | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| subtotal | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| taxAmount | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| shippingAmount | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| discountAmount | 15 | 15 | 15 | 0 | 100.0% | 100.0% |
| totalAmount | 15 | 15 | 15 | 0 | 100.0% | 100.0% |

## 6. Line-Item Extraction Accuracy

| Metric | Exact % | Normalized / Recall % |
| --- | ---: | ---: |
| Line Completeness (34 extracted vs 34 expected) | - | Recall 100.0% / Prec 100.0% |
| SKU | 73.5% | 73.5% |
| Quantity | 100.0% | 100.0% |
| Unit of Measure (UOM) | 100.0% | 100.0% |
| Unit Price | 100.0% | 100.0% |
| Line Total | 100.0% | 100.0% |

## 7. Three-Way Matching & Exception Detection

- **Invoices Evaluated**: 1
- **Overall Match Classification Accuracy**: 100.0%
- **False MATCH on Expected Exception**: 0

| Outcome | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| UNLINKED_PO | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |

## 8. Model Comparison (gemini-4-hydrogen vs. gemini-3.1-flash-lite)

> Small-sample caution: only 11 equivalent documents were evaluated across both models; do not claim statistical superiority from a small sample.

- **Equivalent Documents Evaluated**: 11

| Model | Attempted | Succeeded | Failure % | Fallback % | Exact Header % | Norm Header % | Line Prec / Rec | Fin Total % | Avg / P95 Lat (ms) | Tokens / Doc | Cost / Doc |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: |
| gemini-4-hydrogen | 11 | 4 | 63.6% | 0.0% | 66.7% | 66.7% | 100.0% / 75.0% | 75.0% | 4057 / 14734 | 7882 | $0.006598 |
| gemini-3.1-flash-lite | 11 | 11 | 0.0% | 0.0% | 98.5% | 100.0% | 100.0% / 100.0% | 100.0% | 13416 / 58267 | 2266 | $0.000439 |

## 10. Remaining Limitations & Operational Notes

- All benchmark datasets are synthetic distributor artifacts; real-world noisy PDFs/scans may introduce additional layout edge cases.
- Free-tier preview daily quotas (RPD) constrain single-batch volume on `gemini-4-hydrogen`, requiring controlled multi-batch runs and automatic fallback to `gemini-3.1-flash-lite`.
- Reported per-document USD costs reflect the configured token schedule in `src/lib/aiCostModel.ts`.

