/** ./init.sh, run under the bash 3.2 that macOS ships, against FAKE `aws` and `terraform` executables. */
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..");
const FAKEBIN = join(import.meta.dir, "fakebin");
const BASH = "/bin/bash";
const sandboxes: string[] = [];
afterEach(() => sandboxes.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const REQUIRED = { LAB_INIT_OWNER: "operator@example.com" };
const VPN = { LAB_INIT_ACCESS_MODE: "vpn", LAB_INIT_OPERATOR_LOGINS: "operator@example.com", LAB_INIT_TAILNET_DOMAIN: "tail1234.ts.net" };
const PUBLIC = { LAB_INIT_ACCESS_MODE: "public", LAB_INIT_DASHBOARD_DOMAIN: "lab.example.com" };

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "lab-init-"));
  sandboxes.push(dir);
  cpSync(join(REPO, "init.sh"), join(dir, "init.sh"));
  mkdirSync(join(dir, "scripts"));
  cpSync(join(REPO, "scripts", "gen-certs.sh"), join(dir, "scripts", "gen-certs.sh"));
  mkdirSync(join(dir, "infra", "environments", "lab"), { recursive: true });
  cpSync(join(REPO, "infra", "environments", "lab", "variables.tf"), join(dir, "infra", "environments", "lab", "variables.tf"));
  mkdirSync(join(dir, "infra", "bootstrap"), { recursive: true });
  const logs = { aws: join(dir, "aws.log"), tf: join(dir, "tf.log") };

  function run(args: string[], env: Record<string, string> = {}, stdin = "") {
    const result = Bun.spawnSync([BASH, join(dir, "init.sh"), ...args], {
      cwd: tmpdir(), // the script must not depend on the caller's directory
      env: { PATH: `${FAKEBIN}:/usr/bin:/bin`, HOME: dir, FAKE_AWS_LOG: logs.aws, FAKE_TF_LOG: logs.tf, ...env },
      stdin: Buffer.from(stdin),
    });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  const log = (which: keyof typeof logs) => (existsSync(logs[which]) ? readFileSync(logs[which], "utf8") : "");
  const tfvars = () => read("infra/environments/lab/terraform.tfvars");
  return { dir, run, read, log, tfvars, logs };
}

function specDefault(name: string): string {
  const text = readFileSync(join(REPO, "infra", "environments", "lab", "variables.tf"), "utf8");
  const block = new RegExp(`variable "${name}" \\{[\\s\\S]*?\\n\\}`).exec(text)![0];
  return /default\s*=\s*"?([^"\n]*)"?/.exec(block)![1]!.trim();
}

