import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SANDBOX_DIR = join(import.meta.dir, "..", "sandbox");

type Service = Record<string, unknown> & { volumes: { source: string; target: string; read_only?: boolean }[]; environment: Record<string, string> };

function services(): Record<string, Service> {
  const doc = Bun.YAML.parse(readFileSync(join(SANDBOX_DIR, "compose.yaml"), "utf8")) as { services: Record<string, Record<string, unknown>> };
  // Resolve the YAML merge key ourselves so the test does not depend on the parser's merge support.
  return Object.fromEntries(Object.entries(doc.services).map(([name, svc]) => [name, { ...((svc["<<"] as object) ?? {}), ...svc } as Service]));
}

describe("compose.yaml policy", () => {
  const all = services();

  test("defines the coding and the no-network service", () => {
    expect(Object.keys(all).sort()).toEqual(["sandbox", "sandbox-isolated"]);
    expect(all.sandbox?.networks).toEqual(["lab-sandbox"]);
    expect(all.sandbox).not.toHaveProperty("network_mode");
    expect(all["sandbox-isolated"]?.network_mode).toBe("none");
    expect(all["sandbox-isolated"]).not.toHaveProperty("networks");
  });

  for (const [name, svc] of Object.entries(all)) {
    test(`${name}: least privilege and resource caps`, () => {
      expect(svc.read_only).toBe(true);
      expect(svc.cap_drop).toEqual(["ALL"]);
      expect(svc.security_opt).toEqual(["no-new-privileges:true"]);
      expect(String(svc.user)).not.toMatch(/^root|^"?0:/);
      expect(svc.pids_limit).toBe(512);
      expect(svc.cpus).toBe(1.5);
      expect(svc.mem_limit).toBe("8g");
      expect(svc.memswap_limit).toBe("8g");
      for (const forbidden of ["privileged", "cap_add", "pid", "ipc", "devices", "device_cgroup_rules", "userns_mode", "volumes_from"]) expect(svc).not.toHaveProperty(forbidden);
      expect(svc.network_mode).not.toBe("host");
    });

    test(`${name}: binds only this workspace's data and read-only release files, never a runtime socket`, () => {
      expect(JSON.stringify(svc)).not.toMatch(/docker\.sock|podman\.sock|containerd\.sock/);
      for (const volume of svc.volumes) {
        const perWorkspace = /^\$\{LAB_DATA_ROOT:-\/srv\/lab\}\/(workspaces|knowledge|cache|sessions)\/\$\{LAB_WORKSPACE\}$/.test(volume.source);
        const readOnlyRelease = volume.read_only === true && /^\$\{LAB_(RELEASE_WORKER_DIR|OPENCODE_CONFIG):-/.test(volume.source);
        expect(perWorkspace || readOnlyRelease).toBe(true);
      }
      expect(Object.keys(svc.environment).filter((key) => /SECRET|PASSWORD|AWS_|HF_/.test(key))).toEqual([]);
      // The gateway token is passed through at start; its value is never written into this file.
      expect(JSON.stringify(svc.environment)).not.toMatch(/LAB_INFERENCE_TOKEN":"[^"]/);
    });
  }

  test("the session config is mounted read-only at OpenCode's system level, from outside the writable binds", () => {
    const config = all.sandbox?.volumes.find((v) => v.target === "/etc/opencode/opencode.json");
    expect(config?.read_only).toBe(true);
    expect(config?.source).toBe("${LAB_OPENCODE_CONFIG:-/run/lab/opencode/${LAB_WORKSPACE}.json}");
  });

  test("the isolated service gets the workspace and nothing else: no token, no session data, no tools config", () => {
    const isolated = all["sandbox-isolated"];
    expect(isolated?.volumes.map((v) => v.source)).toEqual(["${LAB_DATA_ROOT:-/srv/lab}/workspaces/${LAB_WORKSPACE}"]);
    expect(Object.keys(isolated?.environment ?? {}).sort()).toEqual(["HOME", "LAB_SANDBOX_ROOTLESS", "LAB_WORKSPACE", "LAB_WORKSPACE_DIR"]);
    expect(isolated?.profiles).toEqual(["isolated"]);
  });
});

describe("Dockerfiles", () => {
  test("no pin is hardcoded or defaulted: base image, versions and checksums are required build arguments", () => {
    const dockerfile = readFileSync(join(SANDBOX_DIR, "Dockerfile"), "utf8");
    expect(dockerfile).toMatch(/^ARG BASE_IMAGE\nFROM \$\{BASE_IMAGE\}$/m);
    expect(dockerfile).not.toMatch(/^FROM (?!\$\{)/m);
    expect(dockerfile).not.toMatch(/sha256:[0-9a-f]{64}|:latest/);
    for (const arg of ["NODE_VERSION", "NODE_SHA256", "BUN_VERSION", "BUN_SHA256", "UV_VERSION", "UV_SHA256", "RUSTUP_VERSION", "RUSTUP_SHA256", "RUST_TOOLCHAIN", "OPENCODE_URL", "OPENCODE_SHA256"]) {
      expect(dockerfile).toMatch(new RegExp(`^ARG ${arg}$`, "m"));
      expect(dockerfile).toContain(`\${${arg}:?`);
    }
    expect(dockerfile).not.toMatch(/curl[^\n|]*\|\s*(sudo\s+)?(ba)?sh/);
    expect(dockerfile).toMatch(/^USER agent$/m);

    const security = readFileSync(join(SANDBOX_DIR, "Dockerfile.security"), "utf8");
    expect(security).toMatch(/^ARG SANDBOX_IMAGE\nFROM \$\{SANDBOX_IMAGE\}$/m);
    expect(security.trimEnd().endsWith("USER agent")).toBe(true);
    for (const tool of ["GDB", "YARA", "BINWALK", "TSHARK", "RADARE2", "SEMGREP", "FRIDA_TOOLS", "Z3_SOLVER", "SYMPY"]) expect(security).toMatch(new RegExp(`^ARG ${tool}_VERSION=""$`, "m"));
  });
});

describe("entrypoint.sh", () => {
  const entrypoint = join(SANDBOX_DIR, "entrypoint.sh");
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lab-sbx-")));
  const workspaceDir = join(base, "ws");
  const home = join(base, "home");
  mkdirSync(workspaceDir);
  mkdirSync(home);
  const run = (env: Record<string, string>, args: string[]) => Bun.spawnSync(["bash", entrypoint, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
  const good = { LAB_WORKSPACE: "demo", LAB_WORKSPACE_DIR: workspaceDir, HOME: home };
  const isRoot = process.getuid?.() === 0;

  test.skipIf(isRoot)("runs the command in the workspace with per-session cache locations", () => {
    const result = run(good, ["bash", "-c", 'pwd; echo "$CARGO_HOME|$CARGO_BUILD_JOBS|$UV_CACHE_DIR"']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim().split("\n")).toEqual([workspaceDir, `${home}/.cargo|2|${home}/.cache/uv`]);
  });

  test("passes the command's exit status through", () => {
    expect(run(isRoot ? { ...good, LAB_SANDBOX_ROOTLESS: "1" } : good, ["bash", "-c", "exit 7"]).exitCode).toBe(7);
  });

  test("refuses to start without a valid workspace, a writable workspace directory or a writable home", () => {
    for (const env of [
      { LAB_WORKSPACE_DIR: workspaceDir, HOME: home },
      { LAB_WORKSPACE: "demo", HOME: home },
      { ...good, LAB_WORKSPACE: "../etc" },
      { ...good, LAB_WORKSPACE: "Has Space" },
      { ...good, LAB_WORKSPACE_DIR: join(base, "missing") },
      { ...good, HOME: join(base, "no-home") },
    ]) {
      const result = run(env as Record<string, string>, ["echo", "should-not-run"]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout.toString()).not.toContain("should-not-run");
      expect(result.stderr.toString()).toContain("lab-sandbox");
    }
  });
});
