#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
FAILURES=0
need() { if command -v "$1" >/dev/null 2>&1; then ok "$1 ($("$@" 2>&1 | head -1))"; else bad "$1 is not installed — $3"; fi; }
want() { if command -v "$1" >/dev/null 2>&1; then ok "$1"; else skip "$1 not installed — $2"; fi; }

say "Required to set up and deploy:"
need terraform version "install Terraform >= 1.11"
need aws --version "install AWS CLI v2"
need jq --version "install jq"
need openssl version "install OpenSSL or use the system LibreSSL"
say "Required to build and test:"
need bun --version "https://bun.sh"
need uv --version "https://docs.astral.sh/uv/"
say "Optional:"
want shellcheck "used by 'make lint'"
want tflint "used by 'make lint'"
if [ -f "$LAB_CONFIG" ]; then ok "this clone is initialised (.lab/config.env)"; else skip "not initialised yet: run ./init.sh"; fi
[ "$FAILURES" -eq 0 ] || die "$FAILURES required tool(s) missing"
