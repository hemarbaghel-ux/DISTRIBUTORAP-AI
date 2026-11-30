# PHASE 4.8A.2 — Existing Infrastructure Inventory & Isolation Audit (`chrome-index-0knl3`)

> **Safety Confirmation:** Existing `float` Cloud Run service, both `ai-studio-*` Cloud SQL instances, and `run-sources-718357619953-ift-asia-southeast1` GCS bucket were inspected strictly read-only and were **NOT** started, stopped, modified, deleted, or reused. Sensitive third-party API keys/client secrets present inside `float`'s environment configuration are intentionally withheld from this report.

---

## 1. Existing Resource Inventory (`chrome-index-0knl3`)

| Resource Type | Name | Region / Location | Current State & Key Configuration | Conflict / Isolation Finding |
|---|---|---|---|---|
| **Cloud Run Service** | `float` | `asia-southeast1` | Ready (`https://float-xwnfqqfeja-as.a.run.app`, gen `10`, `managed-by: google-ai-studio`, `run.googleapis.com/invoker-iam-disabled: true`, runs with SA `718357619953-compute@developer.gserviceaccount.com` + `cloud-sql-proxy` connecting to `ai-studio-2283c702`, stores inline env credentials) | **Contamination & Quota Risk:** Consumes `1/2` regional Cloud Run service quota and shares `6,000m` CPU / `14 GiB` RAM / `4` active revision quota. Operator currently has `run.services.update` & `setIamPolicy` on `float` |
| **Cloud SQL Instance** | `ai-studio-2283c702` | `asia-southeast1` (`-c`) | `POSTGRES_18` (`18.6`), `tier: db-dev-small`, `edition: DEVELOPER`, `state: STOPPED`, `activationPolicy: NEVER`, `dataDiskSizeGb: 1`, `backupConfiguration.enabled: false`, `deletionProtectionEnabled: false`, `ipv4Enabled: false` | Consumes `1/2` `developer_edition_instance_count` quota; unsafe for staging (`DEVELOPER`, backups disabled, shared with `float`) |
| **Cloud SQL Instance** | `ai-studio-3142ff09` | `asia-southeast1` (`-c`) | `POSTGRES_18` (`18.6`), `tier: db-dev-small`, `edition: DEVELOPER`, `state: STOPPED`, `activationPolicy: NEVER`, `dataDiskSizeGb: 1`, `backupConfiguration.enabled: false`, `deletionProtectionEnabled: false`, `ipv4Enabled: false` | Consumes `2/2` `developer_edition_instance_count` quota (quota 100% exhausted for `DEVELOPER` tier) |
| **GCS Bucket** | `run-sources-718357619953-ift-asia-southeast1` | `ASIA-SOUTHEAST1` | `STANDARD`, `uniform_bucket_level_access: true`, `public_access_prevention: inherited`, 1-day Delete lifecycle rule, stores `services/float/app.tar.gz` | AI Studio source-staging bucket with 1-day auto-delete and `inherited` PAP; must NEVER store AP documents |
| **Service Accounts** | `ais-sa`, `718357619953-compute`, `firebase-adminsdk-fbsvc` | Global (`chrome-index-0knl3`) | Pre-existing AI Studio / Compute / Firebase SAs; `hemarbaghel@gmail.com` holds `actAs` on all three | Default compute SA is shared with `float` and holds broad `datastore.user` + `firebasedataconnect.dataAdmin` + `cloudsql.client`; unsafe to share |
| **Artifact Registry / Secret Manager / Cloud Tasks** | None found | `asia-southeast1` | AR API disabled (`HttpException`); Secret Manager & Cloud Tasks blocked by `constraints/gcp.restrictServiceUsage` | Cannot deploy isolated secrets or task queues without org-policy exemption |

---

## 2. Proposed DistributorAP AI Dedicated Resource Naming & Conflict Check

| Resource | Proposed Name | Naming Conflict? | Quota / Permission Feasibility in `chrome-index-0knl3` |
|---|---|---|---|
| Cloud Run v2 | `distributorap-staging-api` | No (`float` is only service) | `1/2` service slots left in `asia-southeast1`; shares `6 vCPU` / `4` active revisions with `float` |
| Cloud SQL | `distributorap-staging-pg18` | No | `DEVELOPER` quota full (`2/2`); requires `ENTERPRISE` (`db-g1-small`), but `cloudsql.instances.update` & `setIamPolicy` are **DENIED** |
| PostgreSQL Database | `distributorap_staging` | No (inside new instance) | Blocked on safe Enterprise instance + migrator SA setup |
| GCS Bucket | `distributorap-staging-docs-718357619953` | No *(namespace globally clean)* | **BLOCKED:** `storage.buckets.create`, `update`, `setIamPolicy` **DENIED** |
| Artifact Registry | `distributorap-staging` | No | **BLOCKED:** API disabled + `artifactregistry.*` & `serviceusage.services.enable` **DENIED** |
| Cloud Tasks Queue | `distributorap-staging-jobs` | No | **BLOCKED:** Org policy `constraints/gcp.restrictServiceUsage` blocks `cloudtasks.googleapis.com` |
| Secret Manager Secrets | `distributorap-staging-{sql-password,gemini-api-key,worker-secret}` | No | **BLOCKED:** Org policy `constraints/gcp.restrictServiceUsage` blocks `secretmanager.googleapis.com` |
| Service Accounts | `distributorap-staging-run`, `distributorap-staging-migrator`, `distributorap-staging-obs` | No | **BLOCKED:** `iam.serviceAccounts.create`, `get`, `setIamPolicy` **DENIED** |

---

## 3. Security Isolation Assessment

**Distinct resource names do NOT guarantee isolation inside a shared GCP project.** Safe isolation in `chrome-index-0knl3` would strictly require **all** of the following controls — most of which are currently **blocked**:
1. **Separate Least-Privilege Service Accounts (`BLOCKED`):** Must NOT reuse `718357619953-compute@developer.gserviceaccount.com` (shared with `float`) or `ais-sa`. Dedicated `distributorap-staging-run`, `migrator`, and `obs` SAs cannot be created by `hemarbaghel@gmail.com`.
2. **Dedicated Private GCS Bucket (`BLOCKED`):** Must enforce `public_access_prevention = "enforced"`, UBLA, versioning, and bucket-scoped `roles/storage.objectUser` solely on `distributorap-staging-run`.
3. **Separate Secret Manager Secrets (`BLOCKED BY ORG POLICY`):** `float` exposes raw secrets in Cloud Run env; DistributorAP requires Secret Manager `secretAccessor` bindings per secret, which `constraints/gcp.restrictServiceUsage` currently forbids.
4. **Dedicated Cloud SQL Enterprise Instance + DB (`PARTIALLY BLOCKED`):** Must NOT use `ai-studio-2283c702` or `ai-studio-3142ff09`; requires `ENTERPRISE` with PITR, deletion protection, `pgaudit`, and `cloudsql.client` bound only to `distributorap-staging-run` / `migrator` (prevented because `instances.update`, `instances.setIamPolicy`, and SA creation are denied).
5. **Project-Wide Blast Radius (`REMAINS`):** Even with separate SAs, `cloudSqlUserFreeTier` and `runSaasUserFreeTier` currently give `hemarbaghel@gmail.com` permission to update/set IAM on `float`, while `alkali-makersuite@prod.google.com` and `firebase-adminsdk-fbsvc` hold `roles/iam.serviceAccountTokenCreator` at the **project level**, widening the trust boundary compared to a dedicated project.
