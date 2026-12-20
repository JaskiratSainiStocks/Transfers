@echo off
setlocal
cd /d "%~dp0"

where npm >nul 2>nul
if errorlevel 1 (
  echo Node.js / npm was not found.
  echo Install Node.js LTS from https://nodejs.org then restart your PC and try again.
  pause
  exit /b 1
)

if not exist ".env" (
  if exist ".env.example" (
    copy ".env.example" ".env" >nul
    echo Created .env from .env.example - optional keys can be added there.
  )
)

if not exist "node_modules" (
  echo Installing dependencies for first run...
  call npm install
  if errorlevel 1 (
    echo Failed to install dependencies. Check the error above.
    pause
    exit /b 1
  )
)

echo.
echo Starting NQ Quant Engine on http://localhost:3000 ...
echo Keep this window open while using the app. Press Ctrl+C to stop.
echo.
call npm run dev
echo.
echo Server stopped.
pause
