from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest

from supervisor import models
from supervisor.models import HubFile, UnsafeModelFile


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def git_blob_sha1(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def make_snapshot(tmp_path: Path, files: dict[str, bytes]) -> tuple[Path, Path]:
    """Lay files out like the HF cache: snapshots/<rev>/<name> -> ../../blobs/<hash>."""
    cache = tmp_path / "hf-cache"
    repo = cache / "hub" / "models--org--model"
    snapshot = repo / "snapshots" / ("b" * 40)
    (repo / "blobs").mkdir(parents=True)
    for name, data in files.items():
        blob = repo / "blobs" / sha256(data)
        blob.write_bytes(data)
        link = snapshot / name
        link.parent.mkdir(parents=True, exist_ok=True)
        link.symlink_to(os.path.relpath(blob, link.parent))
    return cache, snapshot


def test_only_safe_formats_and_required_metadata_are_selected():
    siblings = [
        HubFile("model-00001-of-00002.safetensors", 10, "a" * 64, None),
        HubFile("tensors/shard-01.safetensors", 10, "b" * 64, None),
        HubFile("config.json", 1, None, "c" * 40),
        HubFile("tokenizer.json", 1, None, "d" * 40),
        HubFile("chat_template.jinja", 1, None, "e" * 40),
        HubFile("pytorch_model.bin", 10, "f" * 64, None),
        HubFile("modeling_custom.py", 1, None, "1" * 40),
        HubFile("README.md", 1, None, "2" * 40),
        HubFile("model.Q4_K_M.gguf", 10, "3" * 64, None),
    ]
    chosen = {f.path for f in models.select_files(siblings, "safetensors", None)}
    assert chosen == {"model-00001-of-00002.safetensors", "tensors/shard-01.safetensors", "config.json",
                      "tokenizer.json", "chat_template.jinja"}

    gguf = {f.path for f in models.select_files(siblings, "gguf", ["model.Q4_K_M.gguf"])}
    assert gguf == {"model.Q4_K_M.gguf", "config.json", "tokenizer.json", "chat_template.jinja"}


@pytest.mark.parametrize("path", ["../escape.safetensors", "/etc/passwd.safetensors", "a/../../b.safetensors",
                                  "a\\..\\b.safetensors", "", "a//b.safetensors", ".git/config.json", "x\x00.json"])
def test_path_traversal_in_repo_file_names_is_rejected(path: str):
    with pytest.raises(UnsafeModelFile):
        models.select_files([HubFile(path, 1, "a" * 64, None)], "safetensors", None)


def test_a_repo_with_no_loadable_weights_is_rejected():
    with pytest.raises(UnsafeModelFile):
        models.select_files([HubFile("pytorch_model.bin", 10, "a" * 64, None), HubFile("config.json", 1, None, "c" * 40)],
                            "safetensors", None)
    with pytest.raises(UnsafeModelFile):
        models.select_files([HubFile("other.gguf", 10, "a" * 64, None)], "gguf", ["wanted.gguf"])


def test_disk_check_keeps_the_reserve_free():
    gib = 2**30
    check = models.disk_check(required_bytes=100 * gib, already_present_bytes=0, total_bytes=1024 * gib,
                              free_bytes=200 * gib, reserve_min_bytes=30 * gib, reserve_fraction=0.10)
    assert check.reserve_bytes == int(102.4 * gib)
    assert not check.fits

    resumed = models.disk_check(required_bytes=100 * gib, already_present_bytes=60 * gib, total_bytes=1024 * gib,
                                free_bytes=200 * gib, reserve_min_bytes=30 * gib, reserve_fraction=0.10)
    assert resumed.fits, "bytes already downloaded do not need space again"

    small = models.disk_check(required_bytes=1, already_present_bytes=0, total_bytes=100 * gib, free_bytes=29 * gib,
                              reserve_min_bytes=30 * gib, reserve_fraction=0.10)
    assert small.reserve_bytes == 30 * gib and not small.fits


def test_verification_records_the_method_actually_used_per_file(tmp_path: Path):
    weights, config, notes = b"w" * 4096, b'{"a": 1}', b"plain"
    cache, snapshot = make_snapshot(tmp_path, {"model.safetensors": weights, "config.json": config, "notes.txt": notes})
    files = [
        HubFile("model.safetensors", len(weights), sha256(weights), None),
        HubFile("config.json", len(config), None, git_blob_sha1(config)),
        HubFile("notes.txt", len(notes), None, None),
    ]
    result = models.verify_snapshot(snapshot, cache, files)
    assert result.ok
    assert {v.path: v.method for v in result.files} == {
        "model.safetensors": "sha256", "config.json": "git_sha1", "notes.txt": "size_only"}
    assert result.counts() == {"files_total": 3, "files_sha256": 1, "files_git_sha1": 1, "files_size_only": 1}


def test_verification_fails_on_wrong_hash_wrong_size_or_missing_file(tmp_path: Path):
    data = b"w" * 100
    cache, snapshot = make_snapshot(tmp_path, {"model.safetensors": data})
    assert not models.verify_snapshot(snapshot, cache, [HubFile("model.safetensors", 100, "0" * 64, None)]).ok
    assert not models.verify_snapshot(snapshot, cache, [HubFile("model.safetensors", 99, sha256(data), None)]).ok
    assert not models.verify_snapshot(snapshot, cache, [HubFile("missing.safetensors", 1, None, None)]).ok


def test_verification_rejects_symlinks_that_escape_the_cache(tmp_path: Path):
    cache, snapshot = make_snapshot(tmp_path, {"config.json": b"{}"})
    outside = tmp_path / "outside.safetensors"
    outside.write_bytes(b"x" * 10)
    (snapshot / "model.safetensors").symlink_to(outside)
    result = models.verify_snapshot(snapshot, cache, [HubFile("model.safetensors", 10, sha256(b"x" * 10), None)])
    assert not result.ok
    assert "outside" in result.files[0].error


def test_manifest_is_promoted_atomically_and_only_verified_snapshots_are_loadable(tmp_path: Path):
    data = b"w" * 10
    cache, snapshot = make_snapshot(tmp_path, {"model.safetensors": data})
    manifests = tmp_path / "manifests"
    files = [HubFile("model.safetensors", 10, sha256(data), None)]
    verified = models.verify_snapshot(snapshot, cache, files)

    path = models.write_manifest(manifests, repo_id="org/model", revision="b" * 40, artifact_format="safetensors",
                                 snapshot_path=snapshot, verification=verified, verified_utc="2026-12-06T20:00:00Z")
    assert path.exists() and not list(manifests.glob("*.tmp"))

    loaded = models.load_manifests(manifests)
    assert len(loaded) == 1
    assert loaded[0].state == "verified" and loaded[0].files == ("model.safetensors",)
    assert models.find_manifest(manifests, "org/model", "b" * 40) is not None
    assert models.find_manifest(manifests, "org/model", "c" * 40) is None

    (manifests / "junk.json").write_text("{not json")
    assert len(models.load_manifests(manifests)) == 1, "an unreadable manifest is ignored, never treated as verified"


def test_a_failed_verification_cannot_be_written_as_a_manifest(tmp_path: Path):
    cache, snapshot = make_snapshot(tmp_path, {"model.safetensors": b"x"})
    bad = models.verify_snapshot(snapshot, cache, [HubFile("model.safetensors", 2, None, None)])
    with pytest.raises(ValueError):
        models.write_manifest(tmp_path / "m", repo_id="org/model", revision="b" * 40, artifact_format="safetensors",
                              snapshot_path=snapshot, verification=bad, verified_utc="2026-12-06T20:00:00Z")


def test_repo_and_revision_inputs_are_validated():
    models.validate_target("nvidia/Qwen3.8-Flash-Next-FP4-Local", "b" * 40)
    for repo, revision in [("../x/y", "b" * 40), ("org/model", "main"), ("org", "b" * 40),
                           ("https://evil.example/x", "b" * 40), ("org/model", "b" * 39)]:
        with pytest.raises(UnsafeModelFile):
            models.validate_target(repo, revision)
