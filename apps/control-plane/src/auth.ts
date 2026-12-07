/**
 * The `Tailscale-User-Login` header is set by Tailscale Serve (and stripped from client input). It is trusted only
 * with vpn access, and only because this listener binds loopback and the host firewall lets nothing but the Serve
 * proxy connect to it. With public or private access anyone could send that header, so it is ignored.
 * The admin Unix socket is authorised by file permissions.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { HEADERS } from "@lab/contracts";
import type { Store } from "@lab/db";
import type { Config } from "./config.ts";
import { type Clock, iso } from "./types.ts";

export type Transport = "serve" | "admin_socket";
export interface Identity {
  identity: string;
  auth: "tailscale" | "password" | "local_socket" | "mock";
}

export class ApiFault extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly details?: Record<string, unknown>,
    readonly jobId?: string,
  ) {
    super(message);
  }
}

const SESSION_COOKIE = "lab_session";
const SESSION_SECONDS = 12 * 3600;
const LOGIN_WINDOW_SECONDS = 300;
const LOGIN_MAX_FAILURES = 5;
const LOGIN_MAX_FAILURES_OVERALL = 50;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export class Auth {
  private readonly secret: string;
  private readonly origins: Set<string>;
  private readonly loopbackOrigins: string[];
  private loginFailures: { at: number; client: string }[] = [];

  constructor(
    private readonly store: Store,
    private readonly clock: Clock,
    private readonly config: Pick<Config, "mode" | "accessMode" | "operatorLogins" | "allowedOrigins" | "listenPort">,
  ) {
    let secret = store.setting<string | null>("csrf_secret", null);
    if (!secret) store.setSetting("csrf_secret", (secret = randomBytes(32).toString("hex")));
    this.secret = secret;
    // The loopback origins are how the dashboard is reached through an SSM port-forward.
    this.loopbackOrigins = [`http://localhost:${config.listenPort}`, `http://127.0.0.1:${config.listenPort}`];
    this.origins = new Set([...config.allowedOrigins, ...this.loopbackOrigins]);
  }

  identify(request: Request, transport: Transport): Identity | null {
    if (transport === "admin_socket") return { identity: "local-operator", auth: "local_socket" };
    if (this.config.mode === "mock") return { identity: "mock-operator", auth: "mock" };

    const login = this.config.accessMode === "vpn" ? request.headers.get(HEADERS.tailscaleLogin)?.trim().toLowerCase() : undefined;
    if (login) {
      // A present-but-unlisted login is a different tailnet user (or a forgery): refuse, do not fall through.
      if (!this.config.operatorLogins.includes(login)) throw new ApiFault(403, "identity_not_allowed", "This identity is not the lab operator.");
      return { identity: login, auth: "tailscale" };
    }
    const token = cookie(request, SESSION_COOKIE);
    if (token) {
      const session = this.store.get<{ identity: string }>("SELECT identity FROM sessions WHERE token_hash = ? AND expires_at > ?", sha256(token), iso(this.clock.now()));
      if (session) return { identity: session.identity, auth: "password" };
    }
    return null;
  }

  require(request: Request, transport: Transport): Identity {
    const who = this.identify(request, transport);
    if (!who) throw new ApiFault(401, "unauthenticated", "Sign in as the lab operator.");
    return who;
  }

  requireOrigin(origin: string): boolean {
    return this.origins.has(origin);
  }

  csrfToken(identity: string): string {
    return createHmac("sha256", this.secret).update(identity).digest("hex");
  }

  requireMutation(request: Request, transport: Transport): Identity {
    const who = this.require(request, transport);
    if (transport === "admin_socket") return who; // not reachable from a browser
    const origin = request.headers.get("origin");
    if (!origin || !this.origins.has(origin)) throw new ApiFault(403, "origin_not_allowed", "Cross-origin requests cannot change lab state.");
    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin") throw new ApiFault(403, "origin_not_allowed", "Cross-site requests cannot change lab state.");
    const token = request.headers.get(HEADERS.csrf) ?? "";
    if (!safeEqual(token, this.csrfToken(who.identity))) throw new ApiFault(403, "csrf_invalid", "Missing or invalid CSRF token.");
    return who;
  }

  async setCredential(credential: string): Promise<void> {
    const fingerprint = createHmac("sha256", this.secret).update(`credential:${credential}`).digest("hex");
    if (this.store.setting<string | null>("operator_credential_fingerprint", null) === fingerprint) return;
    this.store.setSetting("operator_credential_hash", await Bun.password.hash(credential, { algorithm: "argon2id" }));
    this.store.setSetting("operator_credential_fingerprint", fingerprint);
    this.store.run("DELETE FROM sessions"); // rotation revokes existing sessions
  }

  /** Safari refuses a Secure cookie on http://localhost, which is how the dashboard is reached through a port-forward. */
  private cookie(request: Request, value: string, maxAge: number): string {
    const secure = this.loopbackOrigins.includes(request.headers.get("origin") ?? "") ? "" : " Secure;";
    return `${SESSION_COOKIE}=${value}; HttpOnly;${secure} SameSite=Strict; Path=/; Max-Age=${maxAge}`;
  }

  /** Only the public proxy's X-Forwarded-For says who is calling; in the other modes the header is the client's own claim. */
  private client(request: Request): string {
    if (this.config.accessMode !== "public") return "local";
    return request.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || "unknown";
  }

  async login(credential: string, request: Request): Promise<string> {
    const now = this.clock.mono();
    const attempt = { at: now, client: this.client(request) };
    this.loginFailures = this.loginFailures.filter((failure) => now - failure.at < LOGIN_WINDOW_SECONDS);
    const fromClient = this.loginFailures.filter((failure) => failure.client === attempt.client).length;
    if (fromClient >= LOGIN_MAX_FAILURES || this.loginFailures.length >= LOGIN_MAX_FAILURES_OVERALL) {
      throw new ApiFault(429, "rate_limited", "Too many failed sign-in attempts. Try again in a few minutes.", true);
    }
    // Counted while it is being verified, so a burst of parallel attempts cannot outrun the limit.
    this.loginFailures.push(attempt);
    const hash = this.store.setting<string | null>("operator_credential_hash", null);
    const ok = hash !== null && (await Bun.password.verify(credential, hash));
    if (!ok) throw new ApiFault(401, "unauthenticated", "Invalid operator password.");
    this.loginFailures = this.loginFailures.filter((failure) => failure !== attempt);
    const token = randomBytes(32).toString("base64url");
    const [operator] = this.config.operatorLogins;
    this.store.run("INSERT INTO sessions (token_hash, identity, expires_at) VALUES (?, ?, ?)", sha256(token), operator ?? "operator",
      iso(new Date(this.clock.now().getTime() + SESSION_SECONDS * 1000)));
    return this.cookie(request, token, SESSION_SECONDS);
  }

  logout(request: Request): string {
    const token = cookie(request, SESSION_COOKIE);
    if (token) this.store.run("DELETE FROM sessions WHERE token_hash = ?", sha256(token));
    return this.cookie(request, "", 0);
  }
}

function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=") || null;
  }
  return null;
}

/** Gateway tokens are high-entropy random values, so a fast hash is appropriate. */
export const tokenHash = sha256;
