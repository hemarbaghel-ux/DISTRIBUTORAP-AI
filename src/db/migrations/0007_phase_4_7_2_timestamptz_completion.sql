-- Phase 4.7.2 Historical Data Safety Guard & Remaining TIMESTAMPTZ Completion
-- Runs strictly under migration administrator (`postgres`).
--
-- Purpose:
--   Migration `0006_phase_4_7_1_hardening.sql` converted 18 operational scheduling,
--   lease, retention, and shadow-pilot timestamp columns to TIMESTAMPTZ.
--   PostgreSQL `node-postgres` + Drizzle Pool forces `-c timezone=UTC`, which caused
--   the remaining 39 `TIMESTAMP WITHOUT TIME ZONE` columns (e.g. `audit_logs.created_at`,
--   `documents.primary_approved_at`, `documents.created_at`, `ai_usage_logs.created_at`)
--   to serialize without timezone offsets and be misinterpreted under non-UTC Node TZ
--   (e.g. `-05:30` under `TZ=Asia/Calcutta`).
--
-- Historical Safety Guard:
--   Never blindly shift non-empty legacy rows on a non-UTC PostgreSQL server
--   (`current_setting('TimeZone') <> 'UTC'`) because mixed-origin rows (Drizzle UTC vs
--   PostgreSQL `DEFAULT NOW()` in `Asia/Calcutta`) require manual/log reconciliation first.
--   When all legacy tables are empty (`0` rows), OR PostgreSQL runs in `UTC`, OR an operator
--   explicitly sets `SET LOCAL app.historical_tz_verified = 'utc_confirmed'`, convert every
--   remaining `timestamp without time zone` column to `TIMESTAMPTZ` idempotently.

DO $$
DECLARE
  legacy_tables TEXT[] := ARRAY[
    'ai_usage_logs',
    'approvals',
    'audit_logs',
    'documents',
    'exceptions',
    'export_batches',
    'export_items',
    'extraction_line_items',
    'extraction_results',
    'extractions',
    'goods_receipts',
    'invoice_lines',
    'invoices',
    'match_results',
    'org_governance_settings',
    'organization_members',
    'organizations',
    'products',
    'purchase_order_lines',
    'purchase_orders',
    'receipt_lines',
    'unit_conversions',
    'users',
    'vendor_verifications',
    'vendors'
  ];
  tbl TEXT;
  tbl_count BIGINT;
  total_legacy_rows BIGINT := 0;
  col_rec RECORD;
BEGIN
  FOREACH tbl IN ARRAY legacy_tables LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('SELECT COUNT(*) FROM %I', tbl) INTO tbl_count;
      total_legacy_rows := total_legacy_rows + tbl_count;
    END IF;
  END LOOP;

  IF total_legacy_rows > 0
     AND current_setting('TimeZone') <> 'UTC'
     AND current_setting('app.historical_tz_verified', true) IS DISTINCT FROM 'utc_confirmed' THEN
    RAISE EXCEPTION
      'HISTORICAL_TIMESTAMP_RECONCILIATION_REQUIRED: % legacy row(s) exist while server TimeZone is %. Audit UTC vs local wall-clock provenance before setting app.historical_tz_verified = utc_confirmed.',
      total_legacy_rows,
      current_setting('TimeZone');
  END IF;

  FOR col_rec IN
    SELECT table_name, column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND data_type = 'timestamp without time zone'
    ORDER BY table_name, ordinal_position
  LOOP
    EXECUTE format(
      'ALTER TABLE %I ALTER COLUMN %I TYPE TIMESTAMPTZ USING %I AT TIME ZONE %L',
      col_rec.table_name,
      col_rec.column_name,
      col_rec.column_name,
      'UTC'
    );
  END LOOP;
END $$;
