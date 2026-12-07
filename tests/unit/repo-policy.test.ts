import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const SKIP = new Set(["node_modules", ".terraform", "dist", ".venv", ".git", "test-results", ".lab", "__pycache__", ".build"]);

function files(dir: string, match: (path: string) => boolean, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files(path, match, out);
    else if (match(path)) out.push(path);
  }
  return out;
}
const read = (path: string) => readFileSync(path, "utf8");
const terraform = files(join(REPO, "infra"), (path) => path.endsWith(".tf"));
const shell = [join(REPO, "init.sh"), join(REPO, "start-worker.sh"), join(REPO, "cloud-init", "lab-bootstrap.sh"), join(REPO, "worker", "bin", "lab"),
  ...files(join(REPO, "scripts"), (path) => path.endsWith(".sh"))];

describe("infrastructure policy", () => {
  test("L21/§23: Terraform never forces an instance power state", () => {
    for (const path of terraform) expect([relative(REPO, path), /resource\s+"aws_ec2_instance_state"/.test(read(path))]).toEqual([relative(REPO, path), false]);
  });

  test("host roles cannot launch, terminate or pass roles, and have no wildcard EC2 access", () => {
    for (const module of ["iam", "gpu"]) {
      const text = read(join(REPO, "infra", "modules", module, "main.tf"));
      for (const forbidden of ["RunInstances", "TerminateInstances", "iam:PassRole", '"ec2:*"', "iam:Create", "ssm:SendCommand"]) expect(text).not.toContain(forbidden);
    }
    const lifecycle = read(join(REPO, "infra", "modules", "gpu", "main.tf"));
    expect(lifecycle).toContain('Action   = ["ec2:StartInstances", "ec2:StopInstances"]');
    expect(lifecycle).toContain("Resource = [aws_instance.this.arn]");
  });

  test("the only ingress from a CIDR is the worker's web ports under public access; both instances stop (not terminate) on poweroff", () => {
    const network = read(join(REPO, "infra", "modules", "network", "main.tf"));
    const ingress = Object.fromEntries(network.split('resource "aws_vpc_security_group_ingress_rule" "').slice(1)
      .map((block) => [block.slice(0, block.indexOf('"')), block.split("\nresource ")[0]!]));
    expect(Object.keys(ingress).sort()).toEqual(["gpu_from_worker", "worker_public"]);
    expect(ingress.gpu_from_worker).not.toContain("cidr_ipv4");
    expect(ingress.worker_public).toContain('for_each          = var.access_mode == "public" ? { https = 443, http = 80 } : {}');
    expect(ingress.worker_public).toContain("security_group_id = aws_security_group.worker.id");
    for (const role of ["worker", "gpu"]) {
      const text = read(join(REPO, "infra", "modules", role, "main.tf"));
      expect(text).toContain('instance_initiated_shutdown_behavior = "stop"');
      expect(text).toContain("disable_api_termination              = true");
      expect(text).toContain('http_tokens                 = "required"');
    }
  });

  test("data volumes and buckets are protected from destroy; Terraform manages no SecureString", () => {
    expect(read(join(REPO, "infra", "modules", "storage", "main.tf")).match(/prevent_destroy = true/g)).toHaveLength(2);
    expect(read(join(REPO, "infra", "modules", "artifacts", "main.tf"))).toContain("prevent_destroy = true");
    for (const path of terraform) expect(read(path)).not.toContain("SecureString");
  });
});

