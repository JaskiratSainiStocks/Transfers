@echo off
setlocal
cd /d "%~dp0"

if not exist ".env" (
  if exist ".env.example" (
    copy ".env.example" ".env" >nul
    echo Created .env from .env.example (optional keys can be added there).
  )
)

if not exist "node_modules" (
  echo Installing dependencies (first run only)...
  call npm install
  if errorlevel 1 (
    echo Failed to install dependencies. Make sure Node.js 20+ is installed.
    pause
    exit /b 1
  )
)

echo.
echo Starting NQ Quant Engine on http://localhost:3000 ...
echo Keep this window open while using the app. Press Ctrl+C to stop.
echo.
call npm run dev
pause
