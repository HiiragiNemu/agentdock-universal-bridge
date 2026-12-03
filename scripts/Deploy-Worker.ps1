# Interactive helper to deploy the optional zero-Docker Cloudflare Worker gateway (gateway/worker.mjs).
$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$gwDir = Join-Path $repoRoot 'gateway'
$exampleCfg = Join-Path $gwDir 'wrangler.jsonc.example'
$targetCfg = Join-Path $gwDir 'wrangler.jsonc'

if (-not (Get-Command npx -ErrorAction SilentlyContinue)) {
    throw 'npx / Node.js (>= 22.4 recommended for local-bridge) is required.'
}

$workerName = Read-Host 'Worker name (default: agentdock-universal-gateway)'
if ([string]::IsNullOrWhiteSpace($workerName)) { $workerName = 'agentdock-universal-gateway' }

$publicOrigin = Read-Host 'Public Worker URL (e.g. https://agentdock-universal-gateway.<your-subdomain>.workers.dev)'
if ([string]::IsNullOrWhiteSpace($publicOrigin) -or -not $publicOrigin.StartsWith('https://')) {
    throw 'PUBLIC_ORIGIN must start with https://'
}
$publicOrigin = $publicOrigin.TrimEnd('/')

$cfgText = (Get-Content -LiteralPath $exampleCfg -Raw)
$cfgText = $cfgText -replace '"name":\s*"[^"]+"', ('"name": "' + $workerName + '"')
$cfgText = $cfgText -replace 'https://your-gateway\.workers\.dev', $publicOrigin
[IO.File]::WriteAllText($targetCfg, $cfgText, ([Text.UTF8Encoding]::new($false)))
Write-Host "[1/4] Generated $targetCfg"

Push-Location $gwDir
try {
    Write-Host '[2/4] Deploying Worker via Wrangler (you may be prompted to sign in to Cloudflare)...'
    npx --yes wrangler deploy
    if ($LASTEXITCODE -ne 0) { throw 'wrangler deploy failed' }

    Write-Host '[3/4] Set BRIDGE_TOKEN secret (shared between Worker and local-bridge.mjs):'
    npx --yes wrangler secret put BRIDGE_TOKEN
    if ($LASTEXITCODE -ne 0) { throw 'wrangler secret put BRIDGE_TOKEN failed' }

    Write-Host '[4/4] Set OAUTH_PASSWORD secret (password you type when linking ChatGPT/Gemini):'
    npx --yes wrangler secret put OAUTH_PASSWORD
    if ($LASTEXITCODE -ne 0) { throw 'wrangler secret put OAUTH_PASSWORD failed' }
} finally {
    Pop-Location
}

Write-Host ''
Write-Host '=== Worker Deployed! Start local bridge with PowerShell: ==='
Write-Host ("`$env:GATEWAY_ORIGIN='$publicOrigin'")
Write-Host '$env:BRIDGE_TOKEN="<your-bridge-token>"'
Write-Host '$env:AGENTDOCK_AUTH_TOKEN="<your-agentdock-bearer-token>"'
Write-Host 'npm run bridge'
