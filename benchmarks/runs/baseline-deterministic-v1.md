# DistributorAP AI — Document Intelligence Benchmark Report

- **Run ID**: `baseline-deterministic-v1`
- **Dataset Version**: `v1.0.0`
- **Evaluation Mode**: `ground_truth_simulation`
- **Started**: 2026-11-27T10:32:22.602Z
- **Finished**: 2026-11-27T10:32:22.853Z
- **Budget Guard**: maxApiCalls=15, maxTokens=200000, stoppedEarly=false

## 1. Execution & Safety Summary

| Metric | Value |
| --- | --- |
| Total Documents in Scope | 114 |
| Documents Attempted | 114 |
| Successful Extractions | 114 |
| Failed Extractions | 0 |
| Skipped (Budget Cap) | 0 |
| Human Review Required Rate | 114/114 (100.0%) |
| False Automatic Approvals | 0 |
| Financial Reconciliation Accuracy | 114/114 (100.0%) |

## 2. Model Usage, API Latency & Token Consumption

- **Models Used**: ground-truth-simulator (114)
- **Fallback Invocations**: 0
- **Latency (ms)**: avg=1ms | p50=1ms | p95=1ms | total=114ms
- **Tokens**: prompt=0 | output=0 | thoughts=0 | cached=0 | total=0
- **Failed API Requests**: None

## 3. Confidence vs. Accuracy Calibration

> Model-reported confidence is an uncalibrated self-estimate and is never used as proof of extraction accuracy or auto-approval eligibility.

- **Average Reported Confidence (Succeeded)**: 1.000
- **Actual Overall Normalized Field Accuracy**: 100.0%
- **Docs with High Confidence (>=0.85) yet Field Errors**: 0

## 4. Field-Level Extraction Accuracy (Exact vs. Normalized)

| Field | Evaluated | Exact Match | Normalized Match | Missing | Exact % | Normalized % |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| vendorName | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| vendorTaxId | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| documentNumber | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| poReference | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| documentDate | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| dueDate | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| currency | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| subtotal | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| taxAmount | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| shippingAmount | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| discountAmount | 114 | 114 | 114 | 0 | 100.0% | 100.0% |
| totalAmount | 114 | 114 | 114 | 0 | 100.0% | 100.0% |

## 5. Line-Item Extraction Accuracy

| Metric | Exact % | Normalized / Recall % |
| --- | ---: | ---: |
| Line Completeness (336 extracted vs 336 expected) | - | Recall 100.0% / Prec 100.0% |
| SKU | 100.0% | 100.0% |
| Quantity | 100.0% | 100.0% |
| Unit of Measure (UOM) | 100.0% | 100.0% |
| Unit Price | 100.0% | 100.0% |
| Line Total | 100.0% | 100.0% |

## 6. Three-Way Matching & Exception Detection

- **Invoices Evaluated**: 41
- **Overall Match Classification Accuracy**: 100.0%
- **False MATCH on Expected Exception**: 0

| Outcome | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MATCH | 18 | 18 | 18 | 100.0% | 100.0% | 100.0% |
| MATCH_WITH_TOLERANCE | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| QUANTITY_EXCEPTION | 5 | 5 | 5 | 100.0% | 100.0% | 100.0% |
| PRICE_EXCEPTION | 6 | 6 | 6 | 100.0% | 100.0% | 100.0% |
| VENDOR_EXCEPTION | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| UNLINKED_PO | 2 | 2 | 2 | 100.0% | 100.0% | 100.0% |
| MISSING_GOODS_RECEIPT | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| DUPLICATE_INVOICE | 4 | 4 | 4 | 100.0% | 100.0% | 100.0% |
| INSUFFICIENT_EVIDENCE | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| MANUAL_REVIEW_REQUIRED | 2 | 2 | 2 | 100.0% | 100.0% | 100.0% |

### Exception Category Precision & Recall

| Exception Category | Support | Predicted | TP | Precision | Recall | F1 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| QUANTITY_EXCEPTION | 5 | 5 | 5 | 100.0% | 100.0% | 100.0% |
| PRICE_EXCEPTION | 6 | 6 | 6 | 100.0% | 100.0% | 100.0% |
| VENDOR_EXCEPTION | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| UNLINKED_PO | 2 | 3 | 2 | 66.7% | 100.0% | 80.0% |
| MISSING_GOODS_RECEIPT | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| DUPLICATE_INVOICE | 4 | 4 | 4 | 100.0% | 100.0% | 100.0% |
| INSUFFICIENT_EVIDENCE | 1 | 1 | 1 | 100.0% | 100.0% | 100.0% |
| MANUAL_REVIEW_REQUIRED | 2 | 3 | 2 | 66.7% | 100.0% | 80.0% |

## 8. Per-Document Execution Log

| Doc ID | Type | Format | Model | Fallback | Latency (ms) | Tokens | Status | Math Verified | Error |
| --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- |
| PKT-001-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-001-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-001-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-002-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-002-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-002-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-003-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-003-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-003-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-004-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-004-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-004-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-005-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-005-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-005-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-006-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-006-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-006-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-007-PO | purchase_order | pdf (2p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-007-GR | packing_slip | pdf (2p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-007-INV | invoice | pdf (2p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-008-PO | purchase_order | pdf (2p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-008-GR | packing_slip | pdf (2p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-008-INV | invoice | pdf (2p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-009-PO | purchase_order | pdf (3p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-009-GR | packing_slip | pdf (3p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-009-INV | invoice | pdf (3p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-010-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-010-GR | packing_slip | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-010-INV | invoice | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-011-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-011-GR | packing_slip | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-011-INV | invoice | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-012-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-012-GR | packing_slip | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-012-INV | invoice | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-013-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-013-GR | packing_slip | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-013-INV | invoice | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-014-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-014-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-014-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-015-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-015-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-015-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-016-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-016-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-016-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-017-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-017-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-017-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-018-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-018-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-018-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-019-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-019-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-019-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-020-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-020-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-020-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-021-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-021-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-021-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-022-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-022-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-022-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-023-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-023-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-023-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-024-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-024-GR1 | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-024-GR2 | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-024-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-025-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-025-GR1 | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-025-GR2 | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-025-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-026-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-027-INV | invoice | png (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-028-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-028-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-029-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-029-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-029-INV-A | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-029-INV-B | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | exception | true | - |
| PKT-030-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-030-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-030-INV-A | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-030-INV-B | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-031-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-031-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-031-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-032-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-032-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-032-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-033-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-033-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-033-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-034-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-034-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-034-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-035-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-035-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-035-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-036-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-036-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-036-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | exception | false | - |
| PKT-037-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-037-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-037-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-038-PO | purchase_order | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-038-GR | packing_slip | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-038-INV | invoice | pdf (1p) | ground-truth-simulator | no | 1 | 0 | needs_review | true | - |
| PKT-039-INV | invoice | png (1p) | ground-truth-simulator | no | 1 | 0 | exception | false | - |
