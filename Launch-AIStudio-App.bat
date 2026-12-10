@echo off
setlocal
set "URL=https://aistudio.google.com/prompts/new_chat"
set "BROWSER="

for %%P in (
  "%ProgramFiles%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
  "%LocalAppData%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles%\BraveSoftware\Brave-Browser\Application\brave.exe"
  "%LocalAppData%\BraveSoftware\Brave-Browser\Application\brave.exe"
  "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
  "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
) do (
  if not defined BROWSER if exist "%%~P" set "BROWSER=%%~P"
)

if not defined BROWSER (
  echo [Error] Chrome / Edge / Brave was not found. Please install Chrome and load the extension/ folder first.
  pause
  exit /b 1
)

echo Launching Google AI Studio standalone desktop window via "%BROWSER%"...
start "" "%BROWSER%" --app="%URL%"
endlocal
