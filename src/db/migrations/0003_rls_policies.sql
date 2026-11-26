-- Phase 3 Migration: Enforce PostgreSQL Row-Level Security (RLS) tenant isolation predicates
-- Complements Drizzle ORM pgPolicy declarations in src/db/schema.ts.
-- Safe to re-run idempotently; rollback script drops policies without touching data.

DO $$
DECLARE
  tbl TEXT;
  tenant_tables TEXT[] := ARRAY[
    'org_governance_settings',
    'vendors',
    'products',
    'unit_conversions',
    'documents',
    'extraction_results',
    'extractions',
    'extraction_line_items',
    'purchase_orders',
    'purchase_order_lines',
    'goods_receipts',
    'receipt_lines',
    'invoices',
    'invoice_lines',
    'match_results',
    'exceptions',
    'approvals',
    'vendor_verifications',
    'audit_logs',
    'processing_jobs',
    'ai_usage_logs',
    'export_batches',
    'export_items'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format(
      'ALTER POLICY %I ON %I USING (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::integer) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::integer);',
      tbl || '_tenant_rls',
      tbl
    );
  END LOOP;
END $$;
