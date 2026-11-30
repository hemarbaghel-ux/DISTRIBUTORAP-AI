# PHASE 4.8A — IAM & Security Role Matrix

> **Scope:** Least-privilege IAM specification for DistributorAP AI staging. Zero IAM changes, service account creations, or Secret Manager mutations were executed in Phase 4.8A.

---

## 1. Complete Identity & Privilege Matrix

| Identity | Principal Pattern | Required Access | Forbidden Access |
|---|---|---|---|
| **Cloud Run Runtime** | `distributorap-staging-run@<PROJECT_ID>.iam.gserviceaccount.com` | - `roles/cloudsql.client` (Auth Proxy / socket connect)<br>- `roles/storage.objectUser` on bucket `distributorap-staging-docs-<PROJECT_NUMBER>` only<br>- `roles/iam.serviceAccountTokenCreator` on self (GCS V4 signed URLs)<br>- `roles/secretmanager.secretAccessor` on the 3 runtime secrets only<br>- `roles/logging.logWriter`<br>- `roles/cloudtasks.enqueuer` *(+ `roles/firebaseauth.viewer` on Firebase project if separate)*<br>- PostgreSQL role `ai_studio_app_user` (`SELECT/INSERT/UPDATE`, selective `DELETE`, RLS enforced) | - **No** DB DDL (`CREATE`, `ALTER`, `DROP`), table ownership, `SUPERUSER`, or `BYPASSRLS`<br>- **No** physical `DELETE` on `shadow_pilot_documents` / `shadow_partner_onboardings` / `shadow_pilot_audit_logs`<br>- **No** `roles/editor`, `roles/owner`, or `roles/storage.admin`<br>- **No** IAM / billing / SQL admin control-plane APIs |
| **Migration Administrator** | `distributorap-staging-migrator@<PROJECT_ID>.iam.gserviceaccount.com` *(or authorized operator via Auth Proxy during migration window)* | - `roles/cloudsql.client` (connect via Cloud SQL Auth Proxy)<br>- PostgreSQL `postgres` admin role during maintenance window (`0003`–`0007` DDL, `REVOKE/GRANT`, trigger maintenance) | - **No** GCS object access<br>- **No** runtime HTTP application requests<br>- **No** Secret Manager access to `GEMINI_API_KEY` or `WORKER_SHARED_SECRET`<br>- **Never** attached to Cloud Run runtime revision |
| **Staging Operator** | Operator Google account (`hemarbaghel@gmail.com`) | - Cloud Run deploy/revision rollback (`roles/run.admin`) & CI build permissions<br>- Cloud SQL Admin (`roles/cloudsql.admin`) for backup/PITR/clone & stop/start<br>- Billing & monitoring visibility<br>- Controlled break-glass PG access only with logged governance reason | - **No** unlogged arbitrary download of customer AP documents (`gcs` objects)<br>- **No** bypassing DB audit triggers (`enforce_shadow_audit_immutability`) without explicit audited governance procedure |
| **Monitoring Identity** | `distributorap-staging-obs@<PROJECT_ID>.iam.gserviceaccount.com` | - `roles/logging.viewer`<br>- `roles/monitoring.viewer` | - **Zero** GCS object/bucket permissions<br>- **Zero** Secret Manager access<br>- **Zero** PostgreSQL write/DDL access (telemetry & logs redact signatures/keys) |
| **Local Developer** | Workstation developer environment | - Local PostgreSQL 18.7 (`distributorap_dev`) & `LocalDevStorageBackend` (`workspace/storage`)<br>- Non-prod mock tokens & synthetic PDFs | - **Zero** production or customer secrets (`SQL_PASSWORD`, live `GEMINI_API_KEY`, `WORKER_SHARED_SECRET`)<br>- **Zero** production Cloud SQL/GCS IAM bindings |

---

## 2. Core Security Controls Evaluation

1. **Workload Identity:** Cloud Run attaches `distributorap-staging-run` automatically via the Compute metadata server (`ADC`), removing any downloadable private service account JSON key files.
2. **Secret Manager & Rotation Policy:**
   - Secrets (`distributorap-staging-sql-password`, `distributorap-staging-gemini-api-key`, `distributorap-staging-worker-secret`) are stored solely as Secret Manager resources and mounted as Cloud Run runtime environment references (`secretKeyRef` -> `latest`).
   - Recommended rotation cadence: every **90 days** (or immediately upon suspected exposure) via creating a new Secret Manager version + DB `ALTER ROLE` / Cloud Run new revision rollout before disabling the previous version.
   - Zero secrets in `Dockerfile` `ENV`/`ARG`, `cloud-run-service.template.yaml`, `terraform.tfvars`, git commits, or structured JSON logs (scrubbed via [logger.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/server/logger.ts)).
3. **Service Account Separation:** Cloud Run never shares the default Compute Engine (`<number>-compute@developer.gserviceaccount.com`) editor service account; runtime, migration, and observability identities are cleanly segregated.
4. **Network Restrictions:** Empty Cloud SQL `--authorized-networks` (no open `0.0.0.0/0` IP allowlist), `ENCRYPTED_ONLY` SQL SSL mode, Cloud Tasks internal endpoint protected both by `WORKER_SHARED_SECRET` timing-safe comparison and Cloud Tasks OIDC/dispatch controls, and private GCS bucket with `public_access_prevention = "enforced"` + `uniform_bucket_level_access = true`.
5. **Audit Logging:** Enable GCP Cloud Audit Logs (Admin Read + Data Access for Cloud Storage `DATA_READ`/`DATA_WRITE`) alongside Cloud SQL `cloudsql.enable_pgaudit=on` and PostgreSQL append-only `audit_logs` & `shadow_pilot_audit_logs`.
6. **Break-Glass Procedure:** Physical purge of expired or test-cleanup `shadow_pilot_documents` requires PostgreSQL `postgres` admin + transaction-local `app.shadow_governance_purge = 'authorized'` and leaves permanent Cloud SQL `pgaudit` & GCP Cloud Audit Log attribution.
