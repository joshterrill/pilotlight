import { API, HEADERS, type SessionResponse } from "@lab/contracts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly requestId: string | null = null,
    readonly jobId: string | null = null,
    readonly details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
}

export interface ApiClientOptions {
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  onUnauthorized?: () => void;
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient(options: ApiClientOptions = {}) {
  const doFetch = options.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init));
  let csrfToken: string | null = null;

  async function request<T>(method: string, path: string, opts: RequestOptions & { body?: unknown; mutation?: boolean }): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.mutation) {
      // Throws on 401 before the mutation is sent, so an unauthenticated action is never half-attempted.
      if (csrfToken === null) await loadSession();
      headers[HEADERS.csrf] = csrfToken ?? "";
      headers[HEADERS.idempotencyKey] = crypto.randomUUID();
    }

    let response: Response;
    try {
      response = await doFetch(withQuery(path, opts.query), {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: opts.signal,
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      throw new ApiError(0, "network_error", "Cannot reach the worker control plane.", true);
    }

    if (!response.ok) {
      if (response.status === 401) {
        csrfToken = null;
        options.onUnauthorized?.();
      }
      throw await errorFrom(response);
    }
    const text = await response.text();
    return (text ? JSON.parse(text) : null) as T;
  }

  async function loadSession(signal?: AbortSignal): Promise<SessionResponse> {
    const session = await request<SessionResponse>("GET", API.session, { signal });
    csrfToken = session.csrf_token;
    return session;
  }

  return {
    loadSession,
    get: <T>(path: string, opts: RequestOptions = {}) => request<T>("GET", path, opts),
    post: <T>(path: string, body: unknown = {}) => request<T>("POST", path, { body, mutation: true }),
    put: <T>(path: string, body: unknown) => request<T>("PUT", path, { body, mutation: true }),
    delete: <T>(path: string, body?: unknown) => request<T>("DELETE", path, { body, mutation: true }),
    /** The session it creates supplies the CSRF token. */
    async login(credential: string): Promise<SessionResponse> {
      await request<unknown>("POST", API.login, { body: { credential } });
      return loadSession();
    },
    async logout(): Promise<void> {
      await request<unknown>("POST", API.logout, { body: {}, mutation: true });
      csrfToken = null;
    },
  };
}

function withQuery(path: string, query?: Record<string, QueryValue>): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `${path}?${encoded}` : path;
}

async function errorFrom(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => null);
  if (isRecord(body) && typeof body.code === "string" && typeof body.message === "string") {
    return new ApiError(
      response.status,
      body.code,
      body.message,
      body.retryable === true,
      typeof body.request_id === "string" ? body.request_id : null,
      typeof body.job_id === "string" ? body.job_id : null,
      isRecord(body.details) ? body.details : null,
    );
  }
  return new ApiError(response.status, `http_${response.status}`, `The worker returned HTTP ${response.status}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.requestId ? `${error.message} (request ${error.requestId})` : error.message;
  return error instanceof Error ? error.message : String(error);
}
