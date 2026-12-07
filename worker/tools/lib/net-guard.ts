/**
 * Every hop is: parse URL -> resolve once -> refuse if ANY resolved address is blocked -> connect to that
 * exact IP. Nothing re-resolves the name after validation, so DNS rebinding cannot swap the destination.
 */
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import zlib from "node:zlib";
import { ToolError } from "./errors.ts";

/** Kept identical to worker/sandbox/policy/blocked-cidrs.txt (a test compares them). */
export const BLOCKED_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/96",
  "64:ff9b:1::/48",
  "2001::/32",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
] as const;

function parseIpv4(text: string): Uint8Array | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const part = parts[i] ?? "";
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes[i] = n;
  }
  return bytes;
}

function parseIpv6(input: string): Uint8Array | null {
  let text = input.split("%")[0] ?? "";
  if (isIP(text) !== 6) return null;
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4(tail);
    if (!v4) return null;
    const hi = (((v4[0] ?? 0) << 8) | (v4[1] ?? 0)).toString(16);
    const lo = (((v4[2] ?? 0) << 8) | (v4[3] ?? 0)).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const [head = "", rest] = text.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = rest ? rest.split(":") : [];
  const fill = rest === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
  const groups = [...headGroups, ...Array<string>(fill).fill("0"), ...tailGroups];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    const n = parseInt(g, 16);
    bytes[i * 2] = n >> 8;
    bytes[i * 2 + 1] = n & 0xff;
  });
  return bytes;
}

function parseIp(text: string): Uint8Array | null {
  return text.includes(":") ? parseIpv6(text) : parseIpv4(text);
}

function inCidr(ip: Uint8Array, cidr: string): boolean {
  const [base = "", bitsText = ""] = cidr.split("/");
  const net = parseIp(base);
  if (!net || net.length !== ip.length) return false;
  const bits = Number(bitsText);
  for (let i = 0; i < ip.length; i++) {
    const take = Math.min(8, Math.max(0, bits - i * 8));
    if (take === 0) break;
    const mask = (0xff << (8 - take)) & 0xff;
    if (((ip[i] ?? 0) & mask) !== ((net[i] ?? 0) & mask)) return false;
  }
  return true;
}

/** IPv4 carried inside an IPv6 address: v4-mapped, well-known NAT64 and 6to4. */
function embeddedIpv4(ip: Uint8Array): Uint8Array | null {
  if (ip.length !== 16) return null;
  if (inCidr(ip, "::ffff:0:0/96") || inCidr(ip, "64:ff9b::/96")) return ip.slice(12);
  if (inCidr(ip, "2002::/16")) return ip.slice(2, 6);
  return null;
}

export function blockedReason(address: string): string | null {
  const ip = parseIp(address.replace(/^\[|\]$/g, ""));
  if (!ip) return "unparseable address";
  const candidates = [ip];
  const inner = embeddedIpv4(ip);
  if (inner) candidates.push(inner);
  for (const candidate of candidates) {
    const hit = BLOCKED_CIDRS.find((cidr) => inCidr(candidate, cidr));
    if (hit) return `in blocked range ${hit}`;
  }
  return null;
}

