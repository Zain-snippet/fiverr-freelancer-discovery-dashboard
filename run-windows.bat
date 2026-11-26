@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 or newer is required.
  echo Install it from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)
start "Fiverr Finder Server" cmd /k "cd /d "%~dp0" && node server.mjs"
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:4173
endlocal
