#!/usr/bin/env bash
set -euo pipefail

case "${CI_TYPECHECK_ALREADY_PASSED:-false}" in
  false) exec pnpm build:production ;;
  # What `pnpm build:artifacts` runs, without fetching pnpm into the container first.
  true) exec node scripts/build-artifacts.mjs ;;
  *) echo "CI_TYPECHECK_ALREADY_PASSED must be true or false" >&2; exit 1 ;;
esac
