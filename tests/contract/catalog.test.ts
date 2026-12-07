import { expect, test } from "bun:test";
import { join } from "node:path";
import { CatalogResponse, validationErrors } from "@lab/contracts";
import { loadCatalog } from "@lab/control-plane/src/catalog.ts";

const root = join(import.meta.dir, "..", "..");

test("TypeScript and Python merge the catalog identically", async () => {
  const fromPython = await Bun.file(join(import.meta.dir, "fixtures", "catalog.json")).json();
  const { downloadAllowed: _unused, ...fromTypeScript } = loadCatalog(root);
  expect(fromTypeScript).toEqual(fromPython);
  expect(validationErrors(CatalogResponse, fromTypeScript)).toEqual([]);
});

test("nothing in the shipped catalog is launchable until pinned and verified", () => {
  const catalog = loadCatalog(root);
  expect(catalog.profiles.length).toBeGreaterThanOrEqual(6);
  for (const profile of catalog.profiles) {
    if (profile.revision === null || profile.image === null) {
      expect(profile.enabled).toBe(false);
      expect(profile.blockers.length).toBeGreaterThan(0);
    }
  }
  expect(catalog.downloadAllowed.get("deepseek-offload-research")).toBe(false);
});
