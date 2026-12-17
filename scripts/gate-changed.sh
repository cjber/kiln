#!/usr/bin/env bash
# Fast local gate for the branch's changed files: biome on them, tsc, then the tests named for them.
set -euo pipefail
base=$(git merge-base origin/main HEAD)
mapfile -t files < <(git diff --name-only --diff-filter=d "$base" -- '*.ts' '*.js' '*.json' '*.html' '*.css')
if [ "${#files[@]}" -gt 0 ]; then bunx biome ci "${files[@]}"; fi
bunx tsc --noEmit -p .
tests=()
for f in "${files[@]}"; do
  case "$f" in
    *.test.ts) tests+=("$f") ;;
    src/*.ts) t="${f%.*}.test.ts"; [ -f "$t" ] && tests+=("$t") ;;
  esac
done
if [ "${#tests[@]}" -gt 0 ]; then bun test "${tests[@]}"; fi
bun scripts/changelog.ts --check
