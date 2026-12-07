/**
 * The workspace scope comes from the process environment that the session wrapper sets, never from a tool
 * argument, so a tool call cannot name another workspace.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./errors.ts";

export interface WorkspaceEnv {
  workspace: string;
  workspaceDir: string;
  knowledgeDir: string;
  cacheDir: string;
}

const WORKSPACE_NAME = /^[a-z0-9][a-z0-9-]{1,39}$/;

export function loadEnv(env: Record<string, string | undefined> = process.env): WorkspaceEnv {
  const workspace = env.LAB_WORKSPACE ?? "";
  if (!WORKSPACE_NAME.test(workspace)) {
    throw new ToolError("workspace_not_configured", "LAB_WORKSPACE must be set by the session wrapper to a valid workspace name");
  }
  return {
    workspace,
    workspaceDir: env.LAB_WORKSPACE_DIR ?? `/srv/lab/workspaces/${workspace}`,
    knowledgeDir: env.LAB_KNOWLEDGE_DIR ?? `/srv/lab/knowledge/${workspace}`,
    cacheDir: env.LAB_CACHE_DIR ?? `/srv/lab/cache/${workspace}`,
  };
}

/** The target itself may not exist yet; its existing ancestors are checked. */
export function resolveInside(root: string, target: string): string {
  const rootReal = realpathSync(root);
  let absolute = isAbsolute(target) ? resolve(target) : resolve(rootReal, target);
  if (absolute === root || absolute.startsWith(root + sep)) absolute = join(rootReal, relative(root, absolute));

  let existing = absolute;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const real = join(realpathSync(existing), relative(existing, absolute));

  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new ToolError("path_escape", "Path is outside the workspace");
  }
  return real;
}
