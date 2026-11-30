# PHASE 4.7.1 — GCP Project Identity Audit

> **Production Target GCP Project Status:** **UNCONFIRMED** — must be explicitly confirmed and approved by the project owner prior to Phase 4.8 cloud provisioning. No GCP configuration or Firebase config was altered during Phase 4.7.1.

---

## 1. Project Identity Matrix

| Project ID | Observed Where | Scope / Purpose | Ownership Assessment | Status |
| --- | --- | --- | --- | --- |
| **`distributorap-ai`** | - Local `gcloud.cmd config list` (`[core] project = distributorap-ai`)<br>- Local ADC quota project (`application_default_credentials.json` -> `"quota_project_id": "distributorap-ai"`)<br>- Operator CLI login screenshot<br>- Phase 4.7 discrepancy warning note | Operator's active local GCP CLI & ADC quota configuration | Belongs to DistributorAP AI workspace/operator local CLI setup, **but diverges** from Firebase & Cloud SQL repo config below | **UNCONFIRMED** (conflict with `chrome-index-0knl3`) |
| **`chrome-index-0knl3`** (Project # `718357619953`) | - [firebase-applet-config.json](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/firebase-applet-config.json) (`projectId`, `authDomain`, `storageBucket`)<br>- `.env` (`FIREBASE_PROJECT_ID="chrome-index-0knl3"`)<br>- `.env.example`, [CLOUD_SQL_SETUP.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/CLOUD_SQL_SETUP.md), [RECOVERY_RUNBOOK.md](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/docs/RECOVERY_RUNBOOK.md), [setup-cloud-sql-windows.ps1](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/scripts/setup-cloud-sql-windows.ps1), [firebaseAuthValidation.test.ts](file:///c:/Users/ADMIN/Downloads/DistributorAP%20AI/distributorap-ai/src/tests/firebaseAuthValidation.test.ts) | Active Firebase Auth project & documented Cloud SQL instance (`chrome-index-0knl3:asia-southeast1:ai-studio-3142ff09`) | Original AI Studio / Firebase / Cloud SQL project referenced throughout codebase | **UNCONFIRMED** for Phase 4.8 prod deployment |
| **`float-ai-82239`** | **0 matches** across entire `distributorap-ai` repository, `.env`, `.env.example`, `firebase-applet-config.json`, scripts, docs, and active local `gcloud` / ADC JSON | External / unrelated GCP project | **Does NOT belong to DistributorAP AI codebase** | External / Out-of-Scope |

---

## 2. Findings

### Finding GCP-01 — Split Project Identity Between Firebase/Docs (`chrome-index-0knl3`) and `gcloud` CLI / ADC (`distributorap-ai`)
- **Severity:** **High**
- **Evidence:** `firebase-applet-config.json` and `.env` (`FIREBASE_PROJECT_ID`) bind authentication to `chrome-index-0knl3`, whereas `gcloud.cmd config list` and ADC `application_default_credentials.json` (`quota_project_id`) point to `distributorap-ai`.
- **Root Cause:** Local operator configured `gcloud` and ADC quota for `distributorap-ai` while repo Firebase & legacy Cloud SQL setup files retain `chrome-index-0knl3`.
- **Business Impact:** Provisioning GCS/Cloud SQL/Cloud Run in `distributorap-ai` without aligning Firebase Admin IAM or `FIREBASE_PROJECT_ID` would break cross-project token verification (`auth/invalid-credential` / audience mismatch) or accidentally bill/provision the wrong project.
- **Recommended Remediation:** Operator must explicitly confirm in Phase 4.8 whether production/staging resources live in `chrome-index-0knl3` (aligning `gcloud config set project` + ADC) or `distributorap-ai` (re-configuring Firebase project & `.env` intentionally). Do not deploy until resolved.
- **Implemented:** **Audit documented only** (per constraint: zero cloud/Firebase config modifications permitted).
- **Verification Result:** Confirmed non-mutatingly via `Select-String`, `firebase-applet-config.json`, `.env` key check, `gcloud.cmd config list`, and `application_default_credentials.json`.
