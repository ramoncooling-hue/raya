#!/usr/bin/env bash
# Raya 4.x 零 Token 自动化验收门禁脚本（供 DSH 免费池 / Gemini / 总师一键调用）
set -euo pipefail
ROOT="$HOME/Documents/02-raya-control-tower/02-work/raya"
cd "$ROOT"

echo "[gate 1/4] check-visual..."
node scripts/check-visual.mjs public/index.html

echo "[gate 2/4] JS syntax & 0-textarea..."
node -e '
const fs = require("fs");
const html = fs.readFileSync("public/index.html", "utf8");
if (/<textarea/i.test(html)) { console.error("FAIL: found <textarea>"); process.exit(1); }
const ms = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
ms.forEach((m) => new Function(m[1]));
console.log("[gate 2/4] PASS: JS syntax OK, scripts=" + ms.length + ", 0 textarea");
'

echo "[gate 3/4] npm test..."
npm test | tail -n 10

if [[ "${1:-}" == "--build-app" ]]; then
  echo "[gate 4/4] build-app.sh..."
  bash app/build-app.sh
else
  echo "[gate 4/4] skip build-app (pass --build-app if app/main.swift changed)"
fi
echo "[VERIFY-GATE] ALL PASS"
