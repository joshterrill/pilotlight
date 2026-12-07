from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
from dataclasses import dataclass
from fnmatch import fnmatch
from pathlib import Path, PurePosixPath

from .registry import Manifest, inventory_id

REPO_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")
REVISION = re.compile(r"^[0-9a-f]{40}$")
_SAFE_PART = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+=-]{0,200}$")

WEIGHT_PATTERNS = {"safetensors": ("*.safetensors",), "gguf": ("*.gguf",)}
# No *.py, *.bin, *.pt, *.pkl — ever.
SUPPORT_PATTERNS = ("config.json", "generation_config.json", "tokenizer.json", "tokenizer_config.json",
                    "special_tokens_map.json", "added_tokens.json", "vocab.json", "merges.txt", "vocab.txt",
                    "tokenizer.model", "chat_template.jinja", "chat_template.json", "preprocessor_config.json",
                    "processor_config.json", "*.safetensors.index.json", "hf_quant_config.json")
_HASH_CHUNK = 8 * 2**20


class UnsafeModelFile(ValueError):
    """A repository, revision or file name that must not be downloaded."""


@dataclass(frozen=True)
class HubFile:
    path: str
    size: int | None
    sha256: str | None
    blob_id: str | None


@dataclass(frozen=True)
class DiskCheck:
    required_bytes: int
    free_bytes: int
    reserve_bytes: int
    fits: bool


@dataclass(frozen=True)
class FileVerification:
    path: str
    size: int | None
    method: str  # sha256 | git_sha1 | size_only | failed
    error: str | None = None


@dataclass(frozen=True)
class Verification:
    files: tuple[FileVerification, ...]

    @property
    def ok(self) -> bool:
        return bool(self.files) and all(f.error is None for f in self.files)

    def counts(self) -> dict[str, int]:
        return {
            "files_total": len(self.files),
            "files_sha256": sum(f.method == "sha256" for f in self.files),
            "files_git_sha1": sum(f.method == "git_sha1" for f in self.files),
            "files_size_only": sum(f.method == "size_only" for f in self.files),
        }


def validate_target(repo_id: str, revision: str) -> None:
    if not REPO_ID.match(repo_id):
        raise UnsafeModelFile(f"invalid repository id: {repo_id!r}")
    if not REVISION.match(revision):
        raise UnsafeModelFile("revision must be a full 40-character commit SHA")


def safe_relative_path(path: str) -> bool:
    if not path or "\\" in path or "\x00" in path or path.startswith("/"):
        return False
    parts = path.split("/")
    return all(_SAFE_PART.match(part) and part not in (".", "..") for part in parts) and PurePosixPath(path).parts == tuple(parts)


def select_files(siblings: list[HubFile], artifact_format: str, wanted_weights: list[str] | None) -> list[HubFile]:
    for file in siblings:
        if not safe_relative_path(file.path):
            raise UnsafeModelFile(f"unsafe file path in repository: {file.path!r}")
    weight_patterns = WEIGHT_PATTERNS[artifact_format]
    chosen: list[HubFile] = []
    has_weights = False
    for file in siblings:
        name = PurePosixPath(file.path).name
        is_weight = any(fnmatch(name, pattern) for pattern in weight_patterns)
        if is_weight and wanted_weights is not None and file.path not in wanted_weights:
            continue
        is_support = "/" not in file.path and any(fnmatch(name, pattern) for pattern in SUPPORT_PATTERNS)
        if is_weight or is_support:
            has_weights = has_weights or is_weight
            chosen.append(file)
    if not has_weights:
        raise UnsafeModelFile(f"repository has no {artifact_format} weights to load (pickle/Python files are never fetched)")
    return chosen


def disk_check(*, required_bytes: int, already_present_bytes: int, total_bytes: int, free_bytes: int,
               reserve_min_bytes: int, reserve_fraction: float) -> DiskCheck:
    reserve = max(reserve_min_bytes, int(total_bytes * reserve_fraction))
    remaining = max(0, required_bytes - already_present_bytes)
    return DiskCheck(required_bytes=remaining, free_bytes=free_bytes, reserve_bytes=reserve,
                     fits=free_bytes - remaining >= reserve)


def verify_snapshot(snapshot_dir: Path, cache_root: Path, files: list[HubFile]) -> Verification:
    cache_real = Path(os.path.realpath(cache_root))
    results: list[FileVerification] = []
    for file in files:
        if not safe_relative_path(file.path):
            results.append(FileVerification(file.path, None, "failed", "unsafe path"))
            continue
        real = Path(os.path.realpath(snapshot_dir / file.path))
        if cache_real not in real.parents:
            results.append(FileVerification(file.path, None, "failed", "resolves outside the model cache"))
            continue
        if not real.is_file():
            results.append(FileVerification(file.path, None, "failed", "missing"))
            continue
        size = real.stat().st_size
        if file.size is not None and size != file.size:
            results.append(FileVerification(file.path, size, "failed", f"size {size} != expected {file.size}"))
            continue
        if file.sha256:
            ok, method = _digest(real, "sha256") == file.sha256, "sha256"
        elif file.blob_id:
            ok, method = _digest(real, "sha1", prefix=b"blob %d\0" % size) == file.blob_id, "git_sha1"
        else:
            ok, method = True, "size_only"
        results.append(FileVerification(file.path, size, method if ok else "failed", None if ok else "hash mismatch"))
    return Verification(tuple(results))


