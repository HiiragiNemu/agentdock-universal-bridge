$ErrorActionPreference = 'Stop'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$hiddenVbs = Join-Path $PSScriptRoot 'Start-GoogleCompatHidden.vbs'

Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AgentDockGoogleOAuthCompat' -Value "`"$wscript`" //nologo `"$hiddenVbs`""
Write-Host "Registered HKCU Run autostart: AgentDockGoogleOAuthCompat"

& (Join-Path $PSScriptRoot 'Start-GoogleCompat.ps1') -Background
Start-Sleep -Milliseconds 700
try {
    $h = Invoke-RestMethod -Uri 'http://127.0.0.1:8766/healthz' -NoProxy -TimeoutSec 4
    Write-Host ("Verified 127.0.0.1:8766 -> " + ($h | ConvertTo-Json -Compress))
} catch {
    Write-Warning "Proxy started, waiting for local AgentDock on 127.0.0.1:8765."
}
Write-Host 'INSTALL_GOOGLE_COMPAT_AUTOSTART_OK'
