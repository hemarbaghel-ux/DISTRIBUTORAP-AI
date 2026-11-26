export type DocumentType = 'invoice' | 'purchase_order' | 'packing_slip';

export type DocumentStatus =
  | 'ingested'
  | 'processing'
  | 'needs_review'
  | 'exception'
  | 'pending_second_approval'
  | 'verified'
  | 'rejected';

export type ProcessingStatus =
  | 'queued'
  | 'uploaded'
  | 'extracting'
  | 'extracted'
  | 'matching'
  | 'completed'
  | 'failed'
  | 'dead_letter';

export type MatchOutcome =
  | 'MATCH'
  | 'MATCH_WITH_TOLERANCE'
  | 'QUANTITY_EXCEPTION'
  | 'PRICE_EXCEPTION'
  | 'VENDOR_EXCEPTION'
  | 'UNLINKED_PO'
  | 'MISSING_GOODS_RECEIPT'
  | 'DUPLICATE_INVOICE'
  | 'INSUFFICIENT_EVIDENCE'
  | 'MANUAL_REVIEW_REQUIRED';

export type ExceptionReviewStatus =
  | 'open'
  | 'in_review'
  | 'resolved'
  | 'overridden'
  | 'rejected';

export interface BoundingBox {
  x: number; // 0..1000 normalized
  y: number; // 0..1000 normalized
  width: number; // 0..1000 normalized
  height: number; // 0..1000 normalized
}

export interface FieldEvidence {
  rawExcerpt: string;
  pageNumber: number;
  boundingBox?: BoundingBox | null;
  confidence: number; // 0..1
}

export type ReviewIssueSeverity = 'critical' | 'warning';

export type ReviewIssueCode =
  | 'MISSING_REQUIRED_FIELD'
  | 'LOW_CONFIDENCE_FIELD'
  | 'MATH_DISCREPANCY'
  | 'LINE_MATH_DISCREPANCY'
  | 'MISSING_PO_REFERENCE'
  | 'UNNORMALIZED_UOM'
  | 'DUPLICATE_DOCUMENT_HASH'
  | 'NO_LINE_ITEMS';

export interface ReviewIssue {
  id: string;
  code: ReviewIssueCode;
  severity: ReviewIssueSeverity;
  field?: string;
  lineNumber?: number;
  message: string;
  expectedValue?: string;
  extractedValue?: string;
}

export interface LineItemRecord {
  id: string;
  lineNumber: number;
  vendorSku: string | null;
  normalizedSku: string | null;
  description: string;
  quantity: string; // Exact decimal string
  rawUom: string | null;
  normalizedUom: string;
  unitPrice: string; // Exact decimal string
  lineTotal: string; // Exact decimal string
  taxRate?: string | null; // Optional exact decimal percentage string e.g. "8.00"
  taxAmount?: string | null; // Optional exact decimal string
  evidence: FieldEvidence;
  mathStatus: 'exact' | 'mismatch';
  mathDelta: string; // Exact decimal string
}

export interface HeaderEvidenceMap {
  vendorName?: FieldEvidence;
  vendorTaxId?: FieldEvidence;
  vendorAddress?: FieldEvidence;
  documentNumber?: FieldEvidence;
  poReference?: FieldEvidence;
  documentDate?: FieldEvidence;
  dueDate?: FieldEvidence;
  subtotal?: FieldEvidence;
  taxAmount?: FieldEvidence;
  shippingAmount?: FieldEvidence;
  discountAmount?: FieldEvidence;
  totalAmount?: FieldEvidence;
}

export interface ExtractionRecord {
  modelUsed: string;
  vendorName: string | null;
  vendorTaxId: string | null;
  vendorAddress: string | null;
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
  fieldEvidence: HeaderEvidenceMap;
  issues: ReviewIssue[];
  mathVerified: boolean;
  lineItems: LineItemRecord[];
  validationStatus?: 'valid' | 'needs_review' | 'invalid';
  averageConfidence?: number | null;
  reviewedByUid?: string | null;
  reviewedByEmail?: string | null;
  reviewedAt?: string | null;
  reviewNotes?: string | null;
}

export interface VendorSearchSource {
  title: string;
  uri: string;
}

export interface VendorVerificationRecord {
  vendorName: string;
  summary: string;
  sources: VendorSearchSource[];
  verifiedAt: string;
  verifiedByEmail: string;
}

export interface DocumentRecord {
  id: string;
  organizationId: string;
  documentType: DocumentType;
  originalFilename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  status: DocumentStatus;
  processingStatus?: ProcessingStatus;
  processingError?: string | null;
  storageProvider?: 'gcs' | 'local_dev';
  storageBucket?: string | null;
  storageObjectKey?: string | null;
  retentionUntil?: string | null;
  primaryApprovedByEmail?: string | null;
  primaryApprovedAt?: string | null;
  exportedBatchCode?: string | null;
  uploadedByEmail: string;
  createdAt: string;
  updatedAt: string;
  previewDataUrl?: string | null;
  sourceUrl?: string | null;
  /** Immutable original AI extraction snapshot preserved separately from human edits */
  originalSnapshot?: ExtractionRecord | null;
  extraction: ExtractionRecord;
  vendorVerification?: VendorVerificationRecord | null;
}

