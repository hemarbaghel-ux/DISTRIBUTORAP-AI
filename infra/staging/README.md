# DistributorAP AI — Staging Infrastructure Templates (Phase 4.8A.1 Preparation Only)

> **STOP — AUTHORIZATION REQUIRED:** Target GCP Project **`distributorap-ai`** (`1040942213871`, `asia-southeast1`) is locked for staging architecture, **NOT** yet provisioned. Do **not** run `terraform apply`, link billing, enable APIs, or deploy Cloud Run until Phase 4.8B authorization is granted.

## Safe Plan-Only Workflow (After Phase 4.8B Authorization)

```bash
cd infra/staging
terraform init -backend=false
terraform validate
terraform plan -var-file=terraform.tfvars.example
```

No auto-apply wrapper scripts exist in this repository.