describe("dashboard access modes", () => {
  const access = read(join(REPO, "scripts", "host", "configure-access.sh"));
  const branch = (mode: string) => new RegExp(`\\n  ${mode}\\)\\n([\\s\\S]*?)\\n    ;;`).exec(access)![1]!;

  test("Tailscale is installed only for vpn access and Caddy only for public access; private installs neither", () => {
    expect(branch("vpn")).toContain("tailscale up");
    expect(branch("vpn")).not.toContain("caddy");
    expect(branch("public")).toContain("apt_install caddy");
    expect(branch("public")).not.toMatch(/tailscale (up|serve --bg)|pkgs\.tailscale\.com/);
    expect(branch("private")).not.toMatch(/apt_install|tailscale (up|serve --bg)|pkgs\.tailscale\.com|restart caddy/);
    expect(access).toContain('*) fail "unknown access mode');
    for (const other of ["worker.sh", "gpu.sh", "common.sh"]) expect(read(join(REPO, "scripts", "host", other))).not.toMatch(/tailscale up|apt_install caddy/);
  });

  test("leaving a mode turns its listener off", () => {
    expect(branch("vpn")).toContain("stop_public_proxy");
    expect(branch("public")).toContain("leave_tailnet");
    expect(branch("private")).toContain("stop_public_proxy");
    expect(branch("private")).toContain("leave_tailnet");
    expect(branch("vpn")).toContain("tailscale funnel reset");
  });

  test("the public proxy forwards only to the loopback dashboard and drops a client-supplied identity header", () => {
    const caddyfile = read(join(REPO, "worker", "services", "Caddyfile"));
    expect(caddyfile).toContain("{$LAB_DASHBOARD_DOMAIN} {");
    expect(caddyfile).toContain("reverse_proxy 127.0.0.1:8080 {");
    expect(caddyfile).toContain("header_up -Tailscale-User-Login");
    expect(caddyfile).toContain("Strict-Transport-Security");
    expect(caddyfile).toContain("admin off");
    expect(caddyfile.match(/reverse_proxy/g)).toHaveLength(1);
    expect(caddyfile).not.toMatch(/tls internal|auto_https|trusted_proxies|:80\b|http:\/\//);
  });

  test("the host firewall admits the proxy to the admin API only under public access", () => {
    const firewall = read(join(REPO, "scripts", "host", "configure-firewall.sh"));
    expect(firewall).toContain('if [ "${LAB_ACCESS_MODE:-}" = public ]');
    expect(firewall.match(/uid caddy|id -u caddy/g)!.length).toBeGreaterThan(0);
    expect(firewall).toContain('oifname "lo" tcp dport 8080 meta skuid != { $admin_uids } counter reject with tcp reset');
  });

  test("hosts learn the access mode from Parameter Store, and both boot paths apply it", () => {
    const common = read(join(REPO, "scripts", "host", "common.sh"));
    expect(common).toContain('echo "LAB_ACCESS_MODE=$(json "$config" access_mode)"');
    expect(common).toContain('echo "LAB_DASHBOARD_DOMAIN=$(json "$config" dashboard_domain)"');
    const worker = read(join(REPO, "scripts", "host", "worker.sh"));
    expect(worker.match(/scripts\/host\/configure-access\.sh/g)).toHaveLength(2);
  });

  test("only vpn access registers or requires a Tailscale key", () => {
    expect(read(join(REPO, "init.sh"))).toContain('if [ "$(cfg_get access_mode)" = vpn ] && maybe "$prefix/worker/tailscale-auth-key"; then');
    const preflight = read(join(REPO, "scripts", "preflight.sh"));
    expect(preflight).toMatch(/access_mode[^\n]*= vpn[^\n]*tailscale-auth-key|tailscale-auth-key[^\n]*access_mode/);
  });
});

describe("script policy", () => {
  test("every script fails fast; nothing pipes a download into a shell", () => {
    for (const path of shell) {
      const text = read(path);
      const sourcedOnly = path.endsWith("lib.sh") || path.endsWith("common.sh");
      if (!sourcedOnly) expect([relative(REPO, path), text.includes("set -Eeuo pipefail")]).toEqual([relative(REPO, path), true]);
      expect([relative(REPO, path), /curl[^\n|]*\|\s*(sudo\s+)?(ba)?sh\b/.test(text)]).toEqual([relative(REPO, path), false]);
    }
  });

  test("the lab environment is never applied or destroyed without the operator typing a confirmation", () => {
    for (const path of shell) {
      const text = read(path);
      if (/terraform[^\n]*-chdir="\$ENV_DIR"[^\n]*\b(apply|destroy)\b/.test(text)) {
        expect([relative(REPO, path), text.includes("confirm_cloud")]).toEqual([relative(REPO, path), true]);
        expect(text).not.toMatch(/-chdir="\$ENV_DIR"[^\n]*-auto-approve/);
      }
    }
    const invocations = read(join(REPO, "start-worker.sh")).split("\n").filter((line) => !line.trim().startsWith("#") && /\bterraform -chdir=/.test(line));
    expect(invocations).toHaveLength(1);
    expect(invocations[0]).toContain("output -json");
  });

  test("TLS verification is never disabled", () => {
    const sources = [...files(join(REPO, "apps"), (path) => /\.(ts|vue)$/.test(path) && !path.includes(".test.")),
      ...files(join(REPO, "gpu"), (path) => path.endsWith(".py") && !path.includes("/tests/")), ...shell];
    for (const path of sources) {
      const text = read(path);
      expect([relative(REPO, path), /rejectUnauthorized:\s*false|verify\s*=\s*False|NODE_TLS_REJECT_UNAUTHORIZED/.test(text)]).toEqual([relative(REPO, path), false]);
    }
  });

  test(".env.example names secrets but holds no values; nothing secret-shaped is committed", () => {
    for (const line of read(join(REPO, ".env.example")).split("\n")) {
      if (line.startsWith("#") || !line.includes("=")) continue;
      expect(line.split("=")[1]).toBe("");
    }
    const tracked = files(REPO, (path) => /\.(ts|py|sh|tf|yaml|yml|json|md|hcl|tftpl)$/.test(path) && !path.includes("/tests/") && !path.includes(".test.") && !path.endsWith("bun.lock"));
    for (const path of tracked) {
      const text = read(path);
      expect([relative(REPO, path), /\b(AKIA|ASIA)[A-Z0-9]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bhf_[A-Za-z0-9]{30,}\b|\btskey-auth-[A-Za-z0-9]{12,}/.test(text)]).toEqual([relative(REPO, path), false]);
    }
  });

  test("the Makefile has every required target", () => {
    const makefile = read(join(REPO, "Makefile"));
    for (const target of ["help", "doctor", "lint", "test", "test-e2e", "build", "release", "bootstrap-state", "preflight", "plan", "apply", "verify",
      "gpu-start", "gpu-stop", "status", "logs", "backup", "restore", "benchmark", "destroy-plan"]) {
      expect([target, new RegExp(`^${target}:`, "m").test(makefile)]).toEqual([target, true]);
    }
  });
});
