# DistributorAP AI — Document Intelligence Benchmark Report

- **Run ID**: `live-gemini-v1`
- **Dataset Version**: `v1.0.0`
- **Evaluation Mode**: `live_gemini`
- **Started**: 2026-11-27T10:25:45.949Z
- **Finished**: 2026-11-27T10:31:26.686Z
- **Budget Guard**: maxApiCalls=9, maxTokens=200000, stoppedEarly=false

## 1. Execution & Safety Summary

| Metric | Value |
| --- | --- |
| Total Documents in Scope | 9 |
| Documents Attempted | 9 |
| Successful Extractions | 7 |
| Failed Extractions | 2 |
| Skipped (Budget Cap) | 0 |
| Human Review Required Rate | 7/7 (100.0%) |
| False Automatic Approvals | 0 |
| Financial Reconciliation Accuracy | 7/7 (100.0%) |

## 2. Model Usage, API Latency & Token Consumption

- **Models Used**: gemini-3.1-flash-lite (5), gemini-4-hydrogen (2)
- **Fallback Invocations**: 5
- **Latency (ms)**: avg=21108ms | p50=16570ms | p95=47921ms | total=189970ms
- **Tokens**: prompt=17091 | output=7182 | thoughts=1603 | cached=0 | total=25876
- **Failed API Requests**: UPSTREAM_BAD_REQUEST (2)

## 3. Confidence vs. Accuracy Calibration

> Model-reported confidence is an uncalibrated self-estimate and is never used as proof of extraction accuracy or auto-approval eligibility.

- **Average Reported Confidence (Succeeded)**: 0.992
- **Actual Overall Normalized Field Accuracy**: 82.1%
- **Docs with High Confidence (>=0.85) yet Field Errors**: 2

## 4. Field-Level Extraction Accuracy (Exact vs. Normalized)

| Field | Evaluated | Exact Match | Normalized Match | Missing | Exact % | Normalized % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| vendorName | 7 | 4 | 6 | 1 | 57.1% | 85.7% |
| vendorTaxId | 7 | 6 | 6 | 1 | 85.7% | 85.7% |
| documentNumber | 7 | 6 | 6 | 1 | 85.7% | 85.7% |
| poReference | 7 | 6 | 6 | 1 | 85.7% | 85.7% |
| documentDate | 7 | 6 | 6 | 1 | 85.7% | 85.7% |
| dueDate | 7 | 7 | 7 | 0 | 100.0% | 100.0% |
| currency | 7 | 7 | 7 | 0 | 100.0% | 100.0% |
| subtotal | 7 | 5 | 5 | 2 | 71.4% | 71.4% |
| taxAmount | 7 | 5 | 5 | 2 | 71.4% | 71.4% |
| shippingAmount | 7 | 5 | 5 | 2 | 71.4% | 71.4% |
| discountAmount | 7 | 5 | 5 | 2 | 71.4% | 71.4% |
| totalAmount | 7 | 5 | 5 | 2 | 71.4% | 71.4% |

## 5. Line-Item Extraction Accuracy

| Metric | Exact % | Normalized / Recall % |
| --- | ---: | ---: |
| Line Completeness (10 extracted vs 11 expected) | - | Recall 90.9% / Prec 100.0% |
| SKU | 81.8% | 81.8% |
| Quantity | 90.9% | 90.9% |
| Unit of Measure (UOM) | 81.8% | 81.8% |
| Unit Price | 90.9% | 90.9% |
| Line Total | 90.9% | 90.9% |

## 6. Three-Way Matching & Exception Detection

- **Invoices Evaluated**: 2
- **Overall Match Classification Accuracy**: 50.0%
- **False MATCH on Expected Exception**: 0

| Outcome | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MATCH | 1 | 0 | 0 | 0.0% | 0.0% | 0.0% |
| MISSING_GOODS_RECEIPT | 0 | 1 | 0 | 0.0% | 0.0% | 0.0% |
| MANUAL_REVIEW_REQUIRED | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |

### Exception Category Precision & Recall

| Exception Category | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MISSING_GOODS_RECEIPT | 0 | 1 | 0 | 0.0% | 0.0% | 0.0% |
| MANUAL_REVIEW_REQUIRED | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |

## 7. Comparison vs. Baseline (`baseline-deterministic-v1`)

- **Normalized Field Accuracy Delta**: -17.9 pp
- **Match Classification Accuracy Delta**: -50.0 pp
- **Average Latency Delta**: +21107 ms

## 8. Per-Document Execution Log

| Doc ID | Type | Format | Model | Fallback | Latency (ms) | Tokens | Status | Math Verified | Error |
| --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- |
| PKT-001-PO | purchase_order | pdf (1p) | gemini-3.1-flash-lite | yes | 16570 | 2089 | needs_review | true | - |
| PKT-001-GR | packing_slip | pdf (1p) | - | no | 0 | 0 | FAILED | - | UPSTREAM_BAD_REQUEST |
| PKT-001-INV | invoice | pdf (1p) | - | no | 0 | 0 | FAILED | - | UPSTREAM_BAD_REQUEST |
| PKT-010-PO | purchase_order | pdf (1p) | gemini-4-hydrogen | no | 10870 | 8093 | needs_review | true | - |
| PKT-010-GR | packing_slip | png (1p) | gemini-4-hydrogen | no | 47921 | 7101 | exception | true | - |
| PKT-010-INV | invoice | png (1p) | gemini-3.1-flash-lite | yes | 35583 | 2893 | needs_review | true | - |
| PKT-036-PO | purchase_order | pdf (1p) | gemini-3.1-flash-lite | yes | 7671 | 1832 | needs_review | true | - |
| PKT-036-GR | packing_slip | pdf (1p) | gemini-3.1-flash-lite | yes | 41279 | 1771 | needs_review | true | - |
| PKT-036-INV | invoice | pdf (1p) | gemini-3.1-flash-lite | yes | 30076 | 2097 | exception | false | - |
