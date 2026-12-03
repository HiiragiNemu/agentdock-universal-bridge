' Zero-flash background starter for AgentDock Google OAuth Persistent-Refresh Compatibility Proxy
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
scriptsDir = fso.GetParentFolderName(WScript.ScriptFullName)
psScript = scriptsDir & "\Start-GoogleCompat.ps1"
sh.Run "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & psScript & """ -Background", 0, False
