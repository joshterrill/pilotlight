/** scripts/preflight.sh and scripts/tf.sh under bash 3.2 with FAKE aws/terraform. */
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const FAKEBIN = join(import.meta.dir, "fakebin");
const sandboxes: string[] = [];
afterEach(() => sandboxes.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function lab(config: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "lab-scripts-"));
  sandboxes.push(dir);
  const env = join(dir, "infra", "environments", "lab");
  mkdirSync(join(dir, "scripts"), { recursive: true });
  mkdirSync(env, { recursive: true });
  mkdirSync(join(dir, ".lab"));
  for (const script of ["lib.sh", "preflight.sh", "tf.sh"]) cpSync(join(REPO, "scripts", script), join(dir, "scripts", script));
  const answers = {
    project: "ai-research-lab", environment: "lab", aws_region: "us-west-2", aws_profile: "lab-admin", aws_account_id: "123456789012",
    worker_instance_type: "r8i-flex.large", gpu_instance_type: "g7e.8xlarge", availability_zone: "us-west-2b",
    worker_ami_id: "ami-0aaaaaaaaaaaaaaaa", gpu_ami_id: "ami-0bbbbbbbbbbbbbbbb", worker_root_gib: "30", worker_data_gib: "250",
    gpu_root_gib: "100", gpu_model_gib: "1024", gpu_model_iops: "6000", gpu_model_throughput_mibps: "500", access_mode: "private", ...config,
  };
  writeFileSync(join(dir, ".lab", "config.env"), Object.entries(answers).map(([key, value]) => `${key}=${value}\n`).join(""));
  writeFileSync(join(env, "backend.hcl"), "");
  writeFileSync(join(env, "terraform.tfvars"), "");

  function run(script: string, args: string[], extra: Record<string, string> = {}, stdin = "") {
    const result = Bun.spawnSync(["/bin/bash", join(dir, "scripts", script), ...args], {
      cwd: tmpdir(),
      env: { PATH: `${FAKEBIN}:/usr/bin:/bin`, HOME: dir, FAKE_AWS_LOG: join(dir, "aws.log"), FAKE_TF_LOG: join(dir, "tf.log"), ...extra },
      stdin: Buffer.from(stdin),
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  return { dir, env, run };
}

describe("scripts/preflight.sh", () => {
  test("passes before a release exists, because publishing one is the step that follows it", () => {
    const { run } = lab();
    const result = run("preflight.sh", []);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("FAIL");
    expect(result.out).toContain("Preflight passed. Next: make release");
  });

  test("with a release pinned the next step is the plan", () => {
    const { run, env } = lab();
    writeFileSync(join(env, "release.auto.tfvars.json"), JSON.stringify({ release_version: "v1", release_sha256: "a".repeat(64) }));
    const result = run("preflight.sh", []);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Preflight passed. Next: make plan");
  });

  test("the capacity caveat is a note beside the instance types, not the last line before a failure", () => {
    const { run } = lab({ availability_zone: "us-west-2a" });
    const result = run("preflight.sh", []);
    const lines = (result.out + result.err).trim().split("\n");
    expect(lines.at(-1)).toContain("check(s) failed");
    expect(lines.at(-2)).not.toContain("InsufficientInstanceCapacity");
    expect(result.out).toContain("InsufficientInstanceCapacity");
  });

  test.each([
    ["a GPU type the zone does not offer", { availability_zone: "us-west-2a" }, {}, "g7e.8xlarge is not offered in us-west-2a"],
    ["a GPU type larger than the quota", {}, { FAKE_G_QUOTA: "16" }, "quota is 16 vCPUs but 32 are needed"],
  ])("%s fails and points to the lookup of options that would work", (_name, config, env, message) => {
    const { run } = lab(config);
    const result = run("preflight.sh", [], env);
    expect(result.code).not.toBe(0);
    expect(result.out).toContain(message);
    expect(result.out + result.err).toContain("./init.sh --stage capacity");
  });
});

describe("scripts/tf.sh apply", () => {
  test.each(["InsufficientInstanceCapacity", "VcpuLimitExceeded"])("%s is explained and leads to the options that would work", (code) => {
    const { run, env } = lab();
    writeFileSync(join(env, "lab.tfplan"), "plan");
    const result = run("tf.sh", ["apply"], { FAKE_TF_APPLY_ERROR: code }, "lab\n");
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toContain(code);
    expect(result.out + result.err).toContain("./init.sh --stage capacity");
    expect(result.out + result.err).not.toContain("Applied.");
  });

  test("confirmation: Enter alone asks again instead of cancelling; a wrong name cancels", () => {
    const again = lab();
    writeFileSync(join(again.env, "lab.tfplan"), "plan");
    const retried = again.run("tf.sh", ["apply"], {}, "\n\nlab\n");
    expect(retried.code).toBe(0);
    expect(retried.out).toContain('Type "lab" and press Enter to continue');
    expect(retried.out).toContain("Nothing was typed");
    expect(retried.out).toContain("Applied.");

    const wrong = lab();
    writeFileSync(join(wrong.env, "lab.tfplan"), "plan");
    const cancelled = wrong.run("tf.sh", ["apply"], {}, "production\nlab\n");
    expect(cancelled.code).not.toBe(0);
    expect(cancelled.err).toContain("not confirmed");
    expect(wrong.run("tf.sh", ["apply"], {}, "\n").code).not.toBe(0);
  });

  test("a missing tool is named with where to get it, not a pointer to a README section", () => {
    const { run, dir } = lab();
    cpSync(join(REPO, "scripts", "build-release.sh"), join(dir, "scripts", "build-release.sh"));
    const result = run("build-release.sh", []);
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("bun is required");
    expect(result.err).toContain("https://bun.sh");
    expect(result.err).toContain("new terminal");
    expect(result.err).not.toContain("README");
  });

  test("a clean apply is unchanged", () => {
    const { run, env } = lab();
    writeFileSync(join(env, "lab.tfplan"), "plan");
    const result = run("tf.sh", ["apply"], {}, "lab\n");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Apply complete!");
    expect(result.out).toContain("Applied.");
    expect(existsSync(join(env, "lab.tfplan"))).toBe(false);
  });
});
