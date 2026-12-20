#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if [ ! -f ".env" ] && [ -f ".env.example" ]; then
  cp ".env.example" ".env"
  echo "Created .env from .env.example (optional keys can be added there)."
fi

if [ ! -d "node_modules" ]; then
  echo "Installing dependencies (first run only)..."
  npm install
fi

echo ""
echo "Starting NQ Quant Engine on http://localhost:${PORT:-3000} ..."
echo "Keep this terminal open while using the app. Press Ctrl+C to stop."
echo ""
npm run dev
