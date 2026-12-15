#!/usr/bin/env bash
# Collects only what the website needs into dist/ (no scripts, README or workflow files).
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf dist && mkdir dist
cp index.html changes.html lk-unlock.js dist/
[ -f worlds.json ] && cp worlds.json dist/
[ -d worlds ] && cp -r worlds dist/
cp site-config/_headers site-config/robots.txt dist/
echo "site: $(find dist -type f | wc -l) files, $(du -sh dist | cut -f1)"
