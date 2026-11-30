# Cloud SQL PostgreSQL 18.6 Connection & Infrastructure Setup

This guide documents how to connect **DistributorAP AI** to the existing Google Cloud SQL PostgreSQL `18` instance in project `chrome-index-0knl3` without exposing credentials or using superuser accounts.

- **Google Cloud Project ID**: `chrome-index-0knl3`
- **Google Cloud Project Number**: `718357619953`
- **Existing Cloud SQL Instance**: `ai-studio-3142ff09`
- **Region / Zone**: `asia-southeast1` / `asia-southeast1-c`
- **Instance Connection Name**: `chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09`
- **Tier / Edition**: `db-dev-small` (Developer edition, `POSTGRES_18`, `PER_USE`)

---

## 1. Windows Local Development Setup (Cloud SQL Auth Proxy v2.28.1)

### Step 1: Install Prerequisites
1. **Google Cloud CLI (`gcloud`)**:
   ```powershell
   winget install --id Google.CloudSDK -e
   ```
2. **Cloud SQL Auth Proxy v2 (`cloud-sql-proxy.exe`)**:
   ```powershell
   New-Item -ItemType Directory -Force C:\bin | Out-Null
   curl.exe -L "https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.28.1/cloud-sql-proxy.x64.exe" -o "C:\bin\cloud-sql-proxy.exe"
   ```
   Ensure `C:\bin` and `gcloud.cmd` are on your `PATH`. (On Windows with restricted PowerShell script policy, invoke `gcloud.cmd` rather than `gcloud.ps1`.)

### Step 2: Authenticate with Google Cloud CLI & ADC (`chrome-index-0knl3`)
Do not hardcode service-account private JSON keys. Use user/ADC authentication locally:
```powershell
gcloud.cmd auth login
gcloud.cmd config set project chrome-index-0knl3
gcloud.cmd auth application-default login
gcloud.cmd auth application-default set-quota-project chrome-index-0knl3
```
Required IAM roles for your operator/service identity on project `chrome-index-0knl3`:
- `roles/cloudsql.client` (Cloud SQL Auth Proxy connectivity)
- `roles/storage.objectAdmin` on your private GCS bucket
- `roles/firebaseauth.viewer` (or Firebase Admin IAM permissions for strict token revocation)

### Step 3: Instance Start / Stop (Avoid Continuous Billing in Dev)
When `ai-studio-3142ff09` is `STOPPED` (`activationPolicy: NEVER`), start it only for active development/testing and stop it again when finished:
```powershell
# Start instance (and enable public IP for local Cloud SQL Auth Proxy IAM+TLS tunnel if ipv4Enabled=false):
gcloud.cmd sql instances patch ai-studio-3142ff09 --project=chrome-index-0knl3 --activation-policy=ALWAYS --assign-ip

# Stop instance when done to avoid continuous runtime charges:
gcloud.cmd sql instances patch ai-studio-3142ff09 --project=chrome-index-0knl3 --activation-policy=NEVER
```

### Step 4: Verify Prerequisites & Start the Proxy
From `distributorap-ai`:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\setup-cloud-sql-windows.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\setup-cloud-sql-windows.ps1 -StartProxy
```
Or launch the proxy directly:
```powershell
C:\bin\cloud-sql-proxy.exe chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09 --address 127.0.0.1 --port 5432
```

### Step 5: Configure `.env` (Never Commit)
Add the non-superuser application database credentials to `distributorap-ai/.env` (gitignored via `.gitignore`):
```env
SQL_HOST="127.0.0.1"
SQL_PORT="5432"
SQL_DB_NAME="<your_database_name>"
SQL_USER="ai_studio_app_user"
SQL_PASSWORD="<your_app_role_password>"
FIREBASE_PROJECT_ID="chrome-index-0knl3"
REQUIRE_STRICT_FIREBASE_REVOCATION="true"
```
Keep `SQL_ADMIN_USER` and `SQL_ADMIN_PASSWORD` separate and unset in normal runtime `.env`; provide them only when executing `npx drizzle-kit` migrations or applying `src/db/migrations/0003_rls_policies.sql`.

### Step 6: Verify Connectivity, 26 Tables, and 23 Tenant RLS Policies
In a second terminal (while `cloud-sql-proxy` is running):
```powershell
npm run db:check
```
Expected status: `"status": "VERIFIED"`, `rolsuper: false`, `rolbypassrls: false`, `foundTables: 26`, `tenantTablesRlsEnabled: 23`.

---

## 2. Non-Superuser Application Role Verification (Admin-Only Setup Reference)

If creating or auditing the runtime role using `SQL_ADMIN_USER`:
```sql
-- Must NOT have SUPERUSER or BYPASSRLS
SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'ai_studio_app_user';

-- Runtime role must NOT own any of the 23 tenant tables
SELECT tablename, tableowner
FROM pg_tables
WHERE schemaname = 'public' AND tableowner = 'ai_studio_app_user';
```
Required privileges for `ai_studio_app_user`:
- `USAGE` on schema `public`
- `SELECT, INSERT, UPDATE, DELETE` on all 26 tables in schema `public`
- `USAGE, SELECT` on all sequences in schema `public`
- No `SUPERUSER`, no `BYPASSRLS`, no `CREATEDB`, no `CREATEROLE`, and no table ownership.

---

## 3. Production Google Cloud Run Deployment (`chrome-index-0knl3`)

On Cloud Run, do **not** use `127.0.0.1` or `cloud-sql-proxy.exe`. Attach the Cloud SQL instance directly and rely on the Cloud Run service account IAM identity + Secret Manager:
1. Grant the Cloud Run service account:
   - `roles/cloudsql.client`
   - `roles/secretmanager.secretAccessor` (for `GEMINI_API_KEY`, `SQL_PASSWORD`, `WORKER_SHARED_SECRET`, `QBO_CLIENT_SECRET`)
   - `roles/storage.objectAdmin` on your private GCS bucket (`Uniform Bucket-Level Access` + `Public Access Prevention: enforced`)
   - `roles/firebaseauth.viewer` for strict Firebase ID token revocation checks (`REQUIRE_STRICT_FIREBASE_REVOCATION="true"`)
2. Configure Cloud Run flags & env vars:
   - `--add-cloudsql-instances=chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09`
   - `SQL_HOST=/cloudsql/chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09`
   - `SQL_PORT=5432`
   - `SQL_DB_NAME=<database_name>`
   - `SQL_USER=ai_studio_app_user`
   - `NODE_ENV=production`
   - `STORAGE_BACKEND=gcs`
   - `ALLOW_LOCAL_STORAGE_FALLBACK=false`
   - `GCS_BUCKET_NAME=<private_bucket_name>`
   - `FIREBASE_PROJECT_ID=chrome-index-0knl3`
   - `REQUIRE_STRICT_FIREBASE_REVOCATION=true`

---

## 4. Private GCS Bucket Configuration

Provision a private bucket in `asia-southeast1` (same region as Cloud SQL):
```powershell
gcloud.cmd storage buckets create gs://distributorap-ai-docs-chrome-index-0knl3 `
  --project=chrome-index-0knl3 `
  --location=asia-southeast1 `
  --uniform-bucket-level-access `
  --public-access-prevention

gcloud.cmd storage buckets update gs://distributorap-ai-docs-chrome-index-0knl3 --versioning
```
Verify:
- `publicAccessPrevention = enforced`
- `uniformBucketLevelAccess.enabled = true`
- `versioning.enabled = true`
