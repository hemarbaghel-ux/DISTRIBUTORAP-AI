# PHASE 4.7 — Cloud Deployment Runbook (Cloud SQL + Private GCS + Cloud Run)

> **Authorization & Status Notice:** No GCP APIs, billing settings, Cloud SQL instances, GCS buckets, or Cloud Run services were created, started, or modified during Phase 4.7. Every GCP provisioning command below requires explicit operator authorization before execution. Non-mutating local inspection (`gcloud.cmd config list`) observed CLI active config `project = distributorap-ai` while legacy setup documentation in [CLOUD_SQL_SETUP.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/CLOUD_SQL_SETUP.md) references `chrome-index-0knl3` — confirm the target GCP project before running any command.

---

## 1. Environment Variables Added / Used in Production

| Variable | Default (Local) | Required in Prod | Description |
| --- | --- | --- | --- |
| `GCS_BUCKET_NAME` | `""` | Yes | Private GCS bucket in same region as Cloud SQL |
| `STORAGE_BACKEND` | `local_dev` fallback | `gcs` | Explicitly selects `GcsStorageBackend`; prod fails closed without `GCS_BUCKET_NAME` |
| `ALLOW_LOCAL_STORAGE_FALLBACK` | `false` | `false` | Must remain `false` in production |
| `SQL_SSL_MODE` | `disable` | `verify-full` / proxy | `disable` \| `require` \| `verify-ca` \| `verify-full` |
| `SQL_SSL_CA_PATH` | `""` | If Private IP TLS | Path to Cloud SQL server CA PEM |
| `SQL_POOL_MAX` | `15` | `10`–`15` per instance | Node `pg.Pool` max connections per container |
| `SQL_STATEMENT_TIMEOUT_MS` | `30000` | `30000` | PostgreSQL session `statement_timeout` |
| `SQL_QUERY_TIMEOUT_MS` | `30000` | `30000` | Client-side query timeout |
| `SQL_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `60000` | `60000` | Aborts abandoned transactions holding RLS locks |
| `WORKER_SHARED_SECRET` | `""` | Yes (Cloud Tasks) | Timing-safe secret for `POST /api/internal/jobs/:jobId/execute` |
| `APPROVED_CLOUD_SQL_BACKEND` | `false` | `true` (after verify) | Server gate confirming Cloud SQL connection & PITR verified |
| `SHADOW_BACKUP_VERIFIED_AT` | `""` | ISO-8601 timestamp | Latest verified restore drill timestamp |
| `SHADOW_MONITORING_CONFIGURED` | `false` | `true` (after setup) | Confirms Cloud Monitoring log sinks & alert policies active |
| `INCIDENT_RESPONSE_CONTACT` | `""` | On-call alias/email | Primary incident contact for partner escalations |

---

## 2. Cloud SQL Proxy vs. Private IP Networking (Distinction)

- **Authenticated Connection (`Cloud SQL Auth Proxy` / IAM):** Encrypts the database transport using mTLS + IAM (`roles/cloudsql.client`) even over public endpoints, without IP allowlisting. It **does NOT isolate network routing onto a private VPC**.
- **Network Isolation (`Private IP` / Serverless VPC Connector):** Keeps traffic off the public internet inside a private VPC peering range (`--network=default`, `--no-assign-ip`), paired with Cloud SQL Auth Proxy or SSL (`SQL_SSL_MODE=verify-full` + CA cert) for defense-in-depth.

---

## 3. Production Migration Procedure (Forward-Only Safe)

Execute in exact sequence (using separate migration administrator `SQL_ADMIN_USER=postgres`, NEVER runtime role `ai_studio_app_user`):

1. **Pre-Migration Backup:** Trigger on-demand Cloud SQL backup and record backup ID.
2. **Checksum Verification:** Run `npx tsx scripts/verify-cloud-sql-readiness.ts` to verify SHA-256 checksums of `src/db/migrations/*.sql`.
3. **Dry Run (Staging Clone):** Apply target migration on an isolated staging/cloned Cloud SQL instance first.
4. **Apply Under Admin Role:**
   ```bash
   npx tsx scripts/apply-migration.ts src/db/migrations/0004_shadow_pilot_rls.sql
   npx tsx scripts/apply-migration.ts src/db/migrations/0005_phase_4_7_production_readiness.sql
   ```
5. **Post-Migration Schema & RLS Verification:** Run `npm run db:check` (`30` tables, `27` RLS + `FORCE RLS`, `0` runtime-owned tables, `rolsuper=false`, `rolbypassrls=false`).
6. **Grant & Compatibility Verification:** Run `npx tsx scripts/verify-cloud-sql-readiness.ts` (`status: COMPATIBLE`).
7. **Rollback / Forward-Recovery Policy:** Do **not** auto-drop columns/tables once customer rows exist. If a deployment fails post-migration, roll back the Cloud Run container revision first and execute a forward-fix SQL patch (`UPDATE`/`ALTER ... ADD`) to preserve every row and audit log.

---

## 4. Cloud Operations Requiring Explicit Authorization (NOT EXECUTED)

| Operation | Exact Command Pattern | Expected Impact | Est. Cost Category | Required Permissions |
| --- | --- | --- | --- | --- |
| Enable Required APIs | `gcloud services enable sqladmin.googleapis.com storage.googleapis.com run.googleapis.com secretmanager.googleapis.com cloudtasks.googleapis.com --project=<PROJECT_ID>` | Enables control-plane APIs | None for API enablement alone | `roles/serviceusage.serviceUsageAdmin` |
| Create Private GCS Bucket | `gcloud storage buckets create gs://<BUCKET> --project=<PROJECT_ID> --location=asia-southeast1 --uniform-bucket-level-access --public-access-prevention` | Provisions private binary store with UBLA + PAP | Storage GB/month + Class A/B operations + egress | `roles/storage.admin` |
| Set GCS Object Versioning & Retention | `gcloud storage buckets update gs://<BUCKET> --versioning` | Retains noncurrent versions for PITR mismatch recovery | Noncurrent object storage GB/month | `roles/storage.admin` |
| Enable Cloud SQL Automated Backups & PITR | `gcloud sql instances patch <INSTANCE> --project=<PROJECT_ID> --backup-start-time=02:00 --enable-point-in-time-recovery --retained-backups-count=30 --retained-transaction-log-days=7 --deletion-protection` | Activates WAL archiving (`archive_mode=on`) & PITR | Backup & WAL log storage GB/month + instance uptime | `roles/cloudsql.admin` |
| Create Dedicated Runtime Service Account & Bindings | `gcloud iam service-accounts create distributorap-runtime --project=<PROJECT_ID>` + IAM bindings (`roles/cloudsql.client`, scoped `roles/storage.objectUser` on `<BUCKET>`, `roles/secretmanager.secretAccessor`) | Least-privilege Cloud Run workload identity | Zero | `roles/iam.serviceAccountAdmin` |
| Provision Secret Manager Secrets | `gcloud secrets create <KEY> --replication-policy=automatic --project=<PROJECT_ID>` | Stores runtime DB password, Gemini key, worker secret | Per-active-secret-version monthly fee | `roles/secretmanager.admin` |
| Create Cloud Tasks Queue | `gcloud tasks queues create distributorap-jobs --location=asia-southeast1 --max-concurrent-dispatches=10 --max-attempts=5` | Asynchronous multi-instance job push queue | Per-million queued task dispatches | `roles/cloudtasks.admin` |
| Deploy Cloud Run Multi-Instance Service | `gcloud run deploy distributorap-ai --image=<IMAGE> --service-account=distributorap-runtime@<PROJECT>.iam.gserviceaccount.com --add-cloudsql-instances=<CONN> --min-instances=1 --max-instances=10` | Serves live HTTP traffic & worker hooks | vCPU/memory request time + egress | `roles/run.admin`, `roles/iam.serviceAccountUser` |
