/** Same merge rules as gpu/supervisor/registry.py (tests/contract checks the two produce identical output). */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CatalogProfile, CatalogResponse } from "@lab/contracts";

const IMAGE_PIN = /^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$/;
const REVISION_PIN = /^[0-9a-f]{40}$/;
const PROFILE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

type Yaml = Record<string, any>;
const yaml = (path: string): Yaml => Bun.YAML.parse(readFileSync(path, "utf8")) as Yaml;

export interface Catalog extends CatalogResponse {
  downloadAllowed: Map<string, boolean>;
}

export function loadCatalog(releaseRoot: string): Catalog {
  const catalogPath = join(releaseRoot, "models", "catalog.yaml");
  const lockPath = join(releaseRoot, "config", "versions.lock.yaml");
  const profilesDir = join(releaseRoot, "gpu", "profiles");
  const lock = yaml(lockPath);
  const profiles: CatalogProfile[] = [];
  const downloadAllowed = new Map<string, boolean>();

  for (const entry of yaml(catalogPath).profiles as Yaml[]) {
    if (!PROFILE_ID.test(entry.id)) throw new Error(`invalid profile id: ${entry.id}`);
    if (downloadAllowed.has(entry.id)) throw new Error(`duplicate profile id: ${entry.id}`);
    const blockers: string[] = [...(entry.blockers ?? [])];

    const repoId: string | null = entry.repo_id ?? null;
    let revision: string | null = repoId ? (lock.models?.[repoId]?.revision ?? null) : null;
    if (!repoId) blockers.push("No model repository selected.");
    else if (!(revision && REVISION_PIN.test(revision))) {
      revision = null;
      blockers.push(`Model revision for ${repoId} is not pinned in config/versions.lock.yaml.`);
    }

    let image: string | null = null;
    const imageRef: string | null = entry.image_ref ?? null;
    const pinned = imageRef ? lock.images?.[imageRef] : null;
    if (pinned?.digest) {
      const candidate = `${String(pinned.ref).replace(/:[^:/]*$/, "")}@${pinned.digest}`;
      if (IMAGE_PIN.test(candidate)) image = candidate;
    }
    if (image === null) {
      blockers.push(imageRef ? `Engine image '${imageRef}' has no audited digest in config/versions.lock.yaml.` : "No engine image selected.");
    }
    if (image !== null && !pinned.hardware_verified) blockers.push(`Engine image '${imageRef}' is pinned but not verified on GPU hardware.`);

    let settings: Yaml = {};
    let schemaVersion = 0;
    if (entry.runtime_profile) {
      const runtime = yaml(join(profilesDir, `${entry.runtime_profile}.yaml`));
      if (runtime.engine !== entry.engine) throw new Error(`${entry.id}: runtime profile engine ${runtime.engine} != ${entry.engine}`);
      settings = runtime.settings ?? {};
      schemaVersion = Number(runtime.schema_version);
    } else {
      blockers.push("No runtime profile defined.");
    }

    downloadAllowed.set(entry.id, entry.download_allowed ?? true);
    profiles.push({
      id: entry.id,
      repo_id: repoId,
      revision,
      engine: entry.engine,
      image,
      artifact_format: entry.artifact_format,
      quantization: entry.quantization ?? null,
      architecture: entry.architecture ?? null,
      purpose: entry.purpose ?? "",
      license: entry.license ?? null,
      enabled: Boolean(entry.enabled) && blockers.length === 0,
      blockers,
      limits: entry.limits,
      capabilities: entry.capabilities,
      settings: Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null)) as CatalogProfile["settings"],
      settings_schema_version: schemaVersion,
      resources: entry.resources,
      docs_url: entry.docs_url ?? null,
    });
  }

  const digest = createHash("sha256");
  for (const path of [catalogPath, lockPath, ...readdirSync(profilesDir).filter((name) => name.endsWith(".yaml")).sort().map((name) => join(profilesDir, name))]) {
    digest.update(readFileSync(path));
  }
  return { catalog_version: digest.digest("hex").slice(0, 12), profiles, downloadAllowed };
}
