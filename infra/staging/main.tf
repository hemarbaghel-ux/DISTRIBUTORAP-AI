# DistributorAP AI — Staging Infrastructure Blueprint (PLAN-ONLY TEMPLATE)
# Phase 4.8A Preparation Only.
# Do NOT run `terraform apply` without explicit owner authorization and project ID confirmation.

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 6.0"
    }
  }
}

provider "google" {
  project = var.gcp_project_id
  region  = var.region
}

locals {
  prefix      = "distributorap-staging"
  bucket_name = "${local.prefix}-docs-${var.gcp_project_number}"
  common_labels = {
    app         = "distributorap-ai"
    environment = "staging"
    managed_by  = "terraform-plan-template"
  }
}

# 1. Dedicated Least-Privilege Service Accounts
resource "google_service_account" "runtime" {
  account_id   = "${local.prefix}-run"
  display_name = "DistributorAP AI Staging Cloud Run Runtime"
}

resource "google_service_account" "migrator" {
  account_id   = "${local.prefix}-migrator"
  display_name = "DistributorAP AI Staging Schema Migrator"
}

resource "google_service_account" "monitoring" {
  account_id   = "${local.prefix}-obs"
  display_name = "DistributorAP AI Staging Telemetry Reader"
}

# 2. Private GCS Document Archive Bucket & Artifact Registry Repo
resource "google_artifact_registry_repository" "api" {
  repository_id = local.prefix
  location      = var.region
  format        = "DOCKER"
  description   = "DistributorAP AI staging container images"
  labels        = local.common_labels
}

