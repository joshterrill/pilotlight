/** ./start-worker.sh under bash 3.2 with FAKE aws/terraform. */
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const FAKEBIN = join(import.meta.dir, "fakebin");
const WORKER = "i-0aaaaaaaaaaaaaaaa";
const GPU = "i-0bbbbbbbbbbbbbbbb";
const sandboxes: string[] = [];
afterEach(() => sandboxes.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function start(env: Record<string, string> = {}, states?: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "lab-start-"));
  sandboxes.push(dir);
  cpSync(join(REPO, "start-worker.sh"), join(dir, "start-worker.sh"));
  mkdirSync(join(dir, "infra", "environments", "lab"), { recursive: true });
  mkdirSync(join(dir, ".lab"));
  writeFileSync(join(dir, ".lab", "config.env"), "aws_profile=lab-admin\n");
  const logs = { aws: join(dir, "aws.log"), tf: join(dir, "tf.log") };
  if (states) writeFileSync(join(dir, "states"), `${states.join("\n")}\n`);
  const result = Bun.spawnSync(["/bin/bash", join(dir, "start-worker.sh")], {
    cwd: tmpdir(), // must work when invoked from another directory
    env: { PATH: `${FAKEBIN}:/usr/bin:/bin`, HOME: dir, FAKE_AWS_LOG: logs.aws, FAKE_TF_LOG: logs.tf, START_WORKER_POLL_SECONDS: "0",
      ...(states ? { FAKE_EC2_STATES: join(dir, "states") } : {}), ...env },
  });
  const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const aws = read(logs.aws).trim().split("\n").filter(Boolean);
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString(), aws, tf: read(logs.tf), starts: aws.filter((call) => call.includes("start-instances")) };
}

