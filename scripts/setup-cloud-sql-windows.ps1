<#
.SYNOPSIS
  Checks Windows prerequisites and starts Cloud SQL Auth Proxy for DistributorAP AI.

.DESCRIPTION
  Verifies Google Cloud CLI (`gcloud`), Cloud SQL Auth Proxy (`cloud-sql-proxy`),
  Google Cloud authentication & Application Default Credentials (ADC), project access
  for Google Cloud Project `distributorap-ai` (Project Number `1040942213871`),
  Cloud SQL instance `distributorap-staging-pg18`, and required `.env` variable names (without printing secrets).

.PARAMETER ProjectId
  Google Cloud Project ID (default: distributorap-ai).

.PARAMETER Region
  Cloud SQL region (default: asia-southeast1).

.PARAMETER InstanceName
  Cloud SQL instance ID (default: distributorap-staging-pg18).

.PARAMETER StartProxy
  If all prerequisites and instance discovery pass, starts `cloud-sql-proxy` on 127.0.0.1:$Port.

.PARAMETER Port
  Local TCP port for Cloud SQL Auth Proxy (default: 5432).
#>
[CmdletBinding()]
param(
  [string]$ProjectId = 'distributorap-ai',
  [string]$Region = 'asia-southeast1',
  [string]$InstanceName = 'distributorap-staging-pg18',
  [switch]$StartProxy,
  [int]$Port = 5432
)

$ErrorActionPreference = 'Continue'

if ($ProjectId -in @('chrome-index-0knl3', 'float-ai-82239') -or $ProjectId -ne 'distributorap-ai') {
  Write-Error "ProjectId '$ProjectId' is not the approved DistributorAP AI staging target ('distributorap-ai')."
  exit 1
}

$ProjectNumber = '1040942213871'
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
$EnvFile = Join-Path $RepoRoot '.env'

Write-Host "=== DistributorAP AI — Windows Cloud SQL Setup & Preflight ===" -ForegroundColor Cyan
Write-Host "Google Cloud Project ID:     $ProjectId (Project Number: $ProjectNumber)"
Write-Host "Local Proxy Endpoint:        127.0.0.1:$Port`n"

$Missing = @()

# 1. Check Google Cloud CLI (prefer gcloud.cmd so restricted PowerShell execution policy does not block gcloud.ps1)
$GcloudCmd = Get-Command gcloud.cmd -ErrorAction SilentlyContinue
if (-not $GcloudCmd) {
  $SdkCandidate = Join-Path $env:LOCALAPPDATA 'Google\Cloud SDK\google-cloud-sdk\bin\gcloud.cmd'
  if (Test-Path $SdkCandidate) {
    $GcloudCmd = Get-Command $SdkCandidate -ErrorAction SilentlyContinue
  }
}
if (-not $GcloudCmd) {
  $GcloudCmd = Get-Command gcloud -ErrorAction SilentlyContinue
}
if ($GcloudCmd) {
  Write-Host "[OK] gcloud CLI found: $($GcloudCmd.Source)" -ForegroundColor Green
} else {
  Write-Host "[MISSING] gcloud CLI not found in PATH." -ForegroundColor Red
  $Missing += 'gcloud'
}

# 2. Check Cloud SQL Auth Proxy
$ProxyCmd = Get-Command cloud-sql-proxy.exe -ErrorAction SilentlyContinue
if (-not $ProxyCmd) {
  $ProxyCmd = Get-Command cloud-sql-proxy -ErrorAction SilentlyContinue
}
if (-not $ProxyCmd) {
  $ProxyCmd = Get-Command cloud_sql_proxy -ErrorAction SilentlyContinue
}
if (-not $ProxyCmd -and (Test-Path 'C:\bin\cloud-sql-proxy.exe')) {
  $ProxyCmd = Get-Command 'C:\bin\cloud-sql-proxy.exe' -ErrorAction SilentlyContinue
}
if ($ProxyCmd) {
  Write-Host "[OK] Cloud SQL Auth Proxy found: $($ProxyCmd.Source)" -ForegroundColor Green
} else {
  Write-Host "[MISSING] cloud-sql-proxy not found in PATH." -ForegroundColor Red
  $Missing += 'cloud-sql-proxy'
}

