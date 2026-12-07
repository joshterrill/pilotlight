import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const ENV_DIR = join(REPO, "infra", "environments", "lab");
const terraform = Bun.which("terraform");
const sandboxes: string[] = [];
afterEach(() => sandboxes.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function initTfvars(env: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "lab-init-tf-"));
  sandboxes.push(dir);
  cpSync(join(REPO, "init.sh"), join(dir, "init.sh"));
  mkdirSync(join(dir, "scripts"));
  cpSync(join(REPO, "scripts", "gen-certs.sh"), join(dir, "scripts", "gen-certs.sh"));
  mkdirSync(join(dir, "infra", "environments", "lab"), { recursive: true });
  cpSync(join(ENV_DIR, "variables.tf"), join(dir, "infra", "environments", "lab", "variables.tf"));
  mkdirSync(join(dir, "infra", "bootstrap"), { recursive: true });
  const result = Bun.spawnSync(["/bin/bash", join(dir, "init.sh"), "--defaults"], {
    env: {
      PATH: `${join(import.meta.dir, "fakebin")}:/usr/bin:/bin`, HOME: dir, FAKE_AWS_LOG: join(dir, "aws.log"), FAKE_TF_LOG: join(dir, "tf.log"),
      LAB_INIT_OWNER: "operator@example.com",
      LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes", LAB_INIT_CONFIRM_BOOTSTRAP: "yes", ...env,
    },
  });
  expect(result.stderr.toString()).toBe("");
  return join(dir, "infra", "environments", "lab", "terraform.tfvars");
}

function plan(tfvars: string) {
  if (!existsSync(join(ENV_DIR, ".terraform"))) Bun.spawnSync([terraform!, `-chdir=${ENV_DIR}`, "init", "-backend=false", "-input=false"]);
  const sha = "a".repeat(64);
  const result = Bun.spawnSync([terraform!, `-chdir=${ENV_DIR}`, "test", "-test-directory=tests-init", `-var-file=${tfvars}`,
    "-var", `release_sha256=${sha}`, "-var", `release_key=releases/${sha}/lab-release.tar.gz`]);
  return { code: result.exitCode, output: (result.stdout.toString() + result.stderr.toString()).replace(/\x1b\[[0-9;]*m/g, "") };
}

test.skipIf(!terraform)("defaults written by init.sh plan cleanly", () => {
  const result = plan(initTfvars({}));
  expect(result.output).toContain("1 passed, 0 failed");
  expect(result.code).toBe(0);
}, 120_000);

test.skipIf(!terraform).each([
  ["vpn", { LAB_INIT_ACCESS_MODE: "vpn", LAB_INIT_OPERATOR_LOGINS: "operator@example.com", LAB_INIT_TAILNET_DOMAIN: "tail1234.ts.net" }],
  ["public", { LAB_INIT_ACCESS_MODE: "public", LAB_INIT_DASHBOARD_DOMAIN: "lab.example.com", LAB_INIT_ROUTE53_ZONE_ID: "Z0123456789ABCDEFGHIJ" }],
])("%s access answers written by init.sh plan cleanly", (_mode, answers) => {
  const result = plan(initTfvars(answers));
  expect(result.output).toContain("1 passed, 0 failed");
}, 120_000);

test.skipIf(!terraform)("customised answers written by init.sh plan cleanly", () => {
  const result = plan(initTfvars({
    LAB_INIT_PROJECT: "my-lab", LAB_INIT_ENVIRONMENT: "dev", LAB_INIT_ENVIRONMENT_CLASS: "test", LAB_INIT_GPU_IDLE_SECONDS: "120",
    LAB_INIT_NETWORK_MODE: "private_nat", LAB_INIT_GPU_MODEL_GIB: "2048", LAB_INIT_ENABLE_WATCHDOG: "yes", LAB_INIT_MONTHLY_BUDGET_USD: "300",
    LAB_INIT_ALERT_EMAILS: "alerts@example.com", LAB_INIT_CUSTOMIZE_NETWORK: "yes", LAB_INIT_SUBNET_CIDR: "10.42.30.0/24",
  }));
  expect(result.output).toContain("1 passed, 0 failed");
}, 120_000);

test.skipIf(!terraform)("Terraform itself refuses an unapproved idle cutoff even if tfvars is edited by hand", async () => {
  const tfvars = initTfvars({});
  const edited = `${tfvars}.edited`;
  await Bun.write(edited, Bun.spawnSync(["sed", "s/^gpu_idle_seconds .*/gpu_idle_seconds = 300/", tfvars]).stdout);
  const result = plan(edited);
  expect(result.code).not.toBe(0);
  expect(result.output).toContain("Production requires gpu_idle_seconds = 900");
}, 120_000);
