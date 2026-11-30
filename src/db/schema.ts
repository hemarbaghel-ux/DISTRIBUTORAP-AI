import { relations, sql } from 'drizzle-orm';
import {
  AnyPgColumn,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgPolicy,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

/**
 * PostgreSQL Row-Level Security policy enforcing strict tenant isolation at the database engine layer.
 * Every organization-scoped query runs inside `withOrgRlsContext(orgId)` which sets
 * `set_config('app.current_org_id', orgId, true)` transaction-locally.
 */
function orgRlsPolicy(tableName: string, _orgCol?: AnyPgColumn) {
  const predicate = sql`organization_id = NULLIF(current_setting('app.current_org_id', true), '')::integer`;
  return [
    pgPolicy(`${tableName}_tenant_rls`, {
      as: 'permissive',
      for: 'all',
      to: 'public',
      using: predicate,
      withCheck: predicate,
    }),
  ];
}

// ============================================================================
// Core Identity & Multi-Tenant Organization Isolation
// ============================================================================

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const organizations = pgTable('organizations', {
  id: serial('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  ownerUid: text('owner_uid').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const organizationMembers = pgTable('organization_members', {
  id: serial('id').primaryKey(),
  organizationId: integer('organization_id')
    .references(() => organizations.id, { onDelete: 'cascade' })
    .notNull(),
  userUid: text('user_uid').notNull(),
  role: text('role').notNull().default('ap_reviewer'), // admin | controller | ap_reviewer | ap_clerk | viewer
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const orgGovernanceSettings = pgTable(
  'org_governance_settings',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    dualApprovalThreshold: numeric('dual_approval_threshold', { precision: 14, scale: 4 })
      .notNull()
      .default('10000.0000'),
    dailyIngestLimit: integer('daily_ingest_limit').notNull().default(200),
    dailyTokenBudget: integer('daily_token_budget').notNull().default(500000),
    documentRetentionDays: integer('document_retention_days').notNull().default(2555),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('org_governance_settings', t.organizationId),
);

// ============================================================================
// Master Reference Data (Vendors, Products, Unit Conversions)
// ============================================================================

export const vendors = pgTable(
  'vendors',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    name: text('name').notNull(),
    normalizedName: text('normalized_name').notNull(),
    taxId: text('tax_id'),
    address: text('address'),
    defaultCurrency: text('default_currency').notNull().default('USD'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('vendors', t.organizationId),
);

export const products = pgTable(
  'products',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    vendorId: integer('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    sku: text('sku').notNull(),
    normalizedSku: text('normalized_sku').notNull(),
    description: text('description').notNull(),
    defaultUom: text('default_uom').notNull().default('EA'),
    standardUnitPrice: numeric('standard_unit_price', { precision: 14, scale: 4 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('products', t.organizationId),
);

export const unitConversions = pgTable(
  'unit_conversions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    productId: integer('product_id').references(() => products.id, { onDelete: 'set null' }),
    sku: text('sku'),
    fromUom: text('from_uom').notNull(),
    toUom: text('to_uom').notNull(),
    multiplier: numeric('multiplier', { precision: 14, scale: 4 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('unit_conversions', t.organizationId),
);

// ============================================================================
// Immutable Document Storage & AI Extraction Preservation
// ============================================================================

export const documents = pgTable(
  'documents',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentType: text('document_type').notNull(), // invoice | purchase_order | packing_slip
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type').notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull(),
    sha256Hash: text('sha256_hash').notNull(),
    storagePath: text('storage_path').notNull(),
    storageProvider: text('storage_provider').notNull().default('local_dev'), // gcs | local_dev
    storageBucket: text('storage_bucket'),
    storageGeneration: text('storage_generation'),
    retentionUntil: timestamp('retention_until', { withTimezone: true }),
    pageCount: integer('page_count').notNull().default(1),
    securityFlagsJson: jsonb('security_flags_json').notNull().default([]),
    status: text('status').notNull().default('needs_review'), // ingested | processing | needs_review | exception | pending_second_approval | verified | rejected
    processingStatus: text('processing_status').notNull().default('completed'), // uploaded | extracting | extracted | matching | completed | failed
    processingError: text('processing_error'),
    primaryApprovedByUid: text('primary_approved_by_uid'),
    primaryApprovedByEmail: text('primary_approved_by_email'),
    primaryApprovedAt: timestamp('primary_approved_at', { withTimezone: true }),
    uploadedByUid: text('uploaded_by_uid').notNull(),
    uploadedByEmail: text('uploaded_by_email').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('documents', t.organizationId),
);

export const extractionResults = pgTable(
  'extraction_results',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    modelUsed: text('model_used').notNull(),
    rawExtractionJson: jsonb('raw_extraction_json').notNull(),
    fieldEvidenceJson: jsonb('field_evidence_json').notNull().default({}),
    averageConfidence: numeric('average_confidence', { precision: 5, scale: 4 }),
    validationStatus: text('validation_status').notNull().default('needs_review'),
    issuesJson: jsonb('issues_json').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('extraction_results', t.organizationId),
);

export const extractions = pgTable(
  'extractions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    modelUsed: text('model_used').notNull(),
    vendorName: text('vendor_name'),
    vendorTaxId: text('vendor_tax_id'),
    vendorAddress: text('vendor_address'),
    documentNumber: text('document_number'),
    poReference: text('po_reference'),
    documentDate: text('document_date'),
    dueDate: text('due_date'),
    currency: text('currency').notNull().default('USD'),
    subtotal: numeric('subtotal', { precision: 14, scale: 4 }),
    taxAmount: numeric('tax_amount', { precision: 14, scale: 4 }),
    shippingAmount: numeric('shipping_amount', { precision: 14, scale: 4 }),
    discountAmount: numeric('discount_amount', { precision: 14, scale: 4 }),
    totalAmount: numeric('total_amount', { precision: 14, scale: 4 }),
    fieldEvidenceJson: jsonb('field_evidence_json').notNull().default({}),
    issuesJson: jsonb('issues_json').notNull().default([]),
    mathVerified: boolean('math_verified').notNull().default(false),
    reviewedByUid: text('reviewed_by_uid'),
    reviewedByEmail: text('reviewed_by_email'),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewNotes: text('review_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('extractions', t.organizationId),
);

export const extractionLineItems = pgTable(
  'extraction_line_items',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    extractionId: integer('extraction_id')
      .references(() => extractions.id, { onDelete: 'cascade' })
      .notNull(),
    lineNumber: integer('line_number').notNull(),
    vendorSku: text('vendor_sku'),
    normalizedSku: text('normalized_sku'),
    description: text('description').notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 4 }).notNull(),
    rawUom: text('raw_uom'),
    normalizedUom: text('normalized_uom').notNull().default('EA'),
    unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
    lineTotal: numeric('line_total', { precision: 14, scale: 4 }).notNull(),
    taxRate: numeric('tax_rate', { precision: 7, scale: 4 }),
    taxAmount: numeric('tax_amount', { precision: 14, scale: 4 }),
    evidenceJson: jsonb('evidence_json').notNull().default({}),
    mathStatus: text('math_status').notNull().default('exact'),
    mathDelta: numeric('math_delta', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('extraction_line_items', t.organizationId),
);

// ============================================================================
// Structured Financial Transaction Tables (POs, Goods Receipts, Invoices)
// ============================================================================

export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    vendorId: integer('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    poNumber: text('po_number'),
    orderDate: text('order_date'),
    expectedDate: text('expected_date'),
    currency: text('currency').notNull().default('USD'),
    subtotal: numeric('subtotal', { precision: 14, scale: 4 }),
    taxAmount: numeric('tax_amount', { precision: 14, scale: 4 }),
    freightAmount: numeric('freight_amount', { precision: 14, scale: 4 }),
    discountAmount: numeric('discount_amount', { precision: 14, scale: 4 }),
    totalAmount: numeric('total_amount', { precision: 14, scale: 4 }),
    status: text('status').notNull().default('open'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('purchase_orders', t.organizationId),
);

export const purchaseOrderLines = pgTable(
  'purchase_order_lines',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    purchaseOrderId: integer('purchase_order_id')
      .references(() => purchaseOrders.id, { onDelete: 'cascade' })
      .notNull(),
    lineNumber: integer('line_number').notNull(),
    sku: text('sku'),
    normalizedSku: text('normalized_sku'),
    description: text('description').notNull(),
    orderedQuantity: numeric('ordered_quantity', { precision: 14, scale: 4 }).notNull(),
    uom: text('uom').notNull().default('EA'),
    unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
    extendedPrice: numeric('extended_price', { precision: 14, scale: 4 }).notNull(),
    taxAmount: numeric('tax_amount', { precision: 14, scale: 4 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('purchase_order_lines', t.organizationId),
);

export const goodsReceipts = pgTable(
  'goods_receipts',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    vendorId: integer('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    purchaseOrderId: integer('purchase_order_id').references(() => purchaseOrders.id, {
      onDelete: 'set null',
    }),
    receiptNumber: text('receipt_number'),
    poReference: text('po_reference'),
    receiptDate: text('receipt_date'),
    status: text('status').notNull().default('received'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('goods_receipts', t.organizationId),
);

export const receiptLines = pgTable(
  'receipt_lines',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    goodsReceiptId: integer('goods_receipt_id')
      .references(() => goodsReceipts.id, { onDelete: 'cascade' })
      .notNull(),
    lineNumber: integer('line_number').notNull(),
    sku: text('sku'),
    normalizedSku: text('normalized_sku'),
    description: text('description').notNull(),
    receivedQuantity: numeric('received_quantity', { precision: 14, scale: 4 }).notNull(),
    uom: text('uom').notNull().default('EA'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('receipt_lines', t.organizationId),
);

export const invoices = pgTable(
  'invoices',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    vendorId: integer('vendor_id').references(() => vendors.id, { onDelete: 'set null' }),
    purchaseOrderId: integer('purchase_order_id').references(() => purchaseOrders.id, {
      onDelete: 'set null',
    }),
    invoiceNumber: text('invoice_number'),
    poReference: text('po_reference'),
    invoiceDate: text('invoice_date'),
    dueDate: text('due_date'),
    currency: text('currency').notNull().default('USD'),
    subtotal: numeric('subtotal', { precision: 14, scale: 4 }),
    taxAmount: numeric('tax_amount', { precision: 14, scale: 4 }),
    freightAmount: numeric('freight_amount', { precision: 14, scale: 4 }),
    discountAmount: numeric('discount_amount', { precision: 14, scale: 4 }),
    totalAmount: numeric('total_amount', { precision: 14, scale: 4 }),
    status: text('status').notNull().default('needs_review'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('invoices', t.organizationId),
);

export const invoiceLines = pgTable(
  'invoice_lines',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    invoiceId: integer('invoice_id')
      .references(() => invoices.id, { onDelete: 'cascade' })
      .notNull(),
    lineNumber: integer('line_number').notNull(),
    sku: text('sku'),
    normalizedSku: text('normalized_sku'),
    description: text('description').notNull(),
    quantity: numeric('quantity', { precision: 14, scale: 4 }).notNull(),
    uom: text('uom').notNull().default('EA'),
    unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
    extendedPrice: numeric('extended_price', { precision: 14, scale: 4 }).notNull(),
    taxRate: numeric('tax_rate', { precision: 7, scale: 4 }),
    taxAmount: numeric('tax_amount', { precision: 14, scale: 4 }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('invoice_lines', t.organizationId),
);

// ============================================================================
// Matching, Exceptions, Approvals, Audit Logs, Jobs, Usage & Export Governance
// ============================================================================

export const matchResults = pgTable(
  'match_results',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    invoiceId: integer('invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
    purchaseOrderId: integer('purchase_order_id').references(() => purchaseOrders.id, {
      onDelete: 'set null',
    }),
    poDocumentId: integer('po_document_id').references(() => documents.id, { onDelete: 'set null' }),
    goodsReceiptDocIdsJson: jsonb('goods_receipt_doc_ids_json').notNull().default([]),
    outcome: text('outcome').notNull(),
    overallStatus: text('overall_status').notNull(),
    explanation: text('explanation').notNull(),
    evidenceJson: jsonb('evidence_json').notNull().default({}),
    totalInvoiced: numeric('total_invoiced', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    totalPoExpected: numeric('total_po_expected', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    totalVariance: numeric('total_variance', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    taxVariance: numeric('tax_variance', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    freightVariance: numeric('freight_variance', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    discountVariance: numeric('discount_variance', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    lineResultsJson: jsonb('line_results_json').notNull().default([]),
    toleranceConfigJson: jsonb('tolerance_config_json').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('match_results', t.organizationId),
);

export const exceptions = pgTable(
  'exceptions',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull(),
    invoiceId: integer('invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
    matchResultId: integer('match_result_id').references(() => matchResults.id, {
      onDelete: 'set null',
    }),
    documentNumber: text('document_number').notNull(),
    supplierName: text('supplier_name').notNull(),
    poReference: text('po_reference').notNull(),
    category: text('category').notNull(),
    severity: text('severity').notNull().default('critical'),
    amountAffected: numeric('amount_affected', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    expectedValue: text('expected_value').notNull(),
    actualValue: text('actual_value').notNull(),
    explanation: text('explanation').notNull(),
    evidenceJson: jsonb('evidence_json').notNull().default({}),
    reviewStatus: text('review_status').notNull().default('open'),
    resolutionNotes: text('resolution_notes'),
    resolvedByUid: text('resolved_by_uid'),
    resolvedByEmail: text('resolved_by_email'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('exceptions', t.organizationId),
);

export const approvals = pgTable(
  'approvals',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull(),
    invoiceId: integer('invoice_id').references(() => invoices.id, { onDelete: 'set null' }),
    exceptionId: integer('exception_id').references(() => exceptions.id, { onDelete: 'set null' }),
    decision: text('decision').notNull(), // primary_approved | verified | exception | rejected | exception_resolved | exception_overridden
    approvalStage: text('approval_stage').notNull().default('final_approved'),
    actorUid: text('actor_uid').notNull(),
    actorEmail: text('actor_email').notNull(),
    notes: text('notes').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('approvals', t.organizationId),
);

export const vendorVerifications = pgTable(
  'vendor_verifications',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id').references(() => documents.id, { onDelete: 'set null' }),
    vendorName: text('vendor_name').notNull(),
    summary: text('summary').notNull(),
    sourcesJson: jsonb('sources_json').notNull().default([]),
    verifiedByUid: text('verified_by_uid').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('vendor_verifications', t.organizationId),
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    actorUid: text('actor_uid').notNull(),
    actorEmail: text('actor_email').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    action: text('action').notNull(),
    reason: text('reason'),
    beforeJson: jsonb('before_json'),
    afterJson: jsonb('after_json'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('audit_logs', t.organizationId),
);

export const processingJobs = pgTable(
  'processing_jobs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull()
      .unique(),
    idempotencyKey: text('idempotency_key').notNull(),
    jobType: text('job_type').notNull().default('document_extraction'),
    stage: text('stage').notNull().default('stored'), // stored | extracting | reconciling | completed | failed
    status: text('status').notNull().default('queued'), // queued | running | completed | failed
    attemptCount: integer('attempt_count').notNull().default(1),
    maxAttempts: integer('max_attempts').notNull().default(3),
    lastError: text('last_error'),
    workerInstanceId: text('worker_instance_id'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
    nextRetryAt: timestamp('next_retry_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('processing_jobs_org_idemp_idx').on(t.organizationId, t.idempotencyKey),
    index('processing_jobs_claimable_idx').on(
      t.organizationId,
      t.status,
      t.leaseExpiresAt,
      t.nextRetryAt,
    ),
    ...orgRlsPolicy('processing_jobs', t.organizationId),
  ],
);

export const aiUsageLogs = pgTable(
  'ai_usage_logs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id').references(() => documents.id, { onDelete: 'set null' }),
    operation: text('operation').notNull(), // extract_document | verify_vendor
    model: text('model').notNull(),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    totalTokens: integer('total_tokens').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    attempts: integer('attempts').notNull().default(1),
    status: text('status').notNull().default('success'), // success | error
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('ai_usage_logs', t.organizationId),
);

export const exportBatches = pgTable(
  'export_batches',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    batchCode: text('batch_code').notNull().unique(),
    idempotencyKey: text('idempotency_key').notNull(),
    format: text('format').notNull(), // csv | json
    status: text('status').notNull().default('completed'), // completed | reconciled | failed
    documentCount: integer('document_count').notNull().default(0),
    totalAmount: numeric('total_amount', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    payloadSha256: text('payload_sha256').notNull(),
    payloadText: text('payload_text').notNull(),
    exportedByUid: text('exported_by_uid').notNull(),
    exportedByEmail: text('exported_by_email').notNull(),
    externalSystemRef: text('external_system_ref'),
    reconciledByUid: text('reconciled_by_uid'),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('export_batches_org_idemp_idx').on(t.organizationId, t.idempotencyKey),
    ...orgRlsPolicy('export_batches', t.organizationId),
  ],
);

export const exportItems = pgTable(
  'export_items',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    batchId: integer('batch_id')
      .references(() => exportBatches.id, { onDelete: 'cascade' })
      .notNull(),
    documentId: integer('document_id')
      .references(() => documents.id, { onDelete: 'cascade' })
      .notNull(),
    documentNumber: text('document_number').notNull(),
    vendorName: text('vendor_name').notNull(),
    amount: numeric('amount', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    currency: text('currency').notNull().default('USD'),
    externalTransactionId: text('external_transaction_id').notNull(),
    status: text('status').notNull().default('exported'), // exported | reconciled | failed
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('export_items', t.organizationId),
);

// ============================================================================
// Phase 4.6 — Cloud-Ready Shadow Pilot Persistence (Additive Tenant Tables)
// Uses ON DELETE RESTRICT on organization/document retention links and
// preserves immutable raw AI extraction snapshots & historical audit logs.
// ============================================================================

export const shadowPartnerOnboardings = pgTable(
  'shadow_partner_onboardings',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'restrict' })
      .notNull(),
    partnerSlug: text('partner_slug').notNull(),
    version: integer('version').notNull().default(1),
    isActive: boolean('is_active').notNull().default(true),
    discoveryBaselineJson: jsonb('discovery_baseline'),
    onboardingChecklistJson: jsonb('onboarding_checklist').notNull(),
    authorizedCustomerRepresentative: text('authorized_customer_representative').notNull(),
    customerRepTitle: text('customer_rep_title').notNull().default(''),
    customerAdminEmailsJson: jsonb('customer_admin_emails').notNull().default([]),
    dpaReference: text('dpa_reference'),
    dpaExecutedAt: timestamp('dpa_executed_at', { withTimezone: true }),
    retentionDays: integer('retention_days').notNull().default(90),
    acceptanceTargetsJson: jsonb('acceptance_targets_json').notNull(),
    status: text('status').notNull().default('discovery'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('shadow_onboardings_active_org_idx')
      .on(t.organizationId)
      .where(sql`${t.isActive} = true`),
    ...orgRlsPolicy('shadow_partner_onboardings', t.organizationId),
  ],
);

export const shadowPilotDocuments = pgTable(
  'shadow_pilot_documents',
  {
    id: serial('id').primaryKey(),
    shadowDocUid: text('shadow_doc_uid').notNull().unique(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'restrict' })
      .notNull(),
    packetId: text('packet_id').notNull(),
    documentType: text('document_type').notNull(),
    originalFilename: text('original_filename').notNull(),
    mimeType: text('mime_type').notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull().default(0),
    sha256Hash: text('sha256_hash').notNull(),
    storageProvider: text('storage_provider').notNull().default('local_dev'),
    storageBucket: text('storage_bucket'),
    storageObjectKey: text('storage_object_key').notNull(),
    storageGeneration: text('storage_generation'),
    uploadState: text('upload_state').notNull().default('uploading'), // uploading | committed | upload_failed | orphan_cleaned | soft_deleted
    idempotencyKey: text('idempotency_key'),
    retentionUntil: timestamp('retention_until', { withTimezone: true }).notNull(),
    pageCount: integer('page_count').notNull().default(1),
    provenanceJson: jsonb('provenance_json').notNull(),
    rawAiExtractionJson: jsonb('raw_ai_extraction_json'),
    aiUsageJson: jsonb('ai_usage_json'),
    correctedExtractionJson: jsonb('corrected_extraction_json'),
    humanGroundTruthJson: jsonb('human_ground_truth_json'),
    validationOutcomeJson: jsonb('validation_outcome_json'),
    alternateModelRunsJson: jsonb('alternate_model_runs_json'),
    autonomousPostingBlocked: boolean('autonomous_posting_blocked').notNull().default(true),
    processingStatus: text('processing_status').notNull().default('uploading'),
    softDeletedAt: timestamp('soft_deleted_at', { withTimezone: true }),
    softDeletedByUid: text('soft_deleted_by_uid'),
    softDeletionReason: text('soft_deletion_reason'),
    legalHold: boolean('legal_hold').notNull().default(false),
    deletionAttempts: integer('deletion_attempts').notNull().default(0),
    lastDeletionError: text('last_deletion_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('shadow_docs_org_idemp_idx')
      .on(t.organizationId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    ...orgRlsPolicy('shadow_pilot_documents', t.organizationId),
  ],
);

export const shadowPilotRuns = pgTable(
  'shadow_pilot_runs',
  {
    id: serial('id').primaryKey(),
    runId: text('run_id').notNull(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'restrict' })
      .notNull(),
    evaluationReportJson: jsonb('evaluation_report_json').notNull(),
    roiReportJson: jsonb('roi_report_json'),
    acceptanceEvaluationJson: jsonb('acceptance_evaluation_json'),
    modelInfoJson: jsonb('model_info_json').notNull().default({}),
    datasetVersion: text('dataset_version').notNull().default('shadow-pilot'),
    runStatus: text('run_status').notNull().default('completed'),
    autonomousPostingEnabled: boolean('autonomous_posting_enabled').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('shadow_runs_org_run_idx').on(t.organizationId, t.runId),
    ...orgRlsPolicy('shadow_pilot_runs', t.organizationId),
  ],
);

export const shadowPilotAuditLogs = pgTable(
  'shadow_pilot_audit_logs',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'restrict' })
      .notNull(),
    shadowDocumentId: integer('shadow_document_id').references(() => shadowPilotDocuments.id, {
      onDelete: 'restrict',
    }),
    actorUid: text('actor_uid').notNull(),
    actorEmail: text('actor_email').notNull(),
    action: text('action').notNull(),
    reason: text('reason'),
    metadataJson: jsonb('metadata_json').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => orgRlsPolicy('shadow_pilot_audit_logs', t.organizationId),
);

export const operationalTelemetryEvents = pgTable(
  'operational_telemetry_events',
  {
    id: serial('id').primaryKey(),
    organizationId: integer('organization_id')
      .references(() => organizations.id, { onDelete: 'cascade' })
      .notNull(),
    eventCategory: text('event_category').notNull(),
    eventCode: text('event_code').notNull(),
    statusCode: integer('status_code'),
    durationMs: integer('duration_ms'),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('op_telemetry_org_idemp_idx')
      .on(t.organizationId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    index('op_telemetry_org_cat_created_idx').on(t.organizationId, t.eventCategory, t.createdAt),
    ...orgRlsPolicy('operational_telemetry_events', t.organizationId),
  ],
);

// ============================================================================
// Drizzle Relations
// ============================================================================

export const organizationsRelations = relations(organizations, ({ one, many }) => ({
  governance: one(orgGovernanceSettings, {
    fields: [organizations.id],
    references: [orgGovernanceSettings.organizationId],
  }),
  members: many(organizationMembers),
  vendors: many(vendors),
  products: many(products),
  unitConversions: many(unitConversions),
  documents: many(documents),
  purchaseOrders: many(purchaseOrders),
  goodsReceipts: many(goodsReceipts),
  invoices: many(invoices),
  matchResults: many(matchResults),
  exceptions: many(exceptions),
  approvals: many(approvals),
  auditLogs: many(auditLogs),
  processingJobs: many(processingJobs),
  aiUsageLogs: many(aiUsageLogs),
  exportBatches: many(exportBatches),
}));

export const documentsRelations = relations(documents, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [documents.organizationId],
    references: [organizations.id],
  }),
  extraction: one(extractions, {
    fields: [documents.id],
    references: [extractions.documentId],
  }),
  extractionResult: one(extractionResults, {
    fields: [documents.id],
    references: [extractionResults.documentId],
  }),
  matchResult: one(matchResults, {
    fields: [documents.id],
    references: [matchResults.documentId],
  }),
  processingJob: one(processingJobs, {
    fields: [documents.id],
    references: [processingJobs.documentId],
  }),
  exceptions: many(exceptions),
  approvals: many(approvals),
}));

export const extractionsRelations = relations(extractions, ({ one, many }) => ({
  document: one(documents, {
    fields: [extractions.documentId],
    references: [documents.id],
  }),
  lineItems: many(extractionLineItems),
}));

export const extractionLineItemsRelations = relations(extractionLineItems, ({ one }) => ({
  extraction: one(extractions, {
    fields: [extractionLineItems.extractionId],
    references: [extractions.id],
  }),
}));

export const exportBatchesRelations = relations(exportBatches, ({ many }) => ({
  items: many(exportItems),
}));

export const exportItemsRelations = relations(exportItems, ({ one }) => ({
  batch: one(exportBatches, {
    fields: [exportItems.batchId],
    references: [exportBatches.id],
  }),
  document: one(documents, {
    fields: [exportItems.documentId],
    references: [documents.id],
  }),
}));
