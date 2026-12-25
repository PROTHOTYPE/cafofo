<#
.SYNOPSIS
  Faz deploy da stack completa do Cafofo (LiveKit SFU + cafofo-server + bgutil PO-Token + Caddy HTTPS)
  em uma VM Linux na Oracle Cloud (São Paulo) via SSH + Docker Compose.

.DESCRIPTION
  1. Empacota o código necessário via tar (excluindo target/, node_modules/, .env*, dist/, .tools/)
     e envia por SSH para /opt/cafofo na VM.
  2. Verifica a presença de infra/oci/.env na VM e renderiza infra/oci/livekit.yaml a partir
     de infra/oci/livekit.yaml.template (as chaves nunca são versionadas no Git).
  3. Executa docker compose up -d --build --remove-orphans na VM (multi-arch arm64/amd64).
  4. Valida https://<CAFOFO_API_DOMAIN>/health ao final.
  5. Opcionalmente (-SyncWebApp) atualiza apps/desktop/.env.production e faz deploy do Web App
     no Cloudflare Pages.

.EXAMPLE
  pnpm deploy:oci -- -ServerHost ubuntu@123.45.67.89 -SshKeyPath "$env:USERPROFILE\.ssh\oci_cafofo.key"
  powershell -ExecutionPolicy Bypass -File scripts/deploy-oci.ps1 -ServerHost ubuntu@123.45.67.89 -SyncWebApp
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ServerHost,

  [string]$SshKeyPath = "",

  [string]$RemoteDir = "/opt/cafofo",

  [switch]$SyncWebApp,

  [string]$PagesProjectName = "cafofo"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

function Invoke-Ssh {
  param(
    [Parameter(Mandatory = $true)]
    [string]$RemoteCommand
  )
  $sshArgs = @("-o", "StrictHostKeyChecking=accept-new")
  if ($SshKeyPath) {
    if (-not (Test-Path $SshKeyPath)) {
      throw "Chave SSH nao encontrada em: $SshKeyPath"
    }
    $sshArgs += @("-i", $SshKeyPath)
  }
  $sshArgs += @($ServerHost, $RemoteCommand)
  & ssh @sshArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Comando SSH falhou (codigo $LASTEXITCODE)."
  }
}

foreach ($tool in @("ssh", "tar")) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
    throw "Ferramenta '$tool' nao encontrada no PATH. Habilite OpenSSH Client no Windows."
  }
}

Write-Host "============================================================" -ForegroundColor DarkGray
Write-Host " Cafofo OCI Deployer (Oracle Cloud SP — Docker + Caddy)" -ForegroundColor Red
Write-Host " Destino: $ServerHost ($RemoteDir)" -ForegroundColor Gray
Write-Host "============================================================" -ForegroundColor DarkGray

Write-Host " [1/4] Validando acesso SSH e preparando diretorio remoto..." -ForegroundColor Cyan
Invoke-Ssh "sudo mkdir -p '$RemoteDir/infra/oci/secrets' && sudo chown -R `$(id -u):`$(id -g) '$RemoteDir' && sudo chown -R 10001:10001 '$RemoteDir/infra/oci/secrets' && sudo chmod 700 '$RemoteDir/infra/oci/secrets'"

Write-Host " [2/4] Enviando codigo-fonte (Cargo workspace + apps/server + infra/oci)..." -ForegroundColor Cyan
$sshTarArgs = @("-o", "StrictHostKeyChecking=accept-new")
if ($SshKeyPath) {
  $sshTarArgs += @("-i", $SshKeyPath)
}
$sshTarArgs += @($ServerHost, "tar -xzf - -C '$RemoteDir'")

# Envia somente o necessario para compilar cafofo-server + stack infra/oci (rapido e sem segredos locais)
$itemsToSend = @(
  "Cargo.toml",
  "Cargo.lock",
  "crates",
  "apps/server",
  "infra/oci/docker-compose.prod.yml",
  "infra/oci/Caddyfile",
  "infra/oci/livekit.yaml.template",
  "infra/oci/.env.example"
)

$tmpArchive = Join-Path ([System.IO.Path]::GetTempPath()) ("cafofo-oci-" + [guid]::NewGuid().ToString("N") + ".tar.gz")
try {
  & tar -czf $tmpArchive `
    --exclude="target" `
    --exclude="node_modules" `
    --exclude=".git" `
    --exclude="*.log" `
    @itemsToSend
  if ($LASTEXITCODE -ne 0) {
    throw "Falha ao criar pacote tar local."
  }

  $cmdLine = "ssh " + (($sshTarArgs | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join " ")
  cmd /c "$cmdLine < `"$tmpArchive`""
  if ($LASTEXITCODE -ne 0) {
    throw "Falha ao transferir pacote via SSH."
  }
} finally {
  if (Test-Path $tmpArchive) {
    Remove-Item $tmpArchive -Force -ErrorAction SilentlyContinue
  }
}

Write-Host " [3/4] Renderizando livekit.yaml e subindo containers Docker Compose..." -ForegroundColor Cyan
$remoteDeployScript = @'
set -euo pipefail
cd "__REMOTE_DIR__/infra/oci"

if [ ! -f ".env" ]; then
  echo "ERRO: Arquivo __REMOTE_DIR__/infra/oci/.env nao encontrado na VM!" >&2
  echo "Copie .env.example para .env, preencha seus dominios/chaves e rode o deploy novamente:" >&2
  echo "  cp __REMOTE_DIR__/infra/oci/.env.example __REMOTE_DIR__/infra/oci/.env && nano __REMOTE_DIR__/infra/oci/.env" >&2
  exit 1
