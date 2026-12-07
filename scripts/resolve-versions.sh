#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools curl jq uv
py() { uv run --quiet --project "$ROOT/gpu" python "$@"; } # PyYAML comes from the GPU project's locked environment
LOCK="$ROOT/config/versions.lock.yaml"
today=$(date -u +%Y-%m-%d)

digest_for() { # registry/repository:tag -> sha256:... (manifest list digest), or empty
  local ref=$1 registry repository tag token accept
  registry=${ref%%/*}
  repository=${ref#*/}; tag=${repository##*:}; repository=${repository%:*}
  accept="application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json"
  case "$registry" in
    docker.io) token=$(curl -fsSL --max-time 20 "https://auth.docker.io/token?service=registry.docker.io&scope=repository:$repository:pull" | jq -r .token); registry="registry-1.docker.io" ;;
    ghcr.io) token=$(curl -fsSL --max-time 20 "https://ghcr.io/token?scope=repository:$repository:pull" | jq -r .token) ;;
    *) return 0 ;;
  esac
  curl -fsSI --max-time 20 -H "Authorization: Bearer $token" -H "Accept: $accept" "https://$registry/v2/$repository/manifests/$tag" 2>/dev/null \
    | tr -d '\r' | awk 'tolower($1) == "docker-content-digest:" { print $2 }'
}
revision_for() { curl -fsSL --max-time 20 "https://huggingface.co/api/models/$1/revision/main" 2>/dev/null | jq -r '.sha // empty'; }

resolved=$(mktemp)
trap 'rm -f "$resolved"' EXIT
py - "$LOCK" <<'PY' >"$resolved.refs"
import sys, yaml
lock = yaml.safe_load(open(sys.argv[1]))
for name, image in (lock.get("images") or {}).items(): print("image", name, image["ref"])
for repo in (lock.get("models") or {}): print("model", repo, repo)
PY
: >"$resolved"
while read -r kind name ref; do
  if [ "$kind" = image ]; then value=$(digest_for "$ref" || true); else value=$(revision_for "$ref" || true); fi
  printf '%s\t%s\t%s\n' "$kind" "$name" "${value:-}" >>"$resolved"
  if [ -n "${value:-}" ]; then printf 'resolved %-6s %-44s %s\n' "$kind" "$name" "$value" >&2; else printf 'UNRESOLVED %-4s %s (stays blocked)\n' "$kind" "$name" >&2; fi
done <"$resolved.refs"
rm -f "$resolved.refs"

py - "$LOCK" "$resolved" "$today" "${1:-}" <<'PY'
import sys, yaml
path, resolved, today, mode = sys.argv[1:5]
lock = yaml.safe_load(open(path))
for line in open(resolved):
    kind, name, value = line.rstrip("\n").split("\t")
    entry = lock["images" if kind == "image" else "models"][name]
    key = "digest" if kind == "image" else "revision"
    if value and entry.get(key) != value:
        entry[key], entry["resolved_at"] = value, today
        if kind == "image": entry["hardware_verified"] = False  # a new digest has not been tested
header = "".join(line for line in open(path) if line.startswith("#"))
text = header + yaml.safe_dump(lock, sort_keys=False, default_flow_style=False)
if mode == "--write": open(path, "w").write(text)
else: sys.stdout.write(text)
PY
