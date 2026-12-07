import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { BLOCKED_CIDRS, allowHostsFromEnv, blockedReason, guardedGet, type Hop, type Resolver } from "./net-guard.ts";
import { ToolError } from "./errors.ts";

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no_error";
  } catch (e) {
    return e instanceof ToolError ? e.code : `unexpected:${String(e)}`;
  }
}

describe("blockedReason", () => {
  const blocked = [
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "10.0.0.1",
    "10.42.10.20", // lab GPU private address
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "100.64.0.1", // CGNAT / tailnet
    "100.127.255.255",
    "169.254.169.254",
    "169.254.169.123",
    "224.0.0.1",
    "255.255.255.255",
    "198.18.0.1",
    "::",
    "::1",
    "fc00::1",
    "fd00:ec2::254", // IMDS over IPv6
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:10.0.0.1",
    "64:ff9b::a9fe:a9fe", // NAT64 of 169.254.169.254
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "2002:7f00:1::1", // 6to4 of 127.0.0.1
    "2002:a9fe:a9fe::", // 6to4 of 169.254.169.254
    "::127.0.0.1", // IPv4-compatible
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
  ];
  for (const ip of blocked) {
    test(`blocks ${ip}`, () => {
      expect(blockedReason(ip)).not.toBeNull();
    });
  }

  const allowed = ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"];
  for (const ip of allowed) {
    test(`allows ${ip}`, () => {
      expect(blockedReason(ip)).toBeNull();
    });
  }

  test("unparseable input is blocked, not allowed", () => {
    expect(blockedReason("not-an-ip")).not.toBeNull();
    expect(blockedReason("1.2.3")).not.toBeNull();
    expect(blockedReason("")).not.toBeNull();
  });
});

test("the firewall CIDR file is the same set as the guard", () => {
  const file = readFileSync(new URL("../../sandbox/policy/blocked-cidrs.txt", import.meta.url), "utf8");
  const fromFile = file
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim())
    .filter(Boolean)
    .sort();
  expect(fromFile).toEqual([...BLOCKED_CIDRS].sort());
});

test("allowHostsFromEnv parses exact host:port entries and is empty by default", () => {
  expect(allowHostsFromEnv({})).toEqual([]);
  expect(allowHostsFromEnv({ LAB_FETCH_ALLOW_HOSTS: " Lab-Target.test:8080 , 10.42.10.99:80 ,," })).toEqual(["lab-target.test:8080", "10.42.10.99:80"]);
});

