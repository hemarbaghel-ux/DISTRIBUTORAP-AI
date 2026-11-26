# DistributorAP AI — Database Backup & Disaster Recovery Runbook

## 1. Current Observed Database Configuration

Live PostgreSQL `pg_settings` audit on Cloud SQL instance `chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09`:

- **PostgreSQL Version**: `18.6`
- **SSL**: `on`
- **Row-Level Security (`row_security`)**: `on` (23/23 tenant tables protected by RLS policies)
- **WAL Level (`wal_level`)**: `replica`
- **WAL Archiving (`archive_mode`)**: `off` on the development instance

> **Production Pilot Requirement**: Before pilot launch, enable Cloud SQL Automated Daily Backups + Point-in-Time Recovery (PITR) (`--backup-start-time`, `--enable-point-in-time-recovery`, `--retained-backups-count=30`, `--retained-transaction-log-days=7`) on the staging/production Cloud SQL instance so `archive_mode = on`.

## 2. Enabling Cloud SQL Automated Backups & PITR (Staging / Pilot)

Run from an operator workstation with `roles/cloudsql.admin` on project `chrome-index-0knl3`:

```bash
gcloud sql instances patch <INSTANCE_NAME> \
  --project=chrome-index-0knl3 \
  --backup-start-time=02:00 \
  --enable-point-in-time-recovery \
  --retained-backups-count=30 \
  --retained-transaction-log-days=7 \
  --deletion-protection
```

Verify control-plane status:

```bash
gcloud sql instances describe <INSTANCE_NAME> \
  --project=chrome-index-0knl3 \
  --format="yaml(settings.backupConfiguration)"
```

## 3. Non-Destructive PITR Clone & Verification Procedure

Never restore directly over a live production instance. Always clone to an isolated recovery instance first:

```bash
gcloud sql instances clone <SOURCE_INSTANCE> <RECOVERY_INSTANCE> \
  --project=chrome-index-0knl3 \
  --point-in-time='YYYY-MM-DDTHH:MM:SS.000Z'
```

## 4. Post-Restore Integrity Checklist

After pointing staging verification tools at `<RECOVERY_INSTANCE>`:

1. **RLS & Role Verification**:
   - Confirm `relrowsecurity = true` on all 23 tenant tables and `rolbypassrls = false` on the app role.
   - Apply `src/db/migrations/0003_rls_policies.sql` (includes `FORCE ROW LEVEL SECURITY` for owner-role hardening).
2. **Row Count & Financial Decimal Reconciliation**:
   - Compare `organizations`, `documents`, `extractions`, `invoices`, `invoice_lines`, `export_batches`, and `audit_logs` counts and exact `SUM(total_amount)` (4-decimal `numeric(18,4)`) against pre-incident reconciliation totals.
3. **Immutable Object-Reference Continuity (GCS)**:
   - Confirm every restored `documents.storage_path` object exists in `GCS_BUCKET_NAME` and matches `documents.sha256_hash`.
   - Because GCS objects use object versioning and non-overwrite preconditions (`ifGenerationMatch: 0`), database rollback does not delete archived source files.
4. **Automated Round-Trip Logical Restore Drill**:
   ```bash
   npx --yes tsx scripts/backup-restore-verify.ts
   ```
   Expected output: `"status": "VERIFIED"`, `"objectContinuityVerified": true`, matching exact decimal total `1350.0000`, and zero leftover synthetic rows.

## 5. Target Recovery Objectives (Pilot)

- **RPO (Recovery Point Objective)**: <= 5 minutes (once Cloud SQL PITR transaction logs are enabled).
- **RTO (Recovery Time Objective)**: <= 30 minutes (Cloud SQL PITR clone + Cloud Run revision env cutover + `/api/health/ready` verification).
