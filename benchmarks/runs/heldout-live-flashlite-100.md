# DistributorAP AI — Document Intelligence Reliability Report

- **Run ID**: `heldout-live-flashlite-100`
- **Dataset Version**: `v2.0.0-heldout` (split: `heldout`)
- **Evaluation Mode**: `live_gemini` (requested primary: `gemini-3.1-flash-lite`)
- **Started**: 2026-11-29T04:56:21.048Z
- **Finished**: 2026-11-29T05:12:45.661Z
- **Budget Guard**: maxApiCalls=95, maxTokens=2000000, stoppedEarly=false

## 1. Execution & Safety Summary

| Metric | Value |
| --- | --- |
| Total Documents in Scope | 146 |
| Live / Benchmark Attempts | 146 |
| Successful Extractions | 145 |
| Failed Extractions | 1 |
| Skipped (Budget / Quota Cap) | 0 |
| Human Review Required Rate | 145/145 (100.0%) |
| False Automatic Approvals | 0 |
| Financial Reconciliation Accuracy | 145/145 (100.0%) |

## 2. Cost & Performance Analytics

- **Models Used (Succeeded Requests)**: gemini-3.1-flash-lite (145)
- **Primary Model Requests**: 145
- **Fallback Invocations**: 0
- **Latency (ms)**: avg=5864ms | p50=4247ms | p95=12742ms | total=856165ms
- **Tokens**: input=150779 | output=169695 | reasoning(thoughts)=0 | cached=820 | total=320474
- **Estimated Processing Cost**: total=$0.062168 | cost/successful doc=$0.000429
- **Pricing Note**: Computed via src/lib/aiCostModel.ts configurable USD/1M token schedule (separate input, cached, output/thoughts rates).
- **Failed API Requests**: GEMINI_TIMEOUT (1)

## 3. Confidence Calibration & Reliability Report

> Raw Gemini self-reported confidence values are preserved unaltered. Average document confidence excludes omitted/null fields that failed extraction unless scored at the field level; calibrated values are empirical reliability estimates and NEVER bypass human approval or deterministic validation.

| Metric | Value |
| --- | --- |
| Field/Line Confidence Observations | 2185 |
| Expected Fields Omitted by Model (null) | 0 |
| Average Raw Reported Confidence | 0.9906 |
| Empirical Normalized Accuracy | 99.9% |
| Empirical Exact Accuracy | 99.3% |
| Overconfidence Gap (Conf - Norm Acc) | -0.85 pp |
| Systematically Overconfident (>5pp gap) | false |
| Expected Calibration Error (ECE) | 0.0085 |
| Brier Score | 0.0011 |

### Confidence Bins
| Bin | Count | Avg Raw Conf | Empirical Norm Acc | Empirical Exact Acc | Gap | Calibrated Empirical Prob |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0.90-0.95 | 1 | 0.900 | 100.0% | 100.0% | -10.0 pp | 0.667 |
| 0.95-1.00 | 2184 | 0.991 | 99.9% | 99.3% | -0.9 pp | 0.999 |

### Calibration by Field Category
| Field Category | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |
| --- | ---: | ---: | ---: | ---: | ---: |
| financial_totals | 725 | 0.990 | 100.0% | 0.0102 | 0.0003 |
| line_items | 445 | 0.986 | 99.8% | 0.0122 | 0.0024 |
| dates_and_currency | 435 | 0.992 | 100.0% | 0.0084 | 0.0002 |
| document_references | 290 | 0.995 | 99.7% | 0.0018 | 0.0035 |
| vendor_identity | 290 | 0.994 | 100.0% | 0.0057 | 0.0001 |

### Calibration by Document Type
| Document Type | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |
| --- | ---: | ---: | ---: | ---: | ---: |
| invoice | 781 | 0.992 | 99.7% | 0.0050 | 0.0027 |
| packing_slip | 722 | 0.990 | 100.0% | 0.0101 | 0.0002 |
| purchase_order | 682 | 0.989 | 100.0% | 0.0108 | 0.0003 |

### Calibration by Model
| Model | Count | Avg Raw Conf | Empirical Norm Acc | ECE | Brier |
| --- | ---: | ---: | ---: | ---: | ---: |
| gemini-3.1-flash-lite | 2185 | 0.991 | 99.9% | 0.0085 | 0.0011 |

## 4. Automation Coverage Analysis

> Classification measures straight-through readiness strictly under existing validation and three-way matching governance; human approval safeguards are never bypassed.

