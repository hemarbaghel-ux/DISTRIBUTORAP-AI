# Plan-only Terraform variable declarations for DistributorAP AI Staging.
# `gcp_project_id` intentionally has NO default so `terraform apply` requires explicit confirmation,
# and validation blocks out-of-scope project IDs.

variable "gcp_project_id" {
  type        = string
  description = "Confirmed GCP Project ID for DistributorAP AI staging (expected: distributorap-ai)."

  validation {
    condition     = var.gcp_project_id == "distributorap-ai" && !contains(["chrome-index-0knl3", "float-ai-82239"], var.gcp_project_id)
    error_message = "gcp_project_id must explicitly target distributorap-ai; out-of-scope projects (chrome-index-0knl3, float-ai-82239) are forbidden."
  }
}

variable "gcp_project_number" {
  type        = string
  description = "Numeric GCP Project Number for gcp_project_id (distributorap-ai = 1040942213871)."

  validation {
    condition     = var.gcp_project_number == "1040942213871"
    error_message = "gcp_project_number must match distributorap-ai (1040942213871)."
  }
}

variable "firebase_project_id" {
  type        = string
  description = "Explicit Firebase Authentication Project ID (expected: distributorap-ai)."

  validation {
    condition     = var.firebase_project_id == "distributorap-ai" && !contains(["chrome-index-0knl3", "float-ai-82239"], var.firebase_project_id)
    error_message = "FIREBASE_PROJECT_ID must target distributorap-ai and not out-of-scope legacy projects."
  }
}

variable "region" {
  type        = string
  default     = "asia-southeast1"
  description = "Primary GCP region colocating Cloud Run, Cloud SQL, GCS, Artifact Registry, and Cloud Tasks."
}

variable "sql_edition" {
  type        = string
  default     = "ENTERPRISE"
  description = "Cloud SQL edition for PostgreSQL 18 (ENTERPRISE supports db-f1-micro, db-g1-small, and db-custom-*)."

  validation {
    condition     = contains(["ENTERPRISE", "ENTERPRISE_PLUS"], var.sql_edition)
    error_message = "sql_edition must be ENTERPRISE or ENTERPRISE_PLUS."
  }
}

variable "sql_tier" {
  type        = string
  default     = "db-g1-small"
  description = "Staging Cloud SQL tier under ENTERPRISE (minimal: db-f1-micro or db-g1-small; dedicated: db-custom-2-4096)."
}

variable "sql_disk_size_gb" {
  type        = number
  default     = 20
  description = "Provisioned Cloud SQL PD_SSD storage size in GiB."
}

variable "container_image" {
  type        = string
  default     = "asia-southeast1-docker.pkg.dev/distributorap-ai/distributorap-staging/api:staging-placeholder"
  description = "Immutable Artifact Registry container image URI."
}

variable "monthly_budget_amount_usd" {
  type        = string
  default     = "50"
  description = "Monthly staging budget notification threshold in USD (alert-only)."
}

variable "incident_response_contact" {
  type        = string
  default     = ""
  description = "Operator contact email for monitoring notifications and external readiness gates."
}

variable "cloud_tasks_handler_url" {
  type        = string
  default     = ""
  description = "HTTPS base URL of the deployed Cloud Run service for Cloud Tasks HTTP push targets (set after initial Cloud Run URL assignment)."

  validation {
    condition     = var.cloud_tasks_handler_url == "" || startswith(var.cloud_tasks_handler_url, "https://")
    error_message = "cloud_tasks_handler_url must be empty or start with https://."
  }
}