# 3. Check gcloud auth & ADC
$AuthOk = $false
$AdcOk = $false
$ConnectionName = ''

if ($GcloudCmd) {
  $GcloudExe = $GcloudCmd.Source
  try {
    $ActiveAccount = (& $GcloudExe auth list --filter=status:ACTIVE --format="value(account)" 2>$null | Select-Object -First 1)
    if ($ActiveAccount) {
      Write-Host "[OK] Active gcloud account: $ActiveAccount" -ForegroundColor Green
      $AuthOk = $true
    } else {
      Write-Host "[MISSING] No active gcloud CLI login." -ForegroundColor Yellow
      $Missing += 'gcloud-login'
    }
  } catch {
    Write-Host "[MISSING] Could not query gcloud auth list." -ForegroundColor Yellow
    $Missing += 'gcloud-login'
  }

  try {
    $null = & $GcloudExe auth application-default print-access-token 2>$null
    if ($LASTEXITCODE -eq 0) {
      Write-Host "[OK] Application Default Credentials (ADC) are active." -ForegroundColor Green
      $AdcOk = $true
    } else {
      Write-Host "[MISSING] Application Default Credentials (ADC) not configured." -ForegroundColor Yellow
      $Missing += 'gcloud-adc'
    }
  } catch {
    Write-Host "[MISSING] Application Default Credentials (ADC) check failed." -ForegroundColor Yellow
    $Missing += 'gcloud-adc'
  }

  # 4. Discover or verify Cloud SQL instance in project
  if ($AuthOk) {
    try {
      if ($InstanceName) {
        $RawConnOut = & $GcloudExe --quiet sql instances describe $InstanceName --project=$ProjectId --format="value(connectionName,state,databaseVersion)" 2>$null
        $ConnOut = $RawConnOut | Select-Object -First 1
        if ($LASTEXITCODE -eq 0 -and $ConnOut) {
          $parts = $ConnOut -split '\s+'
          $ConnectionName = $parts[0]
          $State = $parts[1]
          $DbVersion = $parts[2]
          if ($State -eq 'RUNNABLE') {
            Write-Host "[OK] Cloud SQL instance: $ConnectionName ($State, $DbVersion)" -ForegroundColor Green
          } else {
            Write-Host "[WARN] Cloud SQL instance: $ConnectionName ($State, $DbVersion) — instance must be started before proxy connections succeed." -ForegroundColor Yellow
          }
        } else {
          Write-Host "[WARN] Cloud SQL instance '$InstanceName' not found or inaccessible in project '$ProjectId'." -ForegroundColor Yellow
          $Missing += 'cloudsql-instance'
        }
      } else {
        $ListOut = & $GcloudExe --quiet sql instances list --project=$ProjectId --format="value(connectionName,state,databaseVersion)" 2>$null
        if ($LASTEXITCODE -eq 0 -and $ListOut) {
          $firstLine = ($ListOut | Select-Object -First 1)
          $parts = $firstLine -split '\s+'
          $ConnectionName = $parts[0]
          Write-Host "[OK] Discovered Cloud SQL instance(s) in '$ProjectId':" -ForegroundColor Green
          $ListOut | ForEach-Object { Write-Host "     - $_" }
        } else {
          Write-Host "[WARN] No Cloud SQL instances found (or sqladmin API/IAM missing) in project '$ProjectId'." -ForegroundColor Yellow
          $Missing += 'cloudsql-instance'
        }
      }
    } catch {
      Write-Host "[WARN] Failed to query Cloud SQL instances in project '$ProjectId'." -ForegroundColor Yellow
      $Missing += 'cloudsql-instance'
    }
  }
}

