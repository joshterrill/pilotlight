from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

import yaml

IMAGE_PIN = re.compile(r"^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$")
REVISION_PIN = re.compile(r"^[0-9a-f]{40}$")
PROFILE_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


@dataclass(frozen=True)
class Profile:
    id: str
    repo_id: str | None
    revision: str | None
    engine: str
    image: str | None
    artifact_format: str
    quantization: str | None
    architecture: str | None
    license: str | None
    purpose: str
    requires_remote_code: bool
    download_allowed: bool
    enabled: bool
    blockers: tuple[str, ...]
    limits: dict
    capabilities: dict
    resources: dict
    settings: dict
    settings_schema_version: int
    docs_url: str | None


@dataclass(frozen=True)
class Manifest:
    inventory_id: str
    repo_id: str
    revision: str
    state: str  # verified | partial | missing
    snapshot_path: str
    files: tuple[str, ...]
    artifact_format: str | None


def inventory_id(repo_id: str, revision: str) -> str:
    return hashlib.sha256(f"{repo_id}@{revision}".encode()).hexdigest()[:16]


def load_registry(release_root: Path | str) -> dict[str, Profile]:
    root = Path(release_root)
    catalog = yaml.safe_load((root / "models" / "catalog.yaml").read_text())
    lock = yaml.safe_load((root / "config" / "versions.lock.yaml").read_text())
    profiles: dict[str, Profile] = {}
    for entry in catalog["profiles"]:
        profile = _merge(entry, lock, root / "gpu" / "profiles")
        if profile.id in profiles:
            raise ValueError(f"duplicate profile id: {profile.id}")
        profiles[profile.id] = profile
    return profiles


def registry_version(release_root: Path | str) -> str:
    root = Path(release_root)
    digest = hashlib.sha256()
    for path in [root / "models" / "catalog.yaml", root / "config" / "versions.lock.yaml",
                 *sorted((root / "gpu" / "profiles").glob("*.yaml"))]:
        digest.update(path.read_bytes())
    return digest.hexdigest()[:12]


def _merge(entry: dict, lock: dict, profiles_dir: Path) -> Profile:
    profile_id = entry["id"]
    if not PROFILE_ID.match(profile_id):
        raise ValueError(f"invalid profile id: {profile_id!r}")
    blockers = list(entry.get("blockers") or [])

    repo_id = entry.get("repo_id")
    revision = ((lock.get("models") or {}).get(repo_id) or {}).get("revision") if repo_id else None
    if not repo_id:
        blockers.append("No model repository selected.")
    elif not (revision and REVISION_PIN.match(revision)):
        revision = None
        blockers.append(f"Model revision for {repo_id} is not pinned in config/versions.lock.yaml.")

    image = None
    image_ref = entry.get("image_ref")
    pinned = (lock.get("images") or {}).get(image_ref) if image_ref else None
    if pinned and pinned.get("digest"):
        image = f"{pinned['ref'].rsplit(':', 1)[0]}@{pinned['digest']}"
        if not IMAGE_PIN.match(image):
            image = None
    if image is None:
        blockers.append(f"Engine image '{image_ref}' has no audited digest in config/versions.lock.yaml."
                        if image_ref else "No engine image selected.")
    elif not pinned.get("hardware_verified"):
        blockers.append(f"Engine image '{image_ref}' is pinned but not verified on GPU hardware.")

    settings: dict = {}
    schema_version = 0
    runtime_profile = entry.get("runtime_profile")
    if runtime_profile:
        runtime = yaml.safe_load((profiles_dir / f"{runtime_profile}.yaml").read_text())
        if runtime["engine"] != entry["engine"]:
            raise ValueError(f"{profile_id}: runtime profile engine {runtime['engine']} != {entry['engine']}")
        settings = dict(runtime.get("settings") or {})
        schema_version = int(runtime["schema_version"])
    else:
        blockers.append("No runtime profile defined.")

    return Profile(
        id=profile_id,
        repo_id=repo_id,
        revision=revision,
        engine=entry["engine"],
        image=image,
        artifact_format=entry["artifact_format"],
        quantization=entry.get("quantization"),
        architecture=entry.get("architecture"),
        license=entry.get("license"),
        purpose=entry.get("purpose", ""),
        requires_remote_code=bool(entry.get("requires_remote_code", False)),
        download_allowed=bool(entry.get("download_allowed", True)),
        enabled=bool(entry.get("enabled", False)) and not blockers,
        blockers=tuple(blockers),
        limits=dict(entry["limits"]),
        capabilities=dict(entry["capabilities"]),
        resources=dict(entry["resources"]),
        settings=settings,
        settings_schema_version=schema_version,
        docs_url=entry.get("docs_url"),
    )


def profile_json(profile: Profile) -> dict:
    """Wire shape shared with the worker's CatalogProfile contract."""
    return {
        "id": profile.id,
        "repo_id": profile.repo_id,
        "revision": profile.revision,
        "engine": profile.engine,
        "image": profile.image,
        "artifact_format": profile.artifact_format,
        "quantization": profile.quantization,
        "architecture": profile.architecture,
        "purpose": profile.purpose,
        "license": profile.license,
        "enabled": profile.enabled,
        "blockers": list(profile.blockers),
        "limits": profile.limits,
        "capabilities": profile.capabilities,
        "settings": {key: value for key, value in profile.settings.items() if value is not None},
        "settings_schema_version": profile.settings_schema_version,
        "resources": profile.resources,
        "docs_url": profile.docs_url,
    }


if __name__ == "__main__":
    import sys

    release = sys.argv[1] if len(sys.argv) > 1 else "."
    print(json.dumps({"catalog_version": registry_version(release),
                      "profiles": [profile_json(p) for p in load_registry(release).values()]}, indent=2))
