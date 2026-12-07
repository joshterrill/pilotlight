import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceEnv } from "./workspace.ts";

export function testEnv(workspace = "test-ws"): WorkspaceEnv {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lab-tools-")));
  const env: WorkspaceEnv = {
    workspace,
    workspaceDir: join(base, "workspaces", workspace),
    knowledgeDir: join(base, "knowledge", workspace),
    cacheDir: join(base, "cache", workspace),
  };
  mkdirSync(join(env.workspaceDir, "repo"), { recursive: true });
  return env;
}
