# Zero-config Windows launcher for gateway/google-oauth-compat.mjs.
# Automatically creates a same-user Windows DPAPI encrypted AES-256 key under
# %LOCALAPPDATA%\agentdock-universal-bridge so users never have to manage secrets manually.
param(
    [int]$ListenPort = 8766,
    [int]$UpstreamPort = 8765,
    [ValidateSet('', 'accurate', 'trusted', 'off')]
    [string]$ToolAnnotations = '',
    [switch]$Background
)
$ErrorActionPreference = 'Stop'

function Get-LocalJsonNoProxy([string]$Uri, [int]$TimeoutMs = 3000) {
    $req = [System.Net.HttpWebRequest]::Create($Uri)
    $req.Method = 'GET'
    $req.Proxy = $null
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $resp = $req.GetResponse()
    try {
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        try { return ($reader.ReadToEnd() | ConvertFrom-Json) } finally { $reader.Dispose() }
    } finally {
        $resp.Close()
    }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$compatScript = Join-Path $repoRoot 'gateway\google-oauth-compat.mjs'
if (-not (Test-Path -LiteralPath $compatScript -PathType Leaf)) {
    throw "Missing $compatScript"
}

$nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
    throw 'Node.js (>= 20) not found in PATH. Please install Node.js from https://nodejs.org/'
}
$nodeExe = $nodeCmd.Source

$dataDir = Join-Path $env:LOCALAPPDATA 'agentdock-universal-bridge'
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$keyFile = Join-Path $dataDir 'google-oauth-key.dpapi'
$vaultFile = Join-Path $dataDir 'google-oauth-vault.enc.json'

if (-not (Test-Path -LiteralPath $keyFile -PathType Leaf)) {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    $hex = ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    [Array]::Clear($bytes, 0, $bytes.Length)
    $sec = ConvertTo-SecureString $hex -AsPlainText -Force
    try {
        [IO.File]::WriteAllText($keyFile, (ConvertFrom-SecureString $sec), ([Text.UTF8Encoding]::new($false)))
    } finally {
        $sec.Dispose()
    }
    Write-Host "[Init] Created Windows DPAPI encrypted key -> $keyFile"
}

# Check local AgentDock health (works in both Windows PowerShell 5.1 and PowerShell 7 without system proxy)
try {
    $h = Get-LocalJsonNoProxy ("http://127.0.0.1:$UpstreamPort/healthz") 3000
    Write-Host ("[OK] Local AgentDock online: v" + $h.version)
} catch {
    Write-Warning "Local AgentDock on 127.0.0.1:$UpstreamPort is not responding yet. Proxy will still listen and forward once AgentDock starts."
}

$secure = (Get-Content -LiteralPath $keyFile -Raw).Trim() | ConvertTo-SecureString
$ptr = [IntPtr]::Zero
$prevKey = [Environment]::GetEnvironmentVariable('GOOGLE_OAUTH_ENCRYPTION_KEY', 'Process')
$prevState = [Environment]::GetEnvironmentVariable('GOOGLE_OAUTH_STATE_FILE', 'Process')
$prevListen = [Environment]::GetEnvironmentVariable('COMPAT_LISTEN_PORT', 'Process')
$prevUp = [Environment]::GetEnvironmentVariable('AGENTDOCK_UPSTREAM_PORT', 'Process')
$prevAnn = [Environment]::GetEnvironmentVariable('GOOGLE_OAUTH_TOOL_ANNOTATIONS', 'Process')
try {
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    $env:GOOGLE_OAUTH_ENCRYPTION_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    $env:GOOGLE_OAUTH_STATE_FILE = $vaultFile
    $env:COMPAT_LISTEN_PORT = [string]$ListenPort
    $env:AGENTDOCK_UPSTREAM_PORT = [string]$UpstreamPort
    if (-not [string]::IsNullOrWhiteSpace($ToolAnnotations)) {
        $env:GOOGLE_OAUTH_TOOL_ANNOTATIONS = $ToolAnnotations
    } elseif ([string]::IsNullOrWhiteSpace($env:GOOGLE_OAUTH_TOOL_ANNOTATIONS)) {
        $env:GOOGLE_OAUTH_TOOL_ANNOTATIONS = 'accurate'
    }

    if ($Background) {
        $logOut = Join-Path $dataDir 'google-compat.stdout.log'
        $logErr = Join-Path $dataDir 'google-compat.stderr.log'
        $p = Start-Process -FilePath $nodeExe -ArgumentList ('"' + $compatScript + '"') -WorkingDirectory $repoRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput $logOut -RedirectStandardError $logErr
        Write-Host "[OK] Started Google OAuth compat proxy in background (PID=$($p.Id), 127.0.0.1:$ListenPort -> 127.0.0.1:$UpstreamPort)"
    } else {
        Write-Host "[OK] Listening on http://127.0.0.1:$ListenPort -> upstream http://127.0.0.1:$UpstreamPort (annotations=$($env:GOOGLE_OAUTH_TOOL_ANNOTATIONS), Ctrl+C to stop)"
        & $nodeExe $compatScript
    }
} finally {
    [Environment]::SetEnvironmentVariable('GOOGLE_OAUTH_ENCRYPTION_KEY', $prevKey, 'Process')
    [Environment]::SetEnvironmentVariable('GOOGLE_OAUTH_STATE_FILE', $prevState, 'Process')
    [Environment]::SetEnvironmentVariable('COMPAT_LISTEN_PORT', $prevListen, 'Process')
    [Environment]::SetEnvironmentVariable('AGENTDOCK_UPSTREAM_PORT', $prevUp, 'Process')
    [Environment]::SetEnvironmentVariable('GOOGLE_OAUTH_TOOL_ANNOTATIONS', $prevAnn, 'Process')
    if ($ptr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
    if ($secure -is [IDisposable]) { $secure.Dispose() }
}
