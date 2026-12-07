#!/usr/bin/env bash
set -Eeuo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
require_tools bun python3 uv

OUT="$ROOT/dist"
STAGE="$OUT/release"
VERSION=${LAB_RELEASE_VERSION:-$(git -C "$ROOT" describe --tags --always --dirty 2>/dev/null || true)}
COMMIT=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo "")

rm -rf "$STAGE"
mkdir -p "$STAGE/bin" "$STAGE/worker" "$STAGE/gpu" "$STAGE/config" "$STAGE/examples"

say "Installing locked dependencies"
(cd "$ROOT" && bun install --frozen-lockfile >/dev/null)

say "Building the dashboard"
(cd "$ROOT/apps/dashboard" && bun run build >/dev/null)
cp -R "$ROOT/apps/dashboard/dist" "$STAGE/dashboard"

say "Compiling the control plane and gateway for linux-x64"
(cd "$ROOT" && bun build --compile --target=bun-linux-x64 --outfile "$STAGE/bin/lab-control" apps/control-plane/src/main.ts >/dev/null)
(cd "$ROOT" && bun build --compile --target=bun-linux-x64 --outfile "$STAGE/bin/lab-gateway" apps/inference-gateway/src/main.ts >/dev/null)

say "Bundling worker tools"
(cd "$ROOT/worker/tools" && bun run build >/dev/null)
cp -R "$ROOT/worker/tools/dist/tools" "$STAGE/worker/tools"
mkdir -p "$STAGE/worker/opencode"
cp "$ROOT/worker/tools/dist/opencode/generate-config.js" "$STAGE/worker/opencode/"
cp -R "$ROOT/worker/opencode/AGENTS.md" "$ROOT/worker/opencode/profiles" "$ROOT/worker/opencode/config.template.json" "$STAGE/worker/opencode/"
cp -R "$ROOT/worker/sandbox" "$ROOT/worker/services" "$ROOT/worker/bin" "$STAGE/worker/"

say "Collecting GPU sources, host scripts and configuration"
for part in supervisor idle_guard adapters profiles services; do cp -R "$ROOT/gpu/$part" "$STAGE/gpu/$part"; done
cp "$ROOT/gpu/pyproject.toml" "$ROOT/gpu/uv.lock" "$ROOT/gpu/.python-version" "$STAGE/gpu/"
# Hosts install with pip --require-hashes from this file; nothing is resolved on the host.
(cd "$ROOT/gpu" && uv export --frozen --no-dev --no-emit-project --format requirements-txt --output-file "$STAGE/gpu/requirements.txt" >/dev/null)
mkdir -p "$STAGE/scripts"
cp -R "$ROOT/scripts/host" "$STAGE/scripts/host"
cp "$ROOT/scripts/update-services.sh" "$ROOT/scripts/backup.sh" "$STAGE/scripts/"
cp -R "$ROOT/models" "$STAGE/models"
cp "$ROOT/config/defaults.yaml" "$ROOT/config/versions.lock.yaml" "$STAGE/config/"
[ ! -f "$ROOT/config/pricing.json" ] || cp "$ROOT/config/pricing.json" "$STAGE/config/"
cp -R "$ROOT/examples/benchmark-prompts" "$STAGE/examples/benchmark-prompts"
find "$STAGE" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
find "$STAGE" -name '.DS_Store' -delete 2>/dev/null || true

python3 - "$STAGE" "$VERSION" "$COMMIT" "$OUT/lab-release.tar.gz" <<'PY'
import gzip, hashlib, json, os, sys, tarfile

stage, version, commit, archive = sys.argv[1:5]
files = {}
for root, dirs, names in os.walk(stage):
    dirs.sort()
    for name in sorted(names):
        path = os.path.join(root, name)
        with open(path, "rb") as handle:
            files[os.path.relpath(path, stage)] = hashlib.sha256(handle.read()).hexdigest()
# Outside git there is no commit to name the build after: name it after its contents, so the same sources
# always produce the same version and therefore the same archive.
if not version:
    version = "dev-" + hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()[:12]
with open(os.path.join(stage, "manifest.json"), "w") as handle:
    json.dump({"version": version, "commit": commit or None, "files": files}, handle, indent=1, sort_keys=True)

# Fixed owners, modes and timestamps, with sorted names: the same sources must always give the same SHA-256.
def normalise(info):
    info.uid = info.gid = 0
    info.uname = info.gname = "root"
    info.mtime = 0
    info.mode = 0o755 if (info.isdir() or info.mode & 0o100) else 0o644
    return info

with open(archive, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as zipped, tarfile.open(fileobj=zipped, mode="w") as tar:
    for root, dirs, names in os.walk(stage):
        dirs.sort()
        for name in sorted(dirs + names):
            path = os.path.join(root, name)
            tar.add(path, arcname=os.path.relpath(path, stage), recursive=False, filter=normalise)
digest = hashlib.sha256(open(archive, "rb").read()).hexdigest()
with open(archive + ".sha256", "w") as handle:
    handle.write(digest + "\n")
print(f"{digest}  {os.path.getsize(archive)} bytes  version {version}")
with open(os.path.join(os.path.dirname(archive), "lab-release.version"), "w") as handle:
    handle.write(version + "\n")
PY
say "Built dist/lab-release.tar.gz"