describe("./init.sh", () => {
  test("--defaults --no-aws writes the defaults and calls neither aws nor terraform", () => {
    const { run, tfvars, log, read } = sandbox();
    const result = run(["--defaults", "--no-aws"], REQUIRED);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const written = tfvars();
    for (const name of ["project", "environment", "aws_region", "worker_instance_type", "gpu_instance_type", "network_mode", "vpc_cidr", "subnet_cidr", "access_mode"]) {
      expect(written).toContain(`"${specDefault(name)}"`);
    }
    for (const [name, value] of [["worker_root_gib", 30], ["worker_data_gib", 250], ["gpu_root_gib", 100], ["gpu_model_gib", 1024], ["gpu_model_iops", 6000], ["gpu_model_throughput_mibps", 500], ["gpu_idle_seconds", 900]] as const) {
      expect(specDefault(name)).toBe(String(value));
      expect(written).toMatch(new RegExp(`^${name}\\s+= ${value}$`, "m"));
    }
    expect(written).toContain('worker_instance_type         = "r8i-flex.large"');
    expect(written).toContain('gpu_instance_type            = "g7e.8xlarge"');
    expect(written).toContain('access_mode                  = "private"');
    expect(written).not.toMatch(/operator_logins|tailnet|dashboard_domain|route53/);
    expect(written).toMatch(/^approve_nonstandard_idle\s+= false$/m);
    expect([log("aws"), log("tf")]).toEqual(["", ""]);
    expect(read(".lab/config.env")).toContain("gpu_instance_type=g7e.8xlarge");
    expect(result.out).toContain("Nothing has been deployed yet");
  });

  test("the generated tfvars is valid HCL", () => {
    const { run, dir } = sandbox();
    run(["--defaults", "--no-aws"], { ...VPN, LAB_INIT_OWNER: 'Team "Lab" \\ Ops', LAB_INIT_OPERATOR_LOGINS: "a@example.com, b@example.com" });
    // `terraform fmt` fails on anything that does not parse; quotes and backslashes in answers must be escaped.
    const check = Bun.spawnSync(["terraform", "fmt", "-write=false", "-list=false", join(dir, "infra/environments/lab/terraform.tfvars")]);
    expect([check.exitCode, check.stderr.toString()]).toEqual([0, ""]);
    expect(readFileSync(join(dir, "infra/environments/lab/terraform.tfvars"), "utf8")).toContain('owner                        = "Team \\"Lab\\" \\\\ Ops"');
    expect(readFileSync(join(dir, "infra/environments/lab/terraform.tfvars"), "utf8")).toContain('operator_logins              = ["a@example.com", "b@example.com"]');
  });

  test("every default can be overridden", () => {
    const { run, tfvars } = sandbox();
    const result = run(["--defaults", "--no-aws"], {
      ...REQUIRED, LAB_INIT_PROJECT: "my-lab", LAB_INIT_ENVIRONMENT: "dev", LAB_INIT_AWS_REGION: "us-east-1", LAB_INIT_WORKER_INSTANCE_TYPE: "m7i.xlarge",
      LAB_INIT_GPU_INSTANCE_TYPE: "g6e.4xlarge", LAB_INIT_GPU_MODEL_GIB: "2048", LAB_INIT_GPU_MODEL_IOPS: "3000", LAB_INIT_NETWORK_MODE: "private_nat",
      LAB_INIT_CUSTOMIZE_NETWORK: "yes", LAB_INIT_SUBNET_CIDR: "10.42.30.0/24", LAB_INIT_GPU_HOST_NUMBER: "50", LAB_INIT_ENABLE_SEARCH: "no",
      LAB_INIT_MONTHLY_BUDGET_USD: "400", LAB_INIT_ALERT_EMAILS: "alerts@example.com",
    });
    expect(result.code).toBe(0);
    const written = tfvars();
    for (const expected of ['project                      = "my-lab"', 'environment                  = "dev"', 'aws_region                   = "us-east-1"',
      'worker_instance_type         = "m7i.xlarge"', 'gpu_instance_type            = "g6e.4xlarge"', "gpu_model_gib                = 2048",
      "gpu_model_iops               = 3000", 'network_mode                 = "private_nat"', 'subnet_cidr                  = "10.42.30.0/24"',
      "gpu_host_number              = 50", "enable_search                = false", "monthly_budget_usd           = 400", 'alert_emails                 = ["alerts@example.com"]']) {
      expect(written).toContain(expected);
    }
  });

  test.each([
    ["LAB_INIT_AWS_REGION", "mars"],
    ["LAB_INIT_GPU_INSTANCE_TYPE", "big gpu; rm -rf /"],
    ["LAB_INIT_GPU_MODEL_GIB", "lots"],
    ["LAB_INIT_GPU_MODEL_IOPS", "999999"],
    ["LAB_INIT_GPU_IDLE_SECONDS", "0"],
    ["LAB_INIT_OPERATOR_LOGINS", "not-an-email"],
    ["LAB_INIT_TAILNET_DOMAIN", "not a domain"],
    ["LAB_INIT_ACCESS_MODE", "wide-open"],
    ["LAB_INIT_NETWORK_MODE", "wide-open"],
    ["LAB_INIT_PROJECT", "Has Spaces"],
  ])("rejects %s=%s and writes no tfvars", (name, value) => {
    const { run, dir } = sandbox();
    const result = run(["--defaults", "--no-aws"], { ...REQUIRED, ...VPN, [name]: value });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("invalid value");
    expect(existsSync(join(dir, "infra/environments/lab/terraform.tfvars"))).toBe(false);
  });

  test("a required answer with no default must be supplied", () => {
    const { run } = sandbox();
    const result = run(["--defaults", "--no-aws"], {});
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("LAB_INIT_OWNER");
  });

  test("private access is the default: no Tailscale and no domain is asked for", () => {
    const { run, tfvars } = sandbox();
    const result = run(["--defaults", "--no-aws"], REQUIRED);
    expect(result.code).toBe(0);
    expect(tfvars()).toContain('access_mode                  = "private"');
    expect(result.out).not.toMatch(/Tailscale login|MagicDNS/);
  });

  test("private access may name the host of a proxy you run yourself", () => {
    const { run, tfvars } = sandbox();
    expect(run(["--defaults", "--no-aws"], { ...REQUIRED, LAB_INIT_PROXY_DOMAIN: "lab.internal.example" }).code).toBe(0);
    expect(tfvars()).toContain('dashboard_domain             = "lab.internal.example"');
  });

  test("vpn access asks for the tailnet identity and refuses to continue without it", () => {
    const configured = sandbox();
    expect(configured.run(["--defaults", "--no-aws"], { ...REQUIRED, ...VPN }).code).toBe(0);
    const written = configured.tfvars();
    for (const expected of ['access_mode                  = "vpn"', 'operator_logins              = ["operator@example.com"]',
      'tailnet_hostname             = "lab-worker"', 'tailnet_domain               = "tail1234.ts.net"']) {
      expect(written).toContain(expected);
    }
    expect(written).not.toMatch(/dashboard_domain|route53/);

    const missing = sandbox().run(["--defaults", "--no-aws"], { ...REQUIRED, LAB_INIT_ACCESS_MODE: "vpn" });
    expect(missing.code).not.toBe(0);
    expect(missing.err).toContain("LAB_INIT_OPERATOR_LOGINS");
  }, 20_000);

  test("public access needs a domain; the Route 53 zone is optional", () => {
    const plain = sandbox();
    expect(plain.run(["--defaults", "--no-aws"], { ...REQUIRED, ...PUBLIC }).code).toBe(0);
    expect(plain.tfvars()).toContain('access_mode                  = "public"');
    expect(plain.tfvars()).toContain('dashboard_domain             = "lab.example.com"');
    expect(plain.tfvars()).not.toMatch(/route53_zone_id|operator_logins|tailnet/);

    const zoned = sandbox();
    expect(zoned.run(["--defaults", "--no-aws"], { ...REQUIRED, ...PUBLIC, LAB_INIT_ROUTE53_ZONE_ID: "Z0123456789ABCDEFGHIJ" }).code).toBe(0);
    expect(zoned.tfvars()).toContain('route53_zone_id              = "Z0123456789ABCDEFGHIJ"');

  }, 20_000);

  test.each([
    ["LAB_INIT_DASHBOARD_DOMAIN", ""],
    ["LAB_INIT_DASHBOARD_DOMAIN", "https://lab.example.com"],
    ["LAB_INIT_ROUTE53_ZONE_ID", "my-zone"],
  ])("public access rejects %s=%s and writes no tfvars", (name, value) => {
    const { run, dir } = sandbox();
    const result = run(["--defaults", "--no-aws"], { ...REQUIRED, ...PUBLIC, [name]: value });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("invalid value");
    expect(result.err).toContain(name);
    expect(existsSync(join(dir, "infra/environments/lab/terraform.tfvars"))).toBe(false);
  });

  test("public access is refused when the worker would have no public address", () => {
    const { run, dir } = sandbox();
    const result = run(["--defaults", "--no-aws"], { ...REQUIRED, ...PUBLIC, LAB_INIT_NETWORK_MODE: "private_nat" });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("network mode");
    expect(existsSync(join(dir, "infra/environments/lab/terraform.tfvars"))).toBe(false);
  });

  test("changing the access mode drops the previous mode's settings", () => {
    const { run, tfvars } = sandbox();
    expect(run(["--defaults", "--no-aws"], { ...REQUIRED, ...VPN }).code).toBe(0);
    expect(tfvars()).toContain("tailnet_domain");
    expect(run(["--defaults", "--no-aws"], PUBLIC).code).toBe(0);
    expect(tfvars()).toContain('dashboard_domain             = "lab.example.com"');
    expect(tfvars()).not.toMatch(/operator_logins|tailnet/);
    expect(run(["--defaults", "--no-aws"], { LAB_INIT_ACCESS_MODE: "private" }).code).toBe(0);
    expect(tfvars()).toContain('access_mode                  = "private"');
    expect(tfvars()).not.toMatch(/dashboard_domain|route53|operator_logins|tailnet/);
  }, 20_000);

  test("a non-900 idle cutoff in production needs explicit approval; test environments do not", () => {
    const refused = sandbox();
    const no = refused.run(["--defaults", "--no-aws"], { ...REQUIRED, LAB_INIT_GPU_IDLE_SECONDS: "300" });
    expect(no.code).not.toBe(0);
    expect(no.err).toContain("900");

    const approved = sandbox();
    expect(approved.run(["--defaults", "--no-aws"], { ...REQUIRED, LAB_INIT_GPU_IDLE_SECONDS: "300", LAB_INIT_CONFIRM_NONSTANDARD_IDLE: "yes" }).code).toBe(0);
    expect(approved.tfvars()).toMatch(/^approve_nonstandard_idle\s+= true$/m);

    const testEnv = sandbox();
    expect(testEnv.run(["--defaults", "--no-aws"], { ...REQUIRED, LAB_INIT_GPU_IDLE_SECONDS: "120", LAB_INIT_ENVIRONMENT_CLASS: "test" }).code).toBe(0);
    expect(testEnv.tfvars()).toMatch(/^gpu_idle_seconds\s+= 120$/m);
    expect(testEnv.tfvars()).toMatch(/^approve_nonstandard_idle\s+= false$/m);
  });

  test("interactive: defaults are shown, Enter accepts them, typed answers replace them, bad input is asked again", () => {
    const { run, tfvars } = sandbox();
    const answers = [
      "", "", "", "me@example.com", // project, environment, class, owner
      "nowhere", "us-east-2", "lab-admin", // region (invalid, then valid), profile
      "", "g6e.12xlarge", "", "", "", "2048", "", "", // instances and storage
      "", // idle
      "", "no", // network mode, customise
      "", "", // access: private, no proxy of your own
      "", "", "", // extras
    ].join("\n") + "\n";
    const result = run(["--no-aws"], {}, answers);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Project name (prefixes every resource) [ai-research-lab]: ");
    expect(result.out).toContain("GPU instance type (on-demand inference host) [g7e.8xlarge]: ");
    expect(result.out).toContain("Idle cutoff, seconds [900]: ");
    expect(result.out).toContain("Dashboard access: private, public or vpn [private]: ");
    expect(result.out).toContain("That is not a valid value for aws_region");
    const written = tfvars();
    expect(written).toContain('aws_region                   = "us-east-2"');
    expect(written).toContain('gpu_instance_type            = "g6e.12xlarge"');
    expect(written).toContain("gpu_model_gib                = 2048");
    expect(written).toContain('worker_instance_type         = "r8i-flex.large"');
    expect(written).toContain('owner                        = "me@example.com"');
    expect(written).toContain('access_mode                  = "private"');
  });

  test("interactive: choosing public asks for the domain (again if it is not one) and the optional zone", () => {
    const { run, tfvars } = sandbox();
    const answers = [
      "", "", "", "me@example.com",
      "", "lab-admin",
      "", "", "", "", "", "", "", "",
      "",
      "", "no",
      "public", "http://nope", "lab.example.com", "", // access mode, domain (invalid, then valid), hosted zone
      "", "", "",
    ].join("\n") + "\n";
    const result = run(["--no-aws"], {}, answers);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("That is not a valid value for dashboard_domain");
    expect(result.out).not.toMatch(/Tailscale login|MagicDNS/);
    expect(tfvars()).toContain('access_mode                  = "public"');
    expect(tfvars()).toContain('dashboard_domain             = "lab.example.com"');
  });

  test("a second run starts from the saved answers", () => {
    const { run, tfvars } = sandbox();
    run(["--defaults", "--no-aws"], { ...REQUIRED, LAB_INIT_GPU_INSTANCE_TYPE: "g6e.4xlarge", LAB_INIT_WORKER_DATA_GIB: "500" });
    const second = run(["--defaults", "--no-aws"]);
    expect(second.code).toBe(0);
    expect(tfvars()).toContain('gpu_instance_type            = "g6e.4xlarge"');
    expect(tfvars()).toContain("worker_data_gib              = 500");
    expect(tfvars()).toContain('owner                        = "operator@example.com"');
  });

  test("with AWS: verifies the account, discovers a zone offering both types and pins the AMIs — read-only", () => {
    const { run, tfvars, log } = sandbox();
    const result = run(["--defaults"], { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes" });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Account:  123456789012");
    const written = tfvars();
    expect(written).toContain('availability_zone            = "us-west-2b"'); // 2a offers only the worker type
    expect(written).toContain('worker_ami_id                = "ami-0aaaaaaaaaaaaaaaa"');
    expect(written).toContain('gpu_ami_id                   = "ami-0bbbbbbbbbbbbbbbb"');

    const calls = log("aws").trim().split("\n");
    expect(calls.every((call) => call.includes("--profile lab-admin") || call === "--version" || call === "configure list-profiles")).toBe(true);
    for (const call of calls) expect(call).not.toMatch(/put-parameter|create|run-instances|start-instances|delete/);
    expect(log("tf")).not.toMatch(/apply|init/);
    expect(result.out).toContain("Skipped. Run './init.sh --stage state'");
  });

  test("declining the account stops before anything is written", () => {
    const { run, dir } = sandbox();
    const result = run(["--defaults"], { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin" });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("nothing was changed");
    expect(existsSync(join(dir, "infra/environments/lab/terraform.tfvars"))).toBe(false);
  });

  test("expired SSO credentials produce an actionable message", () => {
    const { run } = sandbox();
    const result = run(["--defaults"], { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin", FAKE_AWS_EXPIRED: "1" });
    expect(result.code).not.toBe(0);
    expect(result.err).toContain("aws sso login --profile lab-admin");
  });

  test("an unknown profile or a missing GPU AMI is reported, not guessed", () => {
    const missing = sandbox().run(["--defaults"], { ...REQUIRED, LAB_INIT_AWS_PROFILE: "nope" });
    expect(missing.err).toContain("does not exist");
    const noAmi = sandbox().run(["--defaults"], { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes", FAKE_NO_GPU_AMI: "1" });
    expect(noAmi.code).not.toBe(0);
    expect(noAmi.err).toContain("could not look up the Deep Learning Base GPU AMI");
  });

  test("state bootstrap runs only after an explicit yes, then writes backend.hcl and the bucket names", () => {
    const { run, tfvars, read, log } = sandbox();
    const env = { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes", LAB_INIT_CONFIRM_BOOTSTRAP: "yes" };
    const result = run(["--defaults"], env);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const terraform = log("tf");
    expect(terraform).toMatch(/-chdir=.*infra\/bootstrap apply/);
    expect(terraform).toMatch(/-chdir=.*infra\/environments\/lab init -input=false -backend-config=backend.hcl/);
    expect(terraform).not.toMatch(/environments\/lab (apply|plan)/);
    const backend = read("infra/environments/lab/backend.hcl");
    expect(backend).toContain('bucket       = "ai-research-lab-lab-tfstate-123456789012"');
    expect(backend).toContain("use_lockfile = true");
    expect(tfvars()).toContain('release_bucket               = "ai-research-lab-lab-releases-123456789012"');
    expect(read("infra/bootstrap/terraform.tfvars")).toContain('owner       = "operator@example.com"');
  });

  test("secrets go to SSM through a private temp file: never in arguments, never left on disk, CA key never uploaded", () => {
    const { run, log, dir, logs } = sandbox();
    const tailscale = "tskey-auth-kTESTTESTTEST-SECRETSECRETSECRET";
    const hf = "hf_TESTTOKENTESTTOKENTESTTOKEN";
    const result = run(["--defaults"], {
      ...REQUIRED, ...VPN, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes", LAB_INIT_CONFIRM_SECRETS: "yes",
      LAB_INIT_SECRET_TAILSCALE_AUTH_KEY: tailscale, LAB_INIT_SECRET_HF_TOKEN: hf,
    });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);

    const calls = log("aws");
    expect(calls).not.toContain(tailscale);
    expect(calls).not.toContain(hf);
    expect(calls).not.toContain("PRIVATE KEY");
    expect(result.out).not.toContain(tailscale);

    const puts = readFileSync(`${logs.aws}.puts`, "utf8").trim().split("\n");
    const stored: Record<string, { type: string; mode: string }> = Object.fromEntries(puts.map((line) => {
      const parsed = JSON.parse(line.slice(4, line.indexOf(" mode=")));
      return [parsed.Name, { type: parsed.Type, mode: line.slice(line.indexOf(" mode=") + 6) }];
    }));
    const prefix = "/ai-research-lab/lab";
    expect(Object.keys(stored).sort()).toEqual([
      `${prefix}/gpu/hf-token`, `${prefix}/gpu/server-cert`, `${prefix}/gpu/server-key`, `${prefix}/shared/ca-cert`,
      `${prefix}/worker/control-client-cert`, `${prefix}/worker/control-client-key`, `${prefix}/worker/gateway-client-cert`,
      `${prefix}/worker/gateway-client-key`, `${prefix}/worker/operator-credential`, `${prefix}/worker/tailscale-auth-key`,
    ]);
    for (const [name, entry] of Object.entries(stored)) {
      expect(entry.mode).toBe("600");
      expect(entry.type).toBe(name.endsWith("/ca-cert") ? "String" : "SecureString");
    }
    const values = readFileSync(`${logs.aws}.values`, "utf8");
    expect(values).toContain(tailscale);
    const caKey = readFileSync(join(dir, ".lab/pki/ca.key"), "utf8");
    expect(values).not.toContain(caKey.trim());
    expect(values).toContain(readFileSync(join(dir, ".lab/pki/gpu-server.key"), "utf8").trim());
    // Keys use a named curve (portable across LibreSSL and OpenSSL), not explicit parameters.
    const key = Bun.spawnSync(["/usr/bin/openssl", "ec", "-in", join(dir, ".lab/pki/gpu-server.key"), "-noout", "-text"]);
    expect(key.stdout.toString() + key.stderr.toString()).toContain("ASN1 OID: prime256v1");
    expect(readdirSync(join(dir, ".lab")).filter((name) => name.startsWith("tmp."))).toEqual([]);
    expect(statSync(join(dir, ".lab")).mode & 0o077).toBe(0);
    expect(readFileSync(join(dir, ".lab/config.env"), "utf8")).not.toMatch(/tskey|hf_TEST/);
    const san = Bun.spawnSync(["openssl", "x509", "-in", join(dir, ".lab/pki/gpu-server.crt"), "-noout", "-text"]).stdout.toString();
    expect(san).toContain("IP Address:10.42.10.20");
  });

  test.each([["private", {}], ["public", PUBLIC]])("%s access registers no Tailscale key and says where the dashboard password is", (_mode, access) => {
    const { run, logs } = sandbox();
    const result = run(["--defaults"], {
      ...REQUIRED, ...access, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes", LAB_INIT_CONFIRM_SECRETS: "yes",
      LAB_INIT_SECRET_TAILSCALE_AUTH_KEY: "tskey-auth-kTESTTESTTEST-SECRETSECRETSECRET",
    });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    const names = readFileSync(`${logs.aws}.puts`, "utf8").trim().split("\n").map((line) => JSON.parse(line.slice(4, line.indexOf(" mode="))).Name as string);
    expect(names).toContain("/ai-research-lab/lab/worker/operator-credential");
    expect(names.filter((name) => name.includes("tailscale"))).toEqual([]);
    expect(readFileSync(`${logs.aws}.values`, "utf8")).not.toContain("tskey-auth");
    expect(result.out).toContain("dashboard password");
    expect(result.out).toContain("aws ssm get-parameter --with-decryption --name /ai-research-lab/lab/worker/operator-credential");
    expect(result.out).not.toMatch(/Tailscale auth key/);
  });

  test("secrets are skipped without an explicit yes", () => {
    const { run, logs } = sandbox();
    const result = run(["--defaults"], { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes", LAB_INIT_SECRET_TAILSCALE_AUTH_KEY: "tskey-auth-x" });
    expect(result.code).toBe(0);
    expect(existsSync(`${logs.aws}.puts`)).toBe(false);
  });

  const AWS = { ...REQUIRED, LAB_INIT_AWS_PROFILE: "lab-admin", LAB_INIT_CONFIRM_ACCOUNT: "yes" };
  const option = (out: string, text: string) => new RegExp(`^ +(\\d+)\\) [^\\n]*${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m").exec(out)?.[1];

  test("discover: when no zone offers the GPU type it looks up what would work instead of just stopping", () => {
    const { run, dir } = sandbox();
    const result = run(["--defaults"], { ...AWS, FAKE_GPU_ZONES: "" });
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("no availability zone in us-west-2 offers both r8i-flex.large and g7e.8xlarge");
    expect(option(result.out, "g7e.4xlarge")).toBeDefined();
    expect(option(result.out, "us-east-1")).toBeDefined();
    expect(result.out).toContain("96 GiB");
    // p5 exceeds the P quota (0), eu-west-1 lacks the type, ap-south-1 has no quota for it.
    expect(result.out).not.toMatch(/p5\.48xlarge|eu-west-1|ap-south-1/);
    expect(result.err).toContain("LAB_INIT_CAPACITY_CHOICE");
    expect(existsSync(join(dir, "infra/environments/lab/terraform.tfvars"))).toBe(false);
  }, 20_000);

  test("discover: choosing another GPU type or another region is applied, with the zone and images that go with it", () => {
    const listing = sandbox().run(["--defaults"], { ...AWS, FAKE_GPU_ZONES: "" }).out;

    const byType = sandbox();
    expect(byType.run(["--defaults"], { ...AWS, FAKE_GPU_ZONES: "", LAB_INIT_CAPACITY_CHOICE: option(listing, "g7e.4xlarge")! }).code).toBe(0);
    expect(byType.tfvars()).toContain('gpu_instance_type            = "g7e.4xlarge"');
    expect(byType.tfvars()).toContain('availability_zone            = "us-west-2a"');
    expect(byType.tfvars()).toContain('aws_region                   = "us-west-2"');

    const byRegion = sandbox();
    const moved = byRegion.run(["--defaults"], { ...AWS, FAKE_GPU_ZONES: "", LAB_INIT_CAPACITY_CHOICE: option(listing, "us-east-1")! });
    expect(moved.err).toBe("");
    expect(moved.code).toBe(0);
    expect(byRegion.tfvars()).toContain('aws_region                   = "us-east-1"');
    expect(byRegion.tfvars()).toContain('availability_zone            = "us-east-1b"');
    expect(byRegion.tfvars()).toContain('gpu_instance_type            = "g7e.8xlarge"');
    expect(byRegion.tfvars()).toContain('worker_ami_id                = "ami-0aaaaaaaaaaaaaaaa"');
    expect(byRegion.log("aws")).toContain("--region us-east-1 ssm get-parameter --name /aws/service/canonical");
  }, 30_000);

  test("discover: a GPU type larger than the account's quota is caught and only options within quota are offered", () => {
    const { run } = sandbox();
    const result = run(["--defaults"], { ...AWS, FAKE_G_QUOTA: "16" });
    expect(result.code).not.toBe(0);
    expect(result.out).toContain("needs 32 vCPUs");
    expect(result.out).toContain("quota");
    expect(option(result.out, "g7e.4xlarge")).toBeDefined();
    expect(option(result.out, "us-east-1")).toBeDefined();
    expect(result.out).not.toMatch(/g7e\.12xlarge|g6e\.12xlarge/);
  }, 20_000);

  test("--stage capacity: lists the alternatives to a working choice and changes nothing unless one is picked", () => {
    const { run, tfvars } = sandbox();
    expect(run(["--defaults"], AWS).code).toBe(0);
    const before = tfvars();
    const kept = run(["--defaults", "--stage", "capacity"], AWS);
    expect(kept.err).toBe("");
    expect(kept.code).toBe(0);
    expect(option(kept.out, "us-west-2c")).toBeDefined();
    expect(option(kept.out, "g7e.4xlarge")).toBeDefined();
    expect(option(kept.out, "us-east-1")).toBeDefined();
    expect(kept.out).toContain("no way to check on-demand capacity");
    expect(tfvars().replace(/^# Written.*\n/, "")).toBe(before.replace(/^# Written.*\n/, ""));

    const zoned = run(["--defaults", "--stage", "capacity"], { ...AWS, LAB_INIT_CAPACITY_CHOICE: option(kept.out, "us-west-2c")! });
    expect(zoned.code).toBe(0);
    expect(tfvars()).toContain('availability_zone            = "us-west-2c"');
    expect(run(["--defaults", "--stage", "capacity"], { ...AWS, LAB_INIT_CAPACITY_CHOICE: "99" }).code).not.toBe(0);
  }, 30_000);

  test("--stage capacity: interactive, asks again for something that is not on the list", () => {
    const { run, tfvars } = sandbox();
    expect(run(["--defaults"], AWS).code).toBe(0);
    const listing = run(["--defaults", "--stage", "capacity"], AWS).out;
    const result = run(["--stage", "capacity"], {}, `nope\n${option(listing, "g7e.4xlarge")}\n`);
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Choose a number");
    expect(result.out).toContain("That is not one of the options");
    expect(tfvars()).toContain('gpu_instance_type            = "g7e.4xlarge"');
    expect(result.out).toContain("make plan");
  }, 30_000);

  test("--stage capacity: once the lab is deployed only the GPU type can change; other zones and regions need a redeploy", () => {
    const { run, tfvars } = sandbox();
    expect(run(["--defaults"], AWS).code).toBe(0);
    const result = run(["--defaults", "--stage", "capacity"], { ...AWS, FAKE_TF_DEPLOYED: "1" });
    expect(result.code).toBe(0);
    expect(option(result.out, "g7e.4xlarge")).toBeDefined();
    expect(option(result.out, "us-west-2c")).toBeUndefined();
    expect(option(result.out, "us-east-1")).toBeUndefined();
    expect(option(result.out, "g7e.12xlarge")).toBeUndefined();
    expect(result.out).toContain("already deployed");
    expect(result.out).toContain("scripts/destroy-lab.sh");
    expect(tfvars()).toContain('availability_zone            = "us-west-2b"');
  }, 30_000);

  test("changing the region drops the images pinned for the old one", () => {
    const { run, read } = sandbox();
    expect(run(["--defaults"], AWS).code).toBe(0);
    expect(read(".lab/config.env")).toContain("worker_ami_id=ami-0aaaaaaaaaaaaaaaa");
    run(["--defaults", "--no-aws", "--stage", "aws"], { LAB_INIT_AWS_REGION: "us-east-1" });
    expect(read(".lab/config.env")).not.toMatch(/^worker_ami_id=ami-/m);
    expect(read(".lab/config.env")).not.toMatch(/^availability_zone=us-west-2/m);
  }, 20_000);

  test("usage, unknown options and unknown stages", () => {
    const { run } = sandbox();
    expect(run(["--help"]).out).toContain("./init.sh --stage NAME");
    expect(run(["--destroy-everything"]).code).toBe(64);
    expect(run(["--stage", "nope"]).code).toBe(64);
  });
});