fi

set -a
. ./.env
set +a

for var in CAFOFO_API_DOMAIN CAFOFO_RTC_DOMAIN ACME_EMAIL SUPABASE_URL SUPABASE_PUBLISHABLE_KEY LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
  if [ -z "${!var:-}" ]; then
    echo "ERRO: Variavel obrigatoria $var esta vazia em infra/oci/.env" >&2
    exit 1
  fi
done

python3 - <<'PY'
import os
with open("livekit.yaml.template", "r", encoding="utf-8") as f:
    tpl = f.read()
out = (
    tpl.replace("__CAFOFO_RTC_DOMAIN__", os.environ["CAFOFO_RTC_DOMAIN"])
       .replace("__LIVEKIT_API_KEY__", os.environ["LIVEKIT_API_KEY"])
       .replace("__LIVEKIT_API_SECRET__", os.environ["LIVEKIT_API_SECRET"])
)
with open("livekit.yaml", "w", encoding="utf-8") as f:
    f.write(out)
os.chmod("livekit.yaml", 0o600)
PY

docker compose --env-file .env -f docker-compose.prod.yml pull livekit bgutil-pot caddy
docker compose --env-file .env -f docker-compose.prod.yml up -d --build --remove-orphans
docker compose --env-file .env -f docker-compose.prod.yml ps
echo "CAFOFO_API_DOMAIN=${CAFOFO_API_DOMAIN}"
'@
$remoteDeployScript = $remoteDeployScript.Replace("__REMOTE_DIR__", $RemoteDir).Replace("`r`n", "`n")

$sshRunArgs = @("-o", "StrictHostKeyChecking=accept-new")
if ($SshKeyPath) {
  $sshRunArgs += @("-i", $SshKeyPath)
}
$sshRunArgs += @($ServerHost, "tr -d '\r' | bash -s")

$deployOutput = $remoteDeployScript | & ssh @sshRunArgs
if ($LASTEXITCODE -ne 0) {
  $deployOutput | ForEach-Object { Write-Host $_ -ForegroundColor Red }
  throw "Falha ao subir a stack Docker na VM (codigo $LASTEXITCODE)."
}
$deployOutput | ForEach-Object { Write-Host "   $_" -ForegroundColor Gray }

$apiDomainLine = $deployOutput | Where-Object { $_ -match '^CAFOFO_API_DOMAIN=(.+)$' } | Select-Object -Last 1
$apiDomain = if ($apiDomainLine -match '^CAFOFO_API_DOMAIN=(.+)$') { $Matches[1].Trim() } else { "" }

Write-Host " [4/4] Verificando /health via HTTPS..." -ForegroundColor Cyan
if ($apiDomain) {
  $healthUrl = "https://$apiDomain/health"
  $healthy = $false
  for ($i = 1; $i -le 12; $i++) {
    try {
      $resp = Invoke-RestMethod -Uri $healthUrl -TimeoutSec 5
      Write-Host "   [OK] $healthUrl -> $($resp | ConvertTo-Json -Compress)" -ForegroundColor Green
      $healthy = $true
      break
    } catch {
      Write-Host "   Aguardando TLS/Caddy e cafofo-server ($i/12)..." -ForegroundColor DarkYellow
      Start-Sleep -Seconds 5
    }
  }
  if (-not $healthy) {
    Write-Warning "Nao foi possivel validar $healthUrl automaticamente ainda. Verifique DNS e logs com: ssh $ServerHost 'docker compose -f $RemoteDir/infra/oci/docker-compose.prod.yml logs -f'"
  }

  if ($SyncWebApp) {
    $envProdPath = Join-Path $RepoRoot "apps\desktop\.env.production"
    if (Test-Path $envProdPath) {
      $lines = Get-Content $envProdPath
      $updated = $false
      $newLines = foreach ($line in $lines) {
        if ($line -match '^VITE_SIGNALING_URL=') {
          $updated = $true
          "VITE_SIGNALING_URL=wss://$apiDomain/ws"
        } else {
          $line
        }
      }
      if (-not $updated) {
        $newLines += "VITE_SIGNALING_URL=wss://$apiDomain/ws"
      }
      Set-Content -Path $envProdPath -Value $newLines -Encoding UTF8
      Write-Host "   [OK] apps/desktop/.env.production atualizado para wss://$apiDomain/ws" -ForegroundColor Green
    }

    Write-Host "   Fazendo build e deploy do Web App no Cloudflare Pages ($PagesProjectName)..." -ForegroundColor Cyan
    & corepack pnpm --filter @cafofo/desktop build
    if ($LASTEXITCODE -ne 0) { throw "Falha no build do frontend." }
    & npx --yes wrangler pages deploy apps/desktop/dist --project-name=$PagesProjectName --branch=main
    if ($LASTEXITCODE -ne 0) { throw "Falha no deploy do Cloudflare Pages." }
  }
}

Write-Host ""
Write-Host "Deploy OCI concluido com sucesso!" -ForegroundColor Green
if ($apiDomain) {
  Write-Host "  Signaling WSS: wss://$apiDomain/ws" -ForegroundColor White
  Write-Host "  Healthcheck:   https://$apiDomain/health" -ForegroundColor White
}
