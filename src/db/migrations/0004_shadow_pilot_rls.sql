-- Phase 4.6 Additive Migration: Cloud-Ready Shadow Pilot Persistence & Immutability
-- Runs strictly under migration administrator (`postgres`), never altering existing 26 tables
-- or `0003_rls_policies.sql`. Grants DML-only privileges to `ai_studio_app_user`.

CREATE TABLE IF NOT EXISTS shadow_partner_onboardings (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  partner_slug TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  discovery_baseline JSONB,
  onboarding_checklist JSONB NOT NULL,
  authorized_customer_representative TEXT NOT NULL,
  customer_rep_title TEXT NOT NULL DEFAULT '',
  customer_admin_emails JSONB NOT NULL DEFAULT '[]'::jsonb,
  dpa_reference TEXT,
  dpa_executed_at TIMESTAMP,
  retention_days INTEGER NOT NULL DEFAULT 90,
  acceptance_targets_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'discovery',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS shadow_onboardings_active_org_idx
  ON shadow_partner_onboardings (organization_id)
  WHERE is_active = TRUE;

CREATE TABLE IF NOT EXISTS shadow_pilot_documents (
  id SERIAL PRIMARY KEY,
  shadow_doc_uid TEXT NOT NULL UNIQUE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  packet_id TEXT NOT NULL,
  document_type TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256_hash TEXT NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'local_dev',
  storage_bucket TEXT,
  storage_object_key TEXT NOT NULL,
  storage_generation TEXT,
  upload_state TEXT NOT NULL DEFAULT 'uploading',
  idempotency_key TEXT,
  retention_until TIMESTAMP NOT NULL,
  page_count INTEGER NOT NULL DEFAULT 1,
  provenance_json JSONB NOT NULL,
  raw_ai_extraction_json JSONB,
  ai_usage_json JSONB,
  corrected_extraction_json JSONB,
  human_ground_truth_json JSONB,
  validation_outcome_json JSONB,
  alternate_model_runs_json JSONB,
  autonomous_posting_blocked BOOLEAN NOT NULL DEFAULT TRUE CHECK (autonomous_posting_blocked = TRUE),
  processing_status TEXT NOT NULL DEFAULT 'uploading',
  soft_deleted_at TIMESTAMP,
  soft_deleted_by_uid TEXT,
  soft_deletion_reason TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS shadow_docs_org_idemp_idx
  ON shadow_pilot_documents (organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS shadow_docs_org_packet_idx
  ON shadow_pilot_documents (organization_id, packet_id);

CREATE TABLE IF NOT EXISTS shadow_pilot_runs (
  id SERIAL PRIMARY KEY,
  run_id TEXT NOT NULL,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  evaluation_report_json JSONB NOT NULL,
  roi_report_json JSONB,
  acceptance_evaluation_json JSONB,
  model_info_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  dataset_version TEXT NOT NULL DEFAULT 'shadow-pilot',
  run_status TEXT NOT NULL DEFAULT 'completed',
  autonomous_posting_enabled BOOLEAN NOT NULL DEFAULT FALSE CHECK (autonomous_posting_enabled = FALSE),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT shadow_runs_org_run_idx UNIQUE (organization_id, run_id)
);

CREATE TABLE IF NOT EXISTS shadow_pilot_audit_logs (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  shadow_document_id INTEGER REFERENCES shadow_pilot_documents(id) ON DELETE RESTRICT,
  actor_uid TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  action TEXT NOT NULL,
  reason TEXT,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS shadow_audit_org_created_idx
  ON shadow_pilot_audit_logs (organization_id, created_at DESC);

-- ============================================================================
-- Milestone 2 — Database-Level Immutability & Retention Protection Triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION enforce_shadow_raw_extraction_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.raw_ai_extraction_json IS NOT NULL
     AND NEW.raw_ai_extraction_json IS DISTINCT FROM OLD.raw_ai_extraction_json THEN
    RAISE EXCEPTION 'IMMUTABLE_RAW_EXTRACTION: raw_ai_extraction_json cannot be altered once recorded.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shadow_doc_immutable_raw_extraction ON shadow_pilot_documents;
CREATE TRIGGER trg_shadow_doc_immutable_raw_extraction
  BEFORE UPDATE ON shadow_pilot_documents
  FOR EACH ROW
  EXECUTE FUNCTION enforce_shadow_raw_extraction_immutability();

CREATE OR REPLACE FUNCTION enforce_shadow_document_retention()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user = 'postgres'
     AND current_setting('app.shadow_governance_purge', true) = 'authorized' THEN
    RETURN OLD;
  END IF;

  IF OLD.retention_until > NOW() THEN
    RAISE EXCEPTION 'RETENTION_LOCK_ACTIVE: shadow_pilot_documents row % is retention-locked until %.', OLD.shadow_doc_uid, OLD.retention_until;
  END IF;

  IF current_setting('app.shadow_retention_override', true) IS DISTINCT FROM 'expired_purge' THEN
    RAISE EXCEPTION 'RESTRICTED_DOCUMENT_DELETION: use soft deletion or an explicitly audited governance retention purge.';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_shadow_doc_retention_delete ON shadow_pilot_documents;
CREATE TRIGGER trg_shadow_doc_retention_delete
  BEFORE DELETE ON shadow_pilot_documents
  FOR EACH ROW
  EXECUTE FUNCTION enforce_shadow_document_retention();

CREATE OR REPLACE FUNCTION enforce_shadow_audit_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'IMMUTABLE_AUDIT_LOG: historical shadow_pilot_audit_logs cannot be modified.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF current_user = 'postgres'
       AND current_setting('app.shadow_governance_purge', true) = 'authorized' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'IMMUTABLE_AUDIT_LOG: historical shadow_pilot_audit_logs cannot be deleted by runtime role.';
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_shadow_audit_immutable ON shadow_pilot_audit_logs;
CREATE TRIGGER trg_shadow_audit_immutable
  BEFORE UPDATE OR DELETE ON shadow_pilot_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION enforce_shadow_audit_immutability();

-- ============================================================================
-- Milestone 3 — Tenant Row-Level Security & Least-Privilege DML Grants
-- ============================================================================

DO $$
DECLARE
  tbl TEXT;
  shadow_tables TEXT[] := ARRAY[
    'shadow_partner_onboardings',
    'shadow_pilot_documents',
    'shadow_pilot_runs',
    'shadow_pilot_audit_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY shadow_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I;', tbl || '_tenant_rls', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON %I AS PERMISSIVE FOR ALL TO PUBLIC USING (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::integer) WITH CHECK (organization_id = NULLIF(current_setting(''app.current_org_id'', true), '''')::integer);',
      tbl || '_tenant_rls',
      tbl
    );
  END LOOP;
END $$;

REVOKE ALL ON TABLE
  shadow_partner_onboardings,
  shadow_pilot_documents,
  shadow_pilot_runs,
  shadow_pilot_audit_logs
FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  shadow_partner_onboardings,
  shadow_pilot_documents,
  shadow_pilot_runs,
  shadow_pilot_audit_logs
TO ai_studio_app_user;

-- Note: runtime role needs INSERT + SELECT on shadow_pilot_audit_logs; UPDATE/DELETE blocked by trigger anyway.
REVOKE UPDATE, DELETE ON TABLE shadow_pilot_audit_logs FROM ai_studio_app_user;

GRANT USAGE, SELECT ON SEQUENCE
  shadow_partner_onboardings_id_seq,
  shadow_pilot_documents_id_seq,
  shadow_pilot_runs_id_seq,
  shadow_pilot_audit_logs_id_seq
TO ai_studio_app_user;