def _digest(path: Path, algorithm: str, prefix: bytes = b"") -> str:
    digest = hashlib.new(algorithm, prefix)
    with path.open("rb") as handle:
        while chunk := handle.read(_HASH_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def write_manifest(manifests_dir: Path, *, repo_id: str, revision: str, artifact_format: str, snapshot_path: Path,
                   verification: Verification, verified_utc: str) -> Path:
    if not verification.ok:
        raise ValueError("refusing to write a manifest for a snapshot that failed verification")
    validate_target(repo_id, revision)
    manifests_dir.mkdir(parents=True, exist_ok=True)
    body = {
        "schema": 1,
        "inventory_id": inventory_id(repo_id, revision),
        "repo_id": repo_id,
        "revision": revision,
        "artifact_format": artifact_format,
        "snapshot_path": str(snapshot_path),
        "verified_at": verified_utc,
        "logical_bytes": sum(f.size or 0 for f in verification.files),
        "verification": verification.counts(),
        "files": [{"path": f.path, "size": f.size, "method": f.method} for f in verification.files],
    }
    final = manifests_dir / f"{body['inventory_id']}.json"
    temp = final.with_suffix(".tmp")
    with temp.open("w") as handle:
        json.dump(body, handle, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temp, final)
    return final


def read_manifest_file(path: Path) -> dict | None:
    try:
        body = json.loads(path.read_text())
        validate_target(body["repo_id"], body["revision"])
        if body["inventory_id"] != inventory_id(body["repo_id"], body["revision"]) or not body["files"]:
            return None
        return body
    except (OSError, ValueError, KeyError, TypeError):
        return None


def load_manifests(manifests_dir: Path) -> list[Manifest]:
    manifests = []
    for path in sorted(manifests_dir.glob("*.json")) if manifests_dir.is_dir() else []:
        body = read_manifest_file(path)
        if body is None:
            continue
        present = Path(body["snapshot_path"]).is_dir()
        manifests.append(Manifest(
            inventory_id=body["inventory_id"], repo_id=body["repo_id"], revision=body["revision"],
            state="verified" if present else "missing", snapshot_path=body["snapshot_path"],
            files=tuple(f["path"] for f in body["files"]), artifact_format=body.get("artifact_format"),
        ))
    return manifests


def find_manifest(manifests_dir: Path, repo_id: str, revision: str) -> Manifest | None:
    wanted = inventory_id(repo_id, revision)
    return next((m for m in load_manifests(manifests_dir) if m.inventory_id == wanted), None)


def cache_repo_dir(cache_root: Path, repo_id: str) -> Path:
    return cache_root / "hub" / ("models--" + repo_id.replace("/", "--"))


def snapshot_dir(cache_root: Path, repo_id: str, revision: str) -> Path:
    validate_target(repo_id, revision)
    return cache_repo_dir(cache_root, repo_id) / "snapshots" / revision


def dir_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, names in os.walk(path):
        for name in names:
            try:
                stat = os.lstat(os.path.join(root, name))
            except OSError:
                continue
            if not os.path.islink(os.path.join(root, name)):
                total += stat.st_size
    return total


def inventory(models_root: Path, reserve_bytes_for: callable, loaded: tuple[str, str] | None, observed_utc: str,
              boot_id: str) -> dict:
    cache_root = models_root / "hf-cache"
    manifests_dir = models_root / "manifests"
    usage = shutil.disk_usage(models_root)
    items = []
    seen_repo_dirs: set[Path] = set()

    for path in sorted(manifests_dir.glob("*.json")) if manifests_dir.is_dir() else []:
        body = read_manifest_file(path)
        if body is None:
            continue
        repo_dir = cache_repo_dir(cache_root, body["repo_id"])
        seen_repo_dirs.add(repo_dir)
        present = Path(body["snapshot_path"]).is_dir()
        items.append({
            "inventory_id": body["inventory_id"], "repo_id": body["repo_id"], "revision": body["revision"],
            "state": "verified" if present else "missing",
            "artifact_format": body.get("artifact_format"), "quantization": None,
            "logical_bytes": body.get("logical_bytes"),
            "reclaimable_bytes": dir_bytes(repo_dir) if repo_dir.is_dir() else 0,
            "verified_at": body.get("verified_at"), "verification": body.get("verification"),
            "loaded": loaded == (body["repo_id"], body["revision"]),
        })

    hub = cache_root / "hub"
    for repo_dir in sorted(hub.glob("models--*")) if hub.is_dir() else []:
        if repo_dir in seen_repo_dirs:
            continue
        repo_id = repo_dir.name[len("models--"):].replace("--", "/", 1)
        revisions = sorted(p.name for p in (repo_dir / "snapshots").glob("*") if REVISION.match(p.name)) or [None]
        for revision in revisions:
            if revision is None or not REPO_ID.match(repo_id):
                continue
            items.append({
                "inventory_id": inventory_id(repo_id, revision), "repo_id": repo_id, "revision": revision,
                "state": "partial", "artifact_format": None, "quantization": None, "logical_bytes": None,
                "reclaimable_bytes": dir_bytes(repo_dir), "verified_at": None, "verification": None, "loaded": False,
            })

    return {
        "observed_at": observed_utc, "boot_id": boot_id,
        "volume": {"total_bytes": usage.total, "free_bytes": usage.free, "reserve_bytes": reserve_bytes_for(usage.total)},
        "items": items,
    }