export interface AuditLogRecord {
  id: string;
  organizationId: string;
  actorEmail: string;
  entityType:
    | 'document'
    | 'extraction'
    | 'line_item'
    | 'export'
    | 'export_batch'
    | 'vendor_verification'
    | 'vendor'
    | 'match_result'
    | 'match_run'
    | 'exception'
    | 'approval'
    | 'unit_conversion'
    | 'governance_settings'
    | 'processing_job';
  entityId: string;
  action: string;
  reason: string | null;
  beforeJson: Record<string, unknown> | null;
  afterJson: Record<string, unknown> | null;
  createdAt: string;
}

export interface OrganizationRecord {
  id: string;
  name: string;
  slug: string;
  role: string;
  isDemo?: boolean;
}

export interface UnitConversionRule {
  id: string;
  organizationId: string;
  sku?: string | null; // Optional SKU-specific conversion; null applies globally in org
  fromUom: string;
  toUom: string;
  /** Exact decimal string: 1 fromUom = multiplier toUom (e.g., 1 CS = 12 EA -> "12") */
  multiplier: string;
}

export type ThreeWayLineStatus =
  | 'matched'
  | 'matched_with_tolerance'
  | 'qty_variance'
  | 'price_variance'
  | 'uom_mismatch'
  | 'sku_candidate_review'
  | 'missing_po_line'
  | 'missing_receipt_line'
  | 'partial_receipt';

export interface ThreeWayMatchLine {
  sku: string;
  matchedPoSku: string | null;
  matchMethod: 'exact_sku' | 'description_candidate' | 'unmatched';
  descriptionSimilarity?: number;
  description: string;
  uom: string;
  poUom: string | null;
  receiptUom: string | null;
  uomConversionApplied: string | null;
  poQty: string | null;
  receivedQty: string | null;
  invoicedQty: string | null;
  backorderQty: string | null;
  poUnitPrice: string | null;
  invoicedUnitPrice: string | null;
  qtyVariance: string;
  priceVariance: string;
  amountVariance: string;
  status: ThreeWayLineStatus;
  explanation: string;
}

export interface GeneratedMatchException {
  category: MatchOutcome;
  severity: 'critical' | 'warning';
  documentNumber: string;
  supplierName: string;
  poReference: string;
  amountAffected: string;
  expectedValue: string;
  actualValue: string;
  explanation: string;
  evidence: Record<string, unknown>;
}

export interface ThreeWayMatchResult {
  id?: string;
  poReference: string;
  vendorName: string;
  invoiceDocId: string;
  invoiceNumber: string;
  poDocId: string | null;
  packingSlipDocId: string | null;
  packingSlipDocIds: string[];
  outcome: MatchOutcome;
  /** Backward-compatible summary status for quick badge rendering */
  overallStatus: 'matched' | 'matched_with_tolerance' | 'variance_exception' | 'missing_supporting_docs';
  explanation: string;
  evidence: Record<string, unknown>;
  totalInvoiced: string;
  totalPoExpected: string;
  totalVariance: string;
  taxVariance: string;
  freightVariance: string;
  discountVariance: string;
  lines: ThreeWayMatchLine[];
  exceptions: string[];
  structuredExceptions: GeneratedMatchException[];
  updatedAt?: string;
}

export interface ApExceptionRecord {
  id: string;
  organizationId: string;
  documentId: string;
  matchResultId?: string | null;
  documentNumber: string;
  supplierName: string;
  poReference: string;
  category: MatchOutcome;
  severity: 'critical' | 'warning';
  amountAffected: string;
  expectedValue: string;
  actualValue: string;
  explanation: string;
  evidence: Record<string, unknown>;
  reviewStatus: ExceptionReviewStatus;
  resolutionNotes: string | null;
  resolvedByEmail: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardMetrics {
  totalDocuments: number;
  pendingReview: number;
  exceptionDocuments: number;
  openExceptions: number;
  verifiedInvoicePayables: string;
  verifiedCount: number;
}

export interface ExportItemRecord {
  id: string;
  documentId: string;
  documentNumber: string;
  vendorName: string;
  amount: string;
  currency: string;
  externalTransactionId: string;
  status: 'exported' | 'reconciled' | 'failed';
}

export interface ExportBatchRecord {
  id: string;
  organizationId: string;
  batchCode: string;
  idempotencyKey: string;
  format: 'csv' | 'json';
  status: 'completed' | 'reconciled' | 'failed';
  documentCount: number;
  totalAmount: string;
  payloadSha256: string;
  exportedByEmail: string;
  externalSystemRef?: string | null;
  reconciledAt?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  items: ExportItemRecord[];
}

export interface OrgGovernanceSettings {
  organizationId: string;
  dualApprovalThreshold: string;
  dailyIngestLimit: number;
  dailyTokenBudget: number;
  documentRetentionDays: number;
}

export type ProcessingJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'dead_letter';

export interface ProcessingJobRecord {
  id: string;
  organizationId: string;
  documentId: string;
  idempotencyKey: string;
  jobType: string;
  stage: string;
  status: ProcessingJobStatus;
  attemptCount: number;
  maxAttempts: number;
  lastError: string | null;
  startedAt: string;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
