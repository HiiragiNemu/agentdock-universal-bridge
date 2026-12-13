$ErrorActionPreference = 'Stop'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
$hiddenVbs = Join-Path $PSScriptRoot 'Start-GoogleCompatHidden.vbs'

Set-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name 'AgentDockGoogleOAuthCompat' -Value "`"$wscript`" //nologo `"$hiddenVbs`""
Write-Host "Registered HKCU Run autostart: AgentDockGoogleOAuthCompat"

& (Join-Path $PSScriptRoot 'Start-GoogleCompat.ps1') -Background
Start-Sleep -Milliseconds 700
try {
    $req = [System.Net.HttpWebRequest]::Create('http://127.0.0.1:8766/healthz')
    $req.Method = 'GET'
    $req.Proxy = $null
    $req.Timeout = 4000
    $resp = $req.GetResponse()
    try {
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
        Write-Host ("Verified 127.0.0.1:8766 -> " + $body.Trim())
    } finally {
        $resp.Close()
    }
} catch {
    Write-Warning "Proxy started, waiting for local AgentDock on 127.0.0.1:8765."
}
Write-Host 'INSTALL_GOOGLE_COMPAT_AUTOSTART_OK'