/** Operator-configured lab targets, exact `host:port`. */
export function allowHostsFromEnv(env: Record<string, string | undefined> = process.env): string[] {
  return (env.LAB_FETCH_ALLOW_HOSTS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

/** `ip` is the only address the transport may connect to. */
export interface Hop {
  ip: string;
  port: number;
  tls: boolean;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}
export interface HopResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  truncated: boolean;
}
export type Transport = (hop: Hop) => Promise<HopResponse>;

export interface GuardOptions {
  allowHosts?: string[];
  resolve?: Resolver;
  transport?: Transport;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

export interface GuardedResponse extends HopResponse {
  finalUrl: string;
  redirects: number;
}

const systemResolver: Resolver = async (hostname) => lookup(hostname, { all: true, verbatim: true });

function decoderFor(encoding: string): NodeJS.ReadWriteStream | null {
  switch (encoding.trim().toLowerCase()) {
    case "":
    case "identity":
      return null;
    case "gzip":
    case "x-gzip":
      return zlib.createGunzip();
    case "deflate":
      return zlib.createInflate();
    case "br":
      return zlib.createBrotliDecompress();
    default:
      throw new ToolError("unsupported_encoding", `Unsupported content-encoding: ${encoding.slice(0, 40)}`);
  }
}

export const socketTransport: Transport = (hop) =>
  new Promise<HopResponse>((resolve, reject) => {
    const hostIsName = isIP(hop.hostname) === 0;
    const options: https.RequestOptions = {
      host: hop.ip,
      port: hop.port,
      path: hop.path,
      method: "GET",
      headers: hop.headers,
      agent: false,
      ...(hop.tls && hostIsName ? { servername: hop.hostname } : {}),
    };
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const request = (hop.tls ? https : http).request(options, (response) => {
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) {
        if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(", ") : value;
      }
      let stream: NodeJS.ReadableStream = response;
      try {
        const decoder = decoderFor(headers["content-encoding"] ?? "");
        if (decoder) stream = response.pipe(decoder);
      } catch (error) {
        request.destroy();
        return finish(() => reject(error));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const done = (truncated: boolean) =>
        finish(() => {
          request.destroy();
          resolve({ status: response.statusCode ?? 0, headers, body: new Uint8Array(Buffer.concat(chunks)), truncated });
        });
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        const room = hop.maxBytes - size;
        if (chunk.length >= room) {
          chunks.push(chunk.subarray(0, room));
          size += room;
          // Exactly at the cap with nothing left to read is not a truncation; anything beyond is.
          if (chunk.length > room) return done(true);
        } else {
          chunks.push(chunk);
          size += chunk.length;
        }
      });
      stream.on("end", () => done(false));
      stream.on("error", (error: Error) => finish(() => reject(new ToolError("response_decode_failed", error.message.slice(0, 200)))));
    });
    const timer = setTimeout(() => {
      finish(() => reject(new ToolError("timeout", `No complete response within ${hop.timeoutMs} ms`, true)));
      request.destroy();
    }, hop.timeoutMs);
    request.on("error", (error: NodeJS.ErrnoException) => {
      const tls = (error.code ?? "").includes("CERT") || (error.code ?? "").includes("TLS");
      finish(() => reject(new ToolError(tls ? "tls_failed" : "connect_failed", `${error.code ?? "error"}: ${error.message}`.slice(0, 200), !tls)));
    });
    request.end();
  });

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function guardedGet(url: string, options: GuardOptions = {}): Promise<GuardedResponse> {
  const allow = new Set((options.allowHosts ?? []).map((entry) => entry.toLowerCase()));
  const resolve = options.resolve ?? systemResolver;
  const transport = options.transport ?? socketTransport;
  const maxRedirects = options.maxRedirects ?? 5;
  const maxBytes = options.maxBytes ?? 5_000_000;
  const deadline = Date.now() + (options.timeoutMs ?? 20_000);

  let current = url;
  for (let redirects = 0; ; redirects++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new ToolError("invalid_url", "Not a valid absolute URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ToolError("scheme_not_allowed", `Only http and https are allowed, got ${parsed.protocol}`);
    }
    if (parsed.username || parsed.password) {
      throw new ToolError("url_credentials_not_allowed", "URLs with embedded credentials are refused");
    }
    const tls = parsed.protocol === "https:";
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const port = parsed.port ? Number(parsed.port) : tls ? 443 : 80;

    let addresses: ResolvedAddress[];
    if (isIP(hostname)) {
      addresses = [{ address: hostname, family: isIP(hostname) }];
    } else {
      try {
        addresses = await resolve(hostname);
      } catch (error) {
        throw new ToolError("dns_failed", `Could not resolve ${hostname}: ${String((error as Error).message).slice(0, 120)}`, true);
      }
      if (addresses.length === 0) throw new ToolError("dns_failed", `No addresses for ${hostname}`, true);
    }
    if (!allow.has(`${hostname}:${port}`)) {
      for (const { address } of addresses) {
        const reason = blockedReason(address);
        if (reason) throw new ToolError("address_blocked", `${hostname} -> ${address} is ${reason}`, false, { hostname, address });
      }
    }
    const target = addresses[0];
    if (!target) throw new ToolError("dns_failed", `No addresses for ${hostname}`, true);

    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new ToolError("timeout", "Time limit reached while following redirects", true);
    const defaultPort = port === (tls ? 443 : 80);
    const response = await transport({
      ip: target.address,
      port,
      tls,
      hostname,
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        "user-agent": "lab-fetch/1",
        accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
        "accept-encoding": "gzip, deflate, br",
        ...options.headers,
        host: defaultPort ? parsed.hostname : `${parsed.hostname}:${port}`,
      },
      timeoutMs: remaining,
      maxBytes,
    });

    const location = response.headers.location;
    if (REDIRECT_STATUSES.has(response.status) && location) {
      if (redirects >= maxRedirects) throw new ToolError("too_many_redirects", `More than ${maxRedirects} redirects`);
      try {
        current = new URL(location, parsed).toString();
      } catch {
        throw new ToolError("invalid_url", "Redirect location is not a valid URL");
      }
      continue;
    }
    return { ...response, finalUrl: parsed.toString(), redirects };
  }
}
