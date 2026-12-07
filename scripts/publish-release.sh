#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools aws jq
load_lab_env
check_account

archive="$ROOT/dist/lab-release.tar.gz"
[ -f "$archive" ] && [ -f "$archive.sha256" ] || die "no build found: run make build first"
sha=$(tr -d '[:space:]' <"$archive.sha256")
[ "$(shasum -a 256 "$archive" | cut -d' ' -f1)" = "$sha" ] || die "dist/lab-release.tar.gz does not match its recorded checksum; rebuild"
bucket=$(cfg release_bucket)
[ -n "$bucket" ] || die "no release bucket configured: run ./init.sh --stage state"
key="releases/$sha/lab-release.tar.gz"
version=$(cat "$ROOT/dist/lab-release.version" 2>/dev/null || echo unversioned)

if aws s3api head-object --bucket "$bucket" --key "$key" >/dev/null 2>&1; then
  say "Release $sha is already in s3://$bucket (same content, nothing to upload)."
else
  confirm_cloud "upload release $version ($(du -h "$archive" | cut -f1)) to s3://$bucket/$key"
  aws s3 cp --only-show-errors "$archive" "s3://$bucket/$key"
fi
jq -n --arg key "$key" --arg sha "$sha" --arg version "$version" \
  '{release_key: $key, release_sha256: $sha, release_version: $version}' >"$ENV_DIR/release.auto.tfvars.json"
say "Pinned release $version in infra/environments/lab/release.auto.tfvars.json"
say "Next: make plan && make apply (updates the release pointer only), then make deploy"