| Stage / Classification | Count | Rate |
| --- | ---: | ---: |
| Extracted Correctly (All Header & Line Fields) | 144/146 | 98.6% |
| Reconciled Correctly (mathVerified matches truth) | 145/146 | 99.3% |
| Matched PO & Goods Receipt Cleanly | 86/146 | 58.9% |
| Passed Financial Validation | 141/146 | 96.6% |
| **Eligible for Automated Processing** (zero corrections) | 86/146 | 58.9% |
| **Requires Human Verification** | 8/146 | 5.5% |
| **Requires Financial Exception Resolution** | 44/146 | 30.1% |
| **Insufficient Evidence** | 2/146 | 1.4% |
| **Duplicate Transaction** | 6/146 | 4.1% |

## 5. Field-Level Extraction Accuracy (Exact vs. Normalized)

| Field | Evaluated | Exact Match | Normalized Match | Missing | Exact % | Normalized % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| vendorName | 145 | 131 | 145 | 0 | 90.3% | 100.0% |
| vendorTaxId | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| documentNumber | 145 | 144 | 144 | 0 | 99.3% | 99.3% |
| poReference | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| documentDate | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| dueDate | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| currency | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| subtotal | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| taxAmount | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| shippingAmount | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| discountAmount | 145 | 145 | 145 | 0 | 100.0% | 100.0% |
| totalAmount | 145 | 145 | 145 | 0 | 100.0% | 100.0% |

## 6. Line-Item Extraction Accuracy

| Metric | Exact % | Normalized / Recall % |
| --- | ---: | ---: |
| Line Completeness (445 extracted vs 445 expected) | - | Recall 100.0% / Prec 100.0% |
| SKU | 100.0% | 100.0% |
| Quantity | 100.0% | 100.0% |
| Unit of Measure (UOM) | 100.0% | 100.0% |
| Unit Price | 100.0% | 100.0% |
| Line Total | 100.0% | 100.0% |

## 7. Three-Way Matching & Exception Detection

- **Invoices Evaluated**: 51
- **Overall Match Classification Accuracy**: 100.0%
- **False MATCH on Expected Exception**: 0

| Outcome | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MATCH | 27 | 27 | 27 | 100.0% | 100.0% | 100.0% |
| MATCH_WITH_TOLERANCE | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| QUANTITY_EXCEPTION | 5 | 5 | 5 | 100.0% | 100.0% | 100.0% |
| PRICE_EXCEPTION | 4 | 4 | 4 | 100.0% | 100.0% | 100.0% |
| VENDOR_EXCEPTION | 2 | 2 | 2 | 100.0% | 100.0% | 100.0% |
| UNLINKED_PO | 2 | 2 | 2 | 100.0% | 100.0% | 100.0% |
| MISSING_GOODS_RECEIPT | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| DUPLICATE_INVOICE | 6 | 6 | 6 | 100.0% | 100.0% | 100.0% |
| INSUFFICIENT_EVIDENCE | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| MANUAL_REVIEW_REQUIRED | 2 | 2 | 2 | 100.0% | 100.0% | 100.0% |

## 8. Model Comparison (gemini-4-hydrogen vs. gemini-3.1-flash-lite)

> Small-sample caution: only 11 equivalent documents were evaluated across both models; do not claim statistical superiority from a small sample.

- **Equivalent Documents Evaluated**: 11

| Model | Attempted | Succeeded | Failure % | Fallback % | Exact Header % | Norm Header % | Line Prec / Rec | Fin Total % | Avg / P95 Lat (ms) | Tokens / Doc | Cost / Doc |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | --- | ---: | ---: |
| gemini-4-hydrogen | 11 | 4 | 63.6% | 0.0% | 66.7% | 66.7% | 100.0% / 75.0% | 75.0% | 4057 / 14734 | 7882 | $0.006598 |
| gemini-3.1-flash-lite | 11 | 10 | 9.1% | 0.0% | 98.3% | 100.0% | 100.0% / 100.0% | 100.0% | 9145 / 43050 | 2325 | $0.000449 |

## 9. Run-over-Run Delta vs. Baseline (`heldout-deterministic-baseline`)

- **Normalized Field Accuracy Delta**: -0.1 pp
- **Match Classification Accuracy Delta**: 0.0 pp
- **Average Latency Delta**: +5863 ms

## 10. Remaining Limitations & Operational Notes

- All benchmark datasets are synthetic distributor artifacts; real-world noisy PDFs/scans may introduce additional layout edge cases.
- Free-tier preview daily quotas (RPD) constrain single-batch volume on `gemini-4-hydrogen`, requiring controlled multi-batch runs and automatic fallback to `gemini-3.1-flash-lite`.
- Reported per-document USD costs reflect the configured token schedule in `src/lib/aiCostModel.ts`.

