# DistributorAP AI — Document Intelligence Benchmark Report

- **Run ID**: `live-gemini-v2`
- **Dataset Version**: `v1.0.0`
- **Evaluation Mode**: `live_gemini`
- **Started**: 2026-11-27T10:32:59.498Z
- **Finished**: 2026-11-27T10:34:12.107Z
- **Budget Guard**: maxApiCalls=6, maxTokens=200000, stoppedEarly=false

## 1. Execution & Safety Summary

| Metric | Value |
| --- | --- |
| Total Documents in Scope | 6 |
| Documents Attempted | 6 |
| Successful Extractions | 6 |
| Failed Extractions | 0 |
| Skipped (Budget Cap) | 0 |
| Human Review Required Rate | 6/6 (100.0%) |
| False Automatic Approvals | 0 |
| Financial Reconciliation Accuracy | 6/6 (100.0%) |

## 2. Model Usage, API Latency & Token Consumption

- **Models Used**: gemini-3.1-flash-lite (6)
- **Fallback Invocations**: 6
- **Latency (ms)**: avg=12089ms | p50=5891ms | p95=42397ms | total=72533ms
- **Tokens**: prompt=7062 | output=8459 | thoughts=0 | cached=643 | total=15521
- **Failed API Requests**: None

## 3. Confidence vs. Accuracy Calibration

> Model-reported confidence is an uncalibrated self-estimate and is never used as proof of extraction accuracy or auto-approval eligibility.

- **Average Reported Confidence (Succeeded)**: 0.993
- **Actual Overall Normalized Field Accuracy**: 100.0%
- **Docs with High Confidence (>=0.85) yet Field Errors**: 0

## 4. Field-Level Extraction Accuracy (Exact vs. Normalized)

| Field | Evaluated | Exact Match | Normalized Match | Missing | Exact % | Normalized % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| vendorName | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| vendorTaxId | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| documentNumber | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| poReference | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| documentDate | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| dueDate | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| currency | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| subtotal | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| taxAmount | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| shippingAmount | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| discountAmount | 6 | 6 | 6 | 0 | 100.0% | 100.0% |
| totalAmount | 6 | 6 | 6 | 0 | 100.0% | 100.0% |

## 5. Line-Item Extraction Accuracy

| Metric | Exact % | Normalized / Recall % |
| --- | ---: | ---: |
| Line Completeness (27 extracted vs 27 expected) | - | Recall 100.0% / Prec 100.0% |
| SKU | 100.0% | 100.0% |
| Quantity | 100.0% | 100.0% |
| Unit of Measure (UOM) | 100.0% | 100.0% |
| Unit Price | 100.0% | 100.0% |
| Line Total | 100.0% | 100.0% |

## 6. Three-Way Matching & Exception Detection

- **Invoices Evaluated**: 2
- **Overall Match Classification Accuracy**: 100.0%
- **False MATCH on Expected Exception**: 0

| Outcome | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MATCH | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| MANUAL_REVIEW_REQUIRED | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |

### Exception Category Precision & Recall

| Exception Category | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MANUAL_REVIEW_REQUIRED | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |

## 7. Comparison vs. Baseline (`live-gemini-v1`)

- **Normalized Field Accuracy Delta**: 17.9 pp
- **Match Classification Accuracy Delta**: 50.0 pp
- **Average Latency Delta**: -9019 ms

## 8. Per-Document Execution Log

| Doc ID | Type | Format | Model | Fallback | Latency (ms) | Tokens | Status | Math Verified | Error |
| --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- |
| PKT-007-PO | purchase_order | pdf (2p) | gemini-3.1-flash-lite | yes | 42397 | 3509 | needs_review | true | - |
| PKT-007-GR | packing_slip | pdf (2p) | gemini-3.1-flash-lite | yes | 6791 | 2996 | needs_review | true | - |
| PKT-007-INV | invoice | pdf (2p) | gemini-3.1-flash-lite | yes | 7874 | 3506 | needs_review | true | - |
| PKT-036-PO | purchase_order | pdf (1p) | gemini-3.1-flash-lite | yes | 4457 | 1836 | needs_review | true | - |
| PKT-036-GR | packing_slip | pdf (1p) | gemini-3.1-flash-lite | yes | 5123 | 1773 | needs_review | true | - |
| PKT-036-INV | invoice | pdf (1p) | gemini-3.1-flash-lite | yes | 5891 | 1901 | exception | false | - |