describe("./start-worker.sh", () => {
  test("stopped: verifies account and tags, starts exactly the worker, waits, and reports readiness honestly", () => {
    const run = start({ FAKE_EC2_STATE: "stopped" });
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.starts).toEqual([`ec2 start-instances --region us-west-2 --instance-ids ${WORKER}`]);
    expect(run.out).toContain("Compute charges for the worker resume");
    expect(run.out).toContain("EC2: running, status checks passed.");
    expect(run.out).toContain("https://lab-worker.tail1234.ts.net");
    expect(run.out).toContain(`aws ssm start-session --region us-west-2 --target ${WORKER}`);
    for (const call of run.aws.filter((entry) => entry.startsWith("ec2 "))) expect(call).toContain("--region us-west-2");
    expect(run.aws.join("\n")).not.toContain(GPU);
    expect(run.tf.trim().split("\n")).toEqual([expect.stringMatching(/-chdir=.*infra\/environments\/lab output -json$/)]);
    expect(run.tf).not.toMatch(/apply|plan|init|destroy/);
  });

  test("private access: nothing is published, so it prints the port-forward that opens the dashboard", () => {
    const value = (item: string) => ({ value: item });
    const forward = `aws ssm start-session --region us-west-2 --target ${WORKER} --document-name AWS-StartPortForwardingSession --parameters portNumber=8080,localPortNumber=8080`;
    const run = start({
      FAKE_EC2_STATE: "running",
      FAKE_TF_OUTPUTS: JSON.stringify({
        worker_instance_id: value(WORKER), aws_region: value("us-west-2"), aws_account_id: value("123456789012"), project: value("ai-research-lab"),
        environment: value("lab"), dashboard_url: value(""), dashboard_port_forward: value(forward),
      }),
    });
    expect(run.err).toBe("");
    expect(run.code).toBe(0);
    expect(run.out).toContain(forward);
    expect(run.out).toContain("http://localhost:8080");
    expect(run.out).not.toMatch(/tailnet|Dashboard: *$/m);
  });

  test("uses the profile chosen at init unless AWS_PROFILE is set", () => {
    // The fake records arguments only, so check the environment the script exported by its effect on messages.
    const run = start({ FAKE_EC2_STATE: "running", FAKE_AWS_EXPIRED: "1" });
    expect(run.err).toContain("aws sso login --profile lab-admin");
    const explicit = start({ FAKE_EC2_STATE: "running", FAKE_AWS_EXPIRED: "1", AWS_PROFILE: "other" });
    expect(explicit.err).toContain("aws sso login --profile other");
  });

  test("already running: no start request", () => {
    const run = start({ FAKE_EC2_STATE: "running" });
    expect(run.code).toBe(0);
    expect(run.starts).toEqual([]);
    expect(run.out).toContain("already running; no start request was sent");
  });

  test("pending: waits without sending another start", () => {
    const run = start({ FAKE_EC2_STATE: "pending" });
    expect(run.code).toBe(0);
    expect(run.starts).toEqual([]);
    expect(run.aws.some((call) => call.includes("wait instance-running"))).toBe(true);
  });

  test("stopping: waits for stopped, then starts once", () => {
    const run = start({}, ["stopping"]);
    expect(run.code).toBe(0);
    const order = run.aws.filter((call) => /wait instance-stopped|start-instances|wait instance-running/.test(call)).map((call) => call.split(" ").slice(1, 3).join(" "));
    expect(order).toEqual(["wait instance-stopped", "start-instances --region", "wait instance-running"]);
    expect(run.starts).toHaveLength(1);
  });

  test.each(["terminated", "shutting-down"])("%s: refused, nothing started or created", (state) => {
    const run = start({ FAKE_EC2_STATE: state });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain(`'${state}'`);
    expect(run.starts).toEqual([]);
  });

  test("missing instance is reported", () => {
    const run = start({ FAKE_EC2_STATE: "missing" });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain(`cannot find worker instance ${WORKER}`);
    expect(run.starts).toEqual([]);
  });

  test("credentials for a different account are refused before any EC2 call", () => {
    const run = start({ FAKE_AWS_ACCOUNT: "999999999999" });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("account 999999999999, but the lab is in account 123456789012");
    expect(run.aws.filter((call) => call.startsWith("ec2 "))).toEqual([]);
  });

  test.each([
    ["FAKE_TAG_ROLE", "gpu"],
    ["FAKE_TAG_PROJECT", "someone-elses-project"],
    ["FAKE_TAG_ENV", "prod"],
  ])("an instance with %s=%s is not this lab's worker and is not started", (name, value) => {
    const run = start({ FAKE_EC2_STATE: "stopped", [name]: value });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("not tagged as this lab's worker");
    expect(run.starts).toEqual([]);
  });

  test("missing or uninitialised Terraform state: fails without guessing an instance", () => {
    const run = start({ FAKE_TF_NO_STATE: "1" });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("cannot read the lab's Terraform outputs");
    expect(run.err).toContain("Nothing was started");
    expect(run.aws.filter((call) => call.startsWith("ec2 ") || call.startsWith("sts "))).toEqual([]);

    const empty = start({ FAKE_TF_OUTPUTS: "{}" });
    expect(empty.code).not.toBe(0);
    expect(empty.err).toContain("no worker_instance_id");
  });

  test("capacity and permission errors from AWS are surfaced", () => {
    const capacity = start({ FAKE_EC2_STATE: "stopped", FAKE_START_ERROR: "InsufficientInstanceCapacity" });
    expect(capacity.code).not.toBe(0);
    expect(capacity.err).toContain("no capacity");
    const denied = start({ FAKE_EC2_STATE: "stopped", FAKE_START_ERROR: "UnauthorizedOperation" });
    expect(denied.err).toContain("ec2:StartInstances");
  });

  test("waiter timeout is an error, not success", () => {
    const run = start({ FAKE_EC2_STATE: "stopped", FAKE_WAIT_FAIL: "1" });
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("timed out waiting");
    expect(run.out).not.toContain("status checks passed");
  });

  test("readiness is never claimed without evidence", () => {
    const run = start({ FAKE_EC2_STATE: "running", FAKE_SSM_PING: "ConnectionLost" });
    expect(run.code).toBe(0);
    expect(run.out).toContain("application readiness has NOT been verified");
    const online = start({ FAKE_EC2_STATE: "running" });
    expect(online.out).toMatch(/reachable through Session Manager|Dashboard: answering/);
  });
});