resource "google_storage_bucket" "documents" {
  name                        = local.bucket_name
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  labels                      = local.common_labels

  versioning {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_storage_bucket_iam_member" "runtime_bucket_objects" {
  bucket = google_storage_bucket.documents.name
  role   = "roles/storage.objectUser"
  member = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_storage_bucket_iam_member" "runtime_bucket_metadata" {
  bucket = google_storage_bucket.documents.name
  role   = "roles/storage.bucketViewer"
  member = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_service_account_iam_member" "runtime_signed_url_signer" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.runtime.email}"
}

# 3. Cloud SQL PostgreSQL 18 Instance & Database (Enterprise Edition, Option A Built-In Auth)
resource "google_sql_database_instance" "postgres" {
  name                = "${local.prefix}-pg18"
  database_version    = "POSTGRES_18"
  region              = var.region
  deletion_protection = true

  settings {
    edition           = var.sql_edition
    tier              = var.sql_tier
    availability_type = "ZONAL"
    disk_type         = "PD_SSD"
    disk_size         = var.sql_disk_size_gb
    disk_autoresize   = true
    user_labels       = local.common_labels

    backup_configuration {
      enabled                        = true
      start_time                     = "02:00"
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = 7
      backup_retention_settings {
        retained_backups = 30
        retention_unit   = "COUNT"
      }
    }

    ip_configuration {
      ipv4_enabled = true
      ssl_mode     = "ENCRYPTED_ONLY"
    }

    database_flags {
      name  = "cloudsql.enable_pgaudit"
      value = "on"
    }
    database_flags {
      name  = "log_connections"
      value = "on"
    }
    database_flags {
      name  = "log_disconnections"
      value = "on"
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_sql_database" "staging_db" {
  name     = "distributorap_staging"
  instance = google_sql_database_instance.postgres.name
}

# 4. Secret Manager Empty Secret Containers (values populated out-of-band, never in tfstate/code)
resource "google_secret_manager_secret" "sql_password" {
  secret_id = "${local.prefix}-sql-password"
  labels    = local.common_labels
  replication {
    auto {}
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_secret_manager_secret" "gemini_api_key" {
  secret_id = "${local.prefix}-gemini-api-key"
  labels    = local.common_labels
  replication {
    auto {}
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_secret_manager_secret" "worker_secret" {
  secret_id = "${local.prefix}-worker-secret"
  labels    = local.common_labels
  replication {
    auto {}
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_secret_manager_secret_iam_member" "runtime_secrets" {
  for_each = {
    sql_password   = google_secret_manager_secret.sql_password.secret_id
    gemini_api_key = google_secret_manager_secret.gemini_api_key.secret_id
    worker_secret  = google_secret_manager_secret.worker_secret.secret_id
  }
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

# 5. Project-Level Least-Privilege Runtime Bindings
resource "google_project_iam_member" "runtime_cloudsql" {
  project = var.gcp_project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_project_iam_member" "runtime_log_writer" {
  project = var.gcp_project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_project_iam_member" "runtime_tasks_enqueuer" {
  project = var.gcp_project_id
  role    = "roles/cloudtasks.enqueuer"
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_project_iam_member" "runtime_firebase_auth_viewer" {
  project = var.gcp_project_id
  role    = "roles/firebaseauth.viewer"
  member  = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_service_account_iam_member" "runtime_tasks_oidc_act_as" {
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_project_iam_member" "migrator_cloudsql" {
  project = var.gcp_project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.migrator.email}"
}

resource "google_project_iam_member" "obs_log_mon_viewer" {
  for_each = toset(["roles/logging.viewer", "roles/monitoring.viewer"])
  project  = var.gcp_project_id
  role     = each.key
  member   = "serviceAccount:${google_service_account.monitoring.email}"
}

# 6. Cloud Tasks Queue for Multi-Instance Background Extraction
resource "google_cloud_tasks_queue" "jobs" {
  name     = "${local.prefix}-jobs"
  location = var.region

  rate_limits {
    max_dispatches_per_second = 5
    max_concurrent_dispatches = 5
  }

  retry_config {
    max_attempts       = 5
    min_backoff        = "5s"
    max_backoff        = "300s"
    max_retry_duration = "1800s"
  }
}

# 7. Cloud Run v2 Service
resource "google_cloud_run_v2_service" "api" {
  name                = "${local.prefix}-api"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = true

  template {
    service_account                  = google_service_account.runtime.email
    timeout                          = "180s"
    max_instance_request_concurrency = 20

    scaling {
      min_instance_count = 0
      max_instance_count = 3
    }

    volumes {
      name = "cloudsql"
      cloud_sql_instance {
        instances = [google_sql_database_instance.postgres.connection_name]
      }
    }

    containers {
      image = var.container_image

      volume_mounts {
        name       = "cloudsql"
        mount_path = "/cloudsql"
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "1Gi"
        }
        cpu_idle = true
      }

      startup_probe {
        http_get {
          path = "/api/health"
        }
        initial_delay_seconds = 5
        period_seconds        = 5
        timeout_seconds       = 3
        failure_threshold     = 6
      }

      liveness_probe {
        http_get {
          path = "/api/health"
        }
        period_seconds    = 30
        timeout_seconds   = 5
        failure_threshold = 3
      }

      env {
        name  = "NODE_ENV"
        value = "production"
      }
      env {
        name  = "EXPECTED_GCP_PROJECT_ID"
        value = var.gcp_project_id
      }
      env {
        name  = "FIREBASE_PROJECT_ID"
        value = var.firebase_project_id
      }
      env {
        name  = "REQUIRE_STRICT_FIREBASE_REVOCATION"
        value = "true"
      }
      env {
        name  = "STORAGE_BACKEND"
        value = "gcs"
      }
      env {
        name  = "ALLOW_LOCAL_STORAGE_FALLBACK"
        value = "false"
      }
      env {
        name  = "GCS_BUCKET_NAME"
        value = google_storage_bucket.documents.name
      }
      env {
        name  = "GCS_BUCKET_LOCATION"
        value = var.region
      }
      env {
        name  = "GCS_PROJECT_ID"
        value = var.gcp_project_id
      }
      env {
        name  = "SQL_HOST"
        value = "/cloudsql/${google_sql_database_instance.postgres.connection_name}"
      }
      env {
        name  = "SQL_PORT"
        value = "5432"
      }
      env {
        name  = "SQL_DB_NAME"
        value = google_sql_database.staging_db.name
      }
      env {
        name  = "SQL_USER"
        value = "ai_studio_app_user"
      }
      env {
        name  = "SQL_SSL_MODE"
        value = "disable"
      }
      env {
        name  = "SQL_POOL_MAX"
        value = "10"
      }
      env {
        name  = "APPROVED_CLOUD_SQL_BACKEND"
        value = "true"
      }
      env {
        name  = "CLOUD_TASKS_QUEUE_PATH"
        value = google_cloud_tasks_queue.jobs.id
      }
      env {
        name  = "CLOUD_TASKS_HANDLER_URL"
        value = var.cloud_tasks_handler_url
      }
      env {
        name  = "CLOUD_TASKS_OIDC_SERVICE_ACCOUNT_EMAIL"
        value = google_service_account.runtime.email
      }
      env {
        name  = "INCIDENT_RESPONSE_CONTACT"
        value = var.incident_response_contact
      }
      env {
        name = "SQL_PASSWORD"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.sql_password.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "GEMINI_API_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.gemini_api_key.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "WORKER_SHARED_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.worker_secret.secret_id
            version = "latest"
          }
        }
      }
    }
  }
}

resource "google_cloud_run_v2_service_iam_member" "runtime_tasks_invoker" {
  project  = var.gcp_project_id
  location = var.region
  name     = google_cloud_run_v2_service.api.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.runtime.email}"
}
