$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$compatScript = Join-Path $repoRoot 'gateway\google-oauth-compat.mjs'

Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AgentDockGoogleOAuthCompat' -ErrorAction SilentlyContinue
Write-Host "Removed HKCU Run autostart: AgentDockGoogleOAuthCompat"

Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.IndexOf($compatScript, [StringComparison]::OrdinalIgnoreCase) -ge 0
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "Stopped google-oauth-compat.mjs PID=$($_.ProcessId)"
}
Write-Host 'UNINSTALL_GOOGLE_COMPAT_AUTOSTART_OK'