# 5. Inspect .env key names ONLY (never read or print secret values)
$RequiredKeys = @('SQL_HOST', 'SQL_PORT', 'SQL_DB_NAME', 'SQL_USER', 'SQL_PASSWORD')
$ConfiguredKeys = New-Object System.Collections.Generic.HashSet[string]
if (Test-Path $EnvFile) {
  foreach ($line in Get-Content $EnvFile) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)\s*$') {
      $k = $matches[1].Trim()
      $v = $matches[2].Trim().Trim('"').Trim("'")
      if ($v.Length -gt 0) {
        [void]$ConfiguredKeys.Add($k)
      }
    }
  }
  Write-Host "`n[INFO] .env file found at $EnvFile" -ForegroundColor Cyan
} else {
  Write-Host "`n[MISSING] .env file not found at $EnvFile" -ForegroundColor Yellow
}

foreach ($key in $RequiredKeys) {
  $isSet = $ConfiguredKeys.Contains($key) -or [bool]([Environment]::GetEnvironmentVariable($key, 'Process'))
  if ($isSet) {
    Write-Host "  [SET]   $key" -ForegroundColor Green
  } else {
    Write-Host "  [UNSET] $key" -ForegroundColor Yellow
  }
}

# 6. Check local TCP listener on 127.0.0.1:$Port
$TcpListening = $false
try {
  $client = New-Object System.Net.Sockets.TcpClient
  $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
  if ($iar.AsyncWaitHandle.WaitOne(1000, $false)) {
    $client.EndConnect($iar)
    $TcpListening = $true
  }
  $client.Close()
} catch {
  $TcpListening = $false
}

if ($TcpListening) {
  Write-Host "`n[OK] TCP port 127.0.0.1:$Port is accepting connections." -ForegroundColor Green
} else {
  Write-Host "`n[INFO] No listener currently active on 127.0.0.1:$Port." -ForegroundColor Yellow
}

# 7. Print exact remediation commands if prerequisites are missing
if ($Missing.Count -gt 0) {
  Write-Host "`n=== Manual Prerequisites Required ===" -ForegroundColor Yellow
  if ($Missing -contains 'gcloud') {
    Write-Host "1. Install Google Cloud CLI for Windows:"
    Write-Host "   winget install --id Google.CloudSDK -e"
    Write-Host "   (or download from https://cloud.google.com/sdk/docs/install#windows)"
  }
  if ($Missing -contains 'cloud-sql-proxy') {
    Write-Host "2. Install Cloud SQL Auth Proxy v2 for Windows:"
    Write-Host "   New-Item -ItemType Directory -Force C:\bin | Out-Null"
    Write-Host "   Invoke-WebRequest -Uri https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.28.1/cloud-sql-proxy.x64.exe -OutFile C:\bin\cloud-sql-proxy.exe"
    Write-Host "   (Ensure C:\bin is in your PATH)"
  }
  if ($Missing -contains 'gcloud-login') {
    Write-Host "3. Authenticate Google Cloud CLI & set project:"
    Write-Host "   gcloud auth login"
    Write-Host "   gcloud config set project $ProjectId"
  }
  if ($Missing -contains 'gcloud-adc') {
    Write-Host "4. Configure Application Default Credentials (ADC):"
    Write-Host "   gcloud auth application-default login"
    Write-Host "   gcloud auth application-default set-quota-project $ProjectId"
  }
  if ($Missing -contains 'cloudsql-instance') {
    Write-Host "5. Verify Cloud SQL API, IAM (roles/cloudsql.client), and instance in project '$ProjectId':"
    Write-Host "   gcloud services enable sqladmin.googleapis.com --project=$ProjectId"
    Write-Host "   gcloud sql instances list --project=$ProjectId"
  }
  exit 1
}

if ($StartProxy) {
  if (-not $ConnectionName) {
    $ConnectionName = "$ProjectId`:$Region`:$InstanceName"
  }
  Write-Host "`nStarting Cloud SQL Auth Proxy on 127.0.0.1:$Port for $ConnectionName..." -ForegroundColor Cyan
  & $ProxyCmd.Source $ConnectionName --address 127.0.0.1 --port $Port
  exit $LASTEXITCODE
}

Write-Host "`nAll Cloud SQL prerequisites are present. Start the proxy with:" -ForegroundColor Green
Write-Host "  cloud-sql-proxy $ConnectionName --address 127.0.0.1 --port $Port"
Write-Host "Then verify database & RLS status with:"
Write-Host "  npm run db:check"
