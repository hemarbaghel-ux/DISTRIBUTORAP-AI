# PHASE 4.8A.3 — Revalidated Project Identity (`distributorap-ai`)

> **Target Lock Restoration:** `distributorap-ai` (`1040942213871`) is restored as the definitive staging project for DistributorAP AI (`asia-southeast1`, PostgreSQL 18 Enterprise). Historical findings for `chrome-index-0knl3` (Phase 4.8A.2) remain preserved as audit evidence; `chrome-index-0knl3` and `float-ai-82239` remain out of scope and untouched. Zero GCP mutations occurred.

---

## 1. Revalidated GCP Project & Operator Identity (`--project=distributorap-ai`)

| Attribute | Revalidated Live Value | Source Command |
|---|---|---|
| **GCP Project ID** | `distributorap-ai` | `gcloud.cmd projects describe distributorap-ai` |
| **GCP Project Number** | `1040942213871` | `gcloud.cmd projects describe distributorap-ai` |
| **Project Display Name** | `DistributorAP AI` | `gcloud.cmd projects describe distributorap-ai` |
| **Lifecycle State** | `ACTIVE` (created `2026-11-25T15:06:41.263Z`) | `gcloud.cmd projects describe distributorap-ai` |
| **Project Labels** | `firebase: enabled`, `firebase-core: disabled` | `gcloud.cmd projects describe distributorap-ai` |
| **Ancestry / Org Attachment** | `[{ "id": "distributorap-ai", "type": "project" }]` *(standalone project; no org/folder parent)* | `gcloud.cmd projects get-ancestors distributorap-ai` |
| **Authenticated `gcloud` Account** | `hemarbaghel@gmail.com` (`status: ACTIVE`, `[core] project = distributorap-ai`) | `gcloud.cmd auth list` / `config list` |
| **ADC Metadata** | `exists: true`, `type: "authorized_user"`, `quota_project_id: "distributorap-ai"` *(secrets/tokens redacted)* | `%APPDATA%\gcloud\application_default_credentials.json` |
| **Project IAM Owner** | `user:hemarbaghel@gmail.com` holds **`roles/owner`** | `gcloud.cmd projects get-iam-policy distributorap-ai` |
| **Effective `restrictServiceUsage` Org Policy** | `allValues: "ALLOW"` *(no organization service restriction)* | `gcloud.cmd resource-manager org-policies describe constraints/gcp.restrictServiceUsage --project=distributorap-ai --effective` |

---

## 2. Billing & Resource State Revalidation

| Resource / Service Check | Revalidated State | Command / API Result |
|---|---|---|
| **Project Billing Attachment** | `billingEnabled: false`, `billingAccountName: ""` | `gcloud.cmd billing projects describe distributorap-ai` |
| **Visible Billing Accounts (`gcloud`)** | `[]` *(no billing accounts visible to `hemarbaghel@gmail.com`)* | `gcloud.cmd billing accounts list` |
| **Enabled APIs (selected)** | `firebase.googleapis.com`, `identitytoolkit.googleapis.com`, `securetoken.googleapis.com`, `storage.googleapis.com`, `logging.googleapis.com`, `monitoring.googleapis.com`, `serviceusage.googleapis.com`, `cloudresourcemanager.googleapis.com`, `sql-component.googleapis.com`, `datastore.googleapis.com`, `pubsub.googleapis.com`, `cloudtrace.googleapis.com`, `bigquery*.googleapis.com` *(40 total enabled)* | `gcloud.cmd services list --enabled --project=distributorap-ai` |
| **GCS Buckets** | `[]` *(0 buckets)* | `gcloud.cmd storage buckets list --project=distributorap-ai` |
| **Cloud SQL Instances** | Disabled (`sqladmin.googleapis.com` `SERVICE_DISABLED`; 0 instances) | `gcloud.cmd sql instances list --project=distributorap-ai` |
| **Cloud Run Services** | Disabled (`run.googleapis.com` `SERVICE_DISABLED`; 0 services) | `gcloud.cmd run services list --project=distributorap-ai --region=asia-southeast1` |
| **Artifact Registry Repos** | Disabled / 0 repos (`artifactregistry.googleapis.com` disabled) | `gcloud.cmd artifacts repositories list --project=distributorap-ai --location=asia-southeast1` |
| **Secret Manager Secrets** | Disabled (`secretmanager.googleapis.com` `SERVICE_DISABLED`; 0 secrets) | `gcloud.cmd secrets list --project=distributorap-ai` |
| **Cloud Tasks Queues** | Disabled (`cloudtasks.googleapis.com` `SERVICE_DISABLED`; 0 queues) | `gcloud.cmd tasks queues list --project=distributorap-ai --location=asia-southeast1` |
| **Service Accounts** | `firebase-adminsdk-fbsvc@distributorap-ai.iam.gserviceaccount.com` *(only existing SA)* | `gcloud.cmd iam service-accounts list --project=distributorap-ai` |
| **Firebase Project & Web App** | Active Firebase project + **1 registered Web App**: `DistributorAP AI` (`1:1040942213871:web:690b20c915a5c4f24a491a`); **Identity Toolkit Auth config returns `404 Not Found`** *(not initialized yet)* | `firebase.googleapis.com/v1beta1/projects/distributorap-ai` & `/webApps`; `identitytoolkit.googleapis.com/admin/v2/projects/distributorap-ai/config` |

---

## 3. Billing Visibility Clarification

`gcloud billing accounts list` returning `[]` proves only that **no billing account is visible to `hemarbaghel@gmail.com`**, NOT that no billing account exists anywhere in Google Cloud or under a separate billing administrator / organization finance account. `distributorap-ai` itself confirms `billingEnabled: false` (`billingAccountName: ""`).
