@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\Install-GoogleCompatAutostart.ps1"
echo.
pause
