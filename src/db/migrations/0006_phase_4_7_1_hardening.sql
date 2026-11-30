-- Phase 4.7.1 Additive & Timezone-Hardening Migration
-- Runs strictly under migration administrator (`postgres`).
-- Establishes UTC TIMESTAMPTZ precision on operational lease, retry, retention, legal-hold,
-- and audit columns (preserving historical UTC instants via AT TIME ZONE 'UTC') and adds
-- tenant-isolated PostgreSQL distributed telemetry persistence.

-- 1. Convert operational lease, retry, retention, and shadow-pilot timestamps to TIMESTAMPTZ
-- Explicit conversion assumption: all Drizzle-serialized application timestamps and empty-at-rest
-- operational scheduling columns store UTC wall-clock values.
ALTER TABLE documents
  ALTER COLUMN retention_until TYPE TIMESTAMPTZ USING retention_until AT TIME ZONE 'UTC';

ALTER TABLE processing_jobs
  ALTER COLUMN started_at TYPE TIMESTAMPTZ USING started_at AT TIME ZONE 'UTC',
  ALTER COLUMN completed_at TYPE TIMESTAMPTZ USING completed_at AT TIME ZONE 'UTC',
  ALTER COLUMN lease_expires_at TYPE TIMESTAMPTZ USING lease_expires_at AT TIME ZONE 'UTC',
  ALTER COLUMN heartbeat_at TYPE TIMESTAMPTZ USING heartbeat_at AT TIME ZONE 'UTC',
  ALTER COLUMN next_retry_at TYPE TIMESTAMPTZ USING next_retry_at AT TIME ZONE 'UTC',
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';

ALTER TABLE shadow_partner_onboardings
  ALTER COLUMN dpa_executed_at TYPE TIMESTAMPTZ USING dpa_executed_at AT TIME ZONE 'UTC',
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';

ALTER TABLE shadow_pilot_documents
  ALTER COLUMN retention_until TYPE TIMESTAMPTZ USING retention_until AT TIME ZONE 'UTC',
  ALTER COLUMN soft_deleted_at TYPE TIMESTAMPTZ USING soft_deleted_at AT TIME ZONE 'UTC',
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';

ALTER TABLE shadow_pilot_runs
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC',
  ALTER COLUMN updated_at TYPE TIMESTAMPTZ USING updated_at AT TIME ZONE 'UTC';

ALTER TABLE shadow_pilot_audit_logs
  ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at AT TIME ZONE 'UTC';

-- Trigger `enforce_shadow_document_retention()` now compares TIMESTAMPTZ vs NOW() (both UTC instant)
-- so behavior is invariant across any PostgreSQL session `TimeZone` (`UTC`, `Asia/Calcutta`, etc.).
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

-- 2. Distributed PostgreSQL-backed Operational & Security Telemetry Table (Workstream 3)
CREATE TABLE IF NOT EXISTS operational_telemetry_events (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  event_category TEXT NOT NULL, -- api_request | security_denial | upload | reconciliation
  event_code TEXT NOT NULL,
  status_code INTEGER,
  duration_ms INTEGER,
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS op_telemetry_org_idemp_idx
  ON operational_telemetry_events (organization_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS op_telemetry_org_cat_created_idx
  ON operational_telemetry_events (organization_id, event_category, created_at DESC);

ALTER TABLE operational_telemetry_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE operational_telemetry_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS operational_telemetry_events_tenant_rls ON operational_telemetry_events;
CREATE POLICY operational_telemetry_events_tenant_rls ON operational_telemetry_events
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING (organization_id = NULLIF(current_setting('app.current_org_id', true), '')::integer)
  WITH CHECK (organization_id = NULLIF(current_setting('app.current_org_id', true), '')::integer);

REVOKE ALL ON TABLE operational_telemetry_events FROM PUBLIC;
GRANT SELECT, INSERT ON TABLE operational_telemetry_events TO ai_studio_app_user;
GRANT USAGE, SELECT ON SEQUENCE operational_telemetry_events_id_seq TO ai_studio_app_user;
