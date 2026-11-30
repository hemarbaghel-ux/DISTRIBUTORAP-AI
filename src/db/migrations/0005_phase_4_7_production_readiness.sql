-- Phase 4.7 Additive Migration: Production Infrastructure, Multi-Instance Worker Leases & Storage Hardening
-- Runs strictly under migration administrator (`postgres`).
-- Preserves all existing 30 tables, RLS policies, and application records.

-- 1. Multi-instance distributed worker lease & backoff columns on processing_jobs (additive only)
ALTER TABLE processing_jobs
  ADD COLUMN IF NOT EXISTS worker_instance_id TEXT,
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMP,
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMP;

CREATE INDEX IF NOT EXISTS processing_jobs_claimable_idx
  ON processing_jobs (organization_id, status, lease_expires_at, next_retry_at);

-- 2. Legal hold & operational readiness columns on shadow_pilot_documents (additive only)
ALTER TABLE shadow_pilot_documents
  ADD COLUMN IF NOT EXISTS legal_hold BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS deletion_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_deletion_error TEXT;

-- Update retention delete trigger to enforce legal_hold in addition to retention_until
CREATE OR REPLACE FUNCTION enforce_shadow_document_retention()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF current_user = 'postgres'
     AND current_setting('app.shadow_governance_purge', true) = 'authorized' THEN
    RETURN OLD;
  END IF;

  IF OLD.legal_hold = TRUE THEN
    RAISE EXCEPTION 'LEGAL_HOLD_ACTIVE: shadow_pilot_documents row % is under legal/compliance hold.', OLD.shadow_doc_uid;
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

-- 3. Trusted PostgreSQL RBAC Security Boundary (do not rely solely on session GUCs):
-- Runtime role (`ai_studio_app_user`) performs soft deletions via UPDATE only; physical DELETE
-- on shadow_pilot_documents & shadow_partner_onboardings is revoked at PostgreSQL RBAC level.
REVOKE DELETE ON TABLE shadow_pilot_documents FROM ai_studio_app_user;
REVOKE DELETE ON TABLE shadow_partner_onboardings FROM ai_studio_app_user;