describe("guardedGet policy (recording transport, no sockets)", () => {
  const hops: Hop[] = [];
  const transport = async (hop: Hop) => {
    hops.push(hop);
    return { status: 200, headers: { "content-type": "text/plain" }, body: new TextEncoder().encode("ok"), truncated: false };
  };
  const publicResolver: Resolver = async () => [{ address: "93.184.216.34", family: 4 }];

  test("rejects non-HTTP schemes and embedded credentials", async () => {
    for (const url of ["file:///etc/passwd", "ftp://example.com/x", "gopher://example.com/", "javascript:alert(1)", "data:text/plain,hi"]) {
      expect(await codeOf(guardedGet(url, { transport, resolve: publicResolver }))).toBe("scheme_not_allowed");
    }
    expect(await codeOf(guardedGet("http://user:pw@example.com/", { transport, resolve: publicResolver }))).toBe("url_credentials_not_allowed");
    expect(await codeOf(guardedGet("not a url", { transport, resolve: publicResolver }))).toBe("invalid_url");
  });

  test("rejects blocked IP literals in every spelling the URL parser normalises", async () => {
    const urls = [
      "http://127.0.0.1/",
      "http://localhost/",
      "http://2130706433/", // decimal 127.0.0.1
      "http://0x7f.0.0.1/",
      "http://0177.0.0.1/",
      "http://127.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://[fd00:ec2::254]/",
      "http://10.42.10.20:9443/internal/status",
      "http://0.0.0.0:8080/",
    ];
    const localhostResolver: Resolver = async (host) => (host === "localhost" ? [{ address: "127.0.0.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);
    hops.length = 0;
    for (const url of urls) {
      expect(await codeOf(guardedGet(url, { transport, resolve: localhostResolver }))).toBe("address_blocked");
    }
    expect(hops).toEqual([]);
  });

  test("a hostname resolving to a blocked address is refused", async () => {
    hops.length = 0;
    const resolve: Resolver = async () => [{ address: "169.254.169.254", family: 4 }];
    expect(await codeOf(guardedGet("http://metadata.attacker.test/", { transport, resolve }))).toBe("address_blocked");
    expect(hops).toEqual([]);
  });

  test("if any resolved address is blocked the whole host is refused", async () => {
    hops.length = 0;
    const resolve: Resolver = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    expect(await codeOf(guardedGet("http://mixed.attacker.test/", { transport, resolve }))).toBe("address_blocked");
    expect(hops).toEqual([]);
  });

  test("DNS rebinding: the connection uses the address that was validated, resolved exactly once", async () => {
    hops.length = 0;
    let calls = 0;
    const rebinding: Resolver = async () => {
      calls += 1;
      return calls === 1 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }];
    };
    const res = await guardedGet("https://rebind.attacker.test/path?q=1", { transport, resolve: rebinding });
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    expect(hops).toHaveLength(1);
    expect(hops[0]).toMatchObject({ ip: "93.184.216.34", port: 443, tls: true, hostname: "rebind.attacker.test", path: "/path?q=1" });
  });

  test("every redirect hop is re-validated", async () => {
    const seen: string[] = [];
    const redirecting = async (hop: Hop) => {
      seen.push(`${hop.hostname}${hop.path}`);
      return { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/iam/" }, body: new Uint8Array(), truncated: false };
    };
    expect(await codeOf(guardedGet("http://public.test/start", { transport: redirecting, resolve: publicResolver }))).toBe("address_blocked");
    expect(seen).toEqual(["public.test/start"]);

    const toInternalName = async () => ({ status: 301, headers: { location: "http://internal.test/" }, body: new Uint8Array(), truncated: false });
    const resolve: Resolver = async (host) => [{ address: host === "internal.test" ? "192.168.0.10" : "93.184.216.34", family: 4 }];
    expect(await codeOf(guardedGet("http://public.test/", { transport: toInternalName, resolve }))).toBe("address_blocked");

    const toFile = async () => ({ status: 302, headers: { location: "file:///etc/passwd" }, body: new Uint8Array(), truncated: false });
    expect(await codeOf(guardedGet("http://public.test/", { transport: toFile, resolve: publicResolver }))).toBe("scheme_not_allowed");
  });

  test("redirects are capped", async () => {
    let n = 0;
    const loop = async () => {
      n += 1;
      return { status: 302, headers: { location: `/next-${n}` }, body: new Uint8Array(), truncated: false };
    };
    expect(await codeOf(guardedGet("http://public.test/", { transport: loop, resolve: publicResolver, maxRedirects: 3 }))).toBe("too_many_redirects");
    expect(n).toBe(4);
  });

  test("the allowlist is exact host:port and does not leak to other ports or hosts", async () => {
    hops.length = 0;
    const resolve: Resolver = async () => [{ address: "10.42.10.99", family: 4 }];
    const opts = { transport, resolve, allowHosts: ["lab-target.test:8080"] };
    expect((await guardedGet("http://lab-target.test:8080/x", opts)).status).toBe(200);
    expect(hops[0]).toMatchObject({ ip: "10.42.10.99", port: 8080 });
    expect(await codeOf(guardedGet("http://lab-target.test:9443/x", opts))).toBe("address_blocked");
    expect(await codeOf(guardedGet("http://other.test:8080/x", opts))).toBe("address_blocked");
    expect(await codeOf(guardedGet("http://10.42.10.99:8080/x", opts))).toBe("address_blocked");
  });
});

describe("guardedGet over real sockets (loopback server, explicitly allowlisted)", () => {
  let server: http.Server;
  let port = 0;
  let hits: string[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(`${req.headers.host} ${req.url}`);
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("x".repeat(200_000));
      } else if (req.url === "/gzip-bomb") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        res.end(gzipSync(Buffer.alloc(5_000_000, 0x61)));
      } else if (req.url === "/gzip") {
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        res.end(gzipSync("compressed hello"));
      } else if (req.url === "/redirect-to-imds") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
      } else if (req.url === "/redirect-relative") {
        res.writeHead(302, { location: "/plain" });
        res.end();
      } else if (req.url === "/slow") {
        setTimeout(() => res.end("late"), 2000);
      } else {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(`hello from ${req.headers.host}`);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  const text = (b: Uint8Array) => new TextDecoder().decode(b);

  test("loopback is refused without an allowlist entry and never reaches the server", async () => {
    hits = [];
    expect(await codeOf(guardedGet(`http://127.0.0.1:${port}/plain`))).toBe("address_blocked");
    expect(hits).toEqual([]);
  });

  test("connects to the validated address and sends the original Host header", async () => {
    hits = [];
    // lab.test does not exist in real DNS: success proves the socket used the injected, validated address.
    const resolve: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
    const res = await guardedGet(`http://lab.test:${port}/plain`, { resolve, allowHosts: [`lab.test:${port}`] });
    expect(res.status).toBe(200);
    expect(text(res.body)).toBe(`hello from lab.test:${port}`);
    expect(res.finalUrl).toBe(`http://lab.test:${port}/plain`);
    expect(hits).toEqual([`lab.test:${port} /plain`]);
  });

  test("follows an allowed relative redirect and refuses a redirect to IMDS", async () => {
    const opts = { allowHosts: [`127.0.0.1:${port}`] };
    const ok = await guardedGet(`http://127.0.0.1:${port}/redirect-relative`, opts);
    expect(ok.finalUrl).toBe(`http://127.0.0.1:${port}/plain`);
    expect(ok.redirects).toBe(1);
    expect(await codeOf(guardedGet(`http://127.0.0.1:${port}/redirect-to-imds`, opts))).toBe("address_blocked");
  });

  test("caps response bytes and marks truncation", async () => {
    const res = await guardedGet(`http://127.0.0.1:${port}/big`, { allowHosts: [`127.0.0.1:${port}`], maxBytes: 10_000 });
    expect(res.truncated).toBe(true);
    expect(res.body.byteLength).toBe(10_000);
  });

  test("decompresses gzip and caps the decompressed size", async () => {
    const opts = { allowHosts: [`127.0.0.1:${port}`], maxBytes: 50_000 };
    expect(text((await guardedGet(`http://127.0.0.1:${port}/gzip`, opts)).body)).toBe("compressed hello");
    const bomb = await guardedGet(`http://127.0.0.1:${port}/gzip-bomb`, opts);
    expect(bomb.truncated).toBe(true);
    expect(bomb.body.byteLength).toBe(50_000);
  });

  test("enforces the time limit", async () => {
    expect(await codeOf(guardedGet(`http://127.0.0.1:${port}/slow`, { allowHosts: [`127.0.0.1:${port}`], timeoutMs: 300 }))).toBe("timeout");
  });
});
