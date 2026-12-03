@echo off
chcp 65001 >nul
echo Starting AgentDock Google OAuth Persistent-Refresh Compatibility Proxy...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Start-GoogleCompat.ps1" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Failed to start. See message above.
  pause
)
