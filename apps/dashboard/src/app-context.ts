import type { SessionResponse, SettingsResponse, WorkerStopAccepted } from "@lab/contracts";
import { inject, reactive, ref, type InjectionKey, type Ref } from "vue";
import { ApiError, createApiClient, describeError, type ApiClient } from "./api/client.ts";
import { fmtTime } from "./lib/format.ts";
import { browserDeps, PollerRegistry, type PollerDeps } from "./lib/polling.ts";
import {
  readMetricWindow,
  readRefreshSeconds,
  readTheme,
  readTimeMode,
  writeMetricWindow,
  writeRefreshSeconds,
  writeTheme,
  writeTimeMode,
  type KeyValueStore,
  type MetricWindow,
  type RefreshSeconds,
  type Theme,
  type TimeMode,
} from "./lib/prefs.ts";

export interface AppState {
  auth: "loading" | "ready" | "login" | "error";
  authError: string | null;
  session: SessionResponse | null;
  workerShutdown: WorkerStopAccepted | null;
  refreshSeconds: RefreshSeconds;
  metricWindow: MetricWindow;
  theme: Theme;
  timeMode: TimeMode;
  timeZone: string | null;
  keepAliveDefaultSeconds: number;
}

export interface AppContext {
  api: ApiClient;
  pollers: PollerRegistry;
  state: AppState;
  nowMs: Ref<number>;
  bootstrap(): Promise<void>;
  signIn(credential: string): Promise<void>;
  signOut(): Promise<void>;
  setRefreshSeconds(seconds: RefreshSeconds): void;
  setMetricWindow(seconds: MetricWindow): void;
  setTheme(theme: Theme): void;
  setTimeMode(mode: TimeMode): void;
  workerShuttingDown(accepted: WorkerStopAccepted): void;
  applySettings(settings: Pick<SettingsResponse, "timezone" | "keep_alive_default_seconds">): void;
  fmtTime(iso: string | null | undefined): string;
  startClock(): void;
}

export interface AppContextDeps {
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  storage?: KeyValueStore;
  pollerDeps?: PollerDeps;
  prefersDark?: boolean;
}

export const APP_CONTEXT: InjectionKey<AppContext> = Symbol("lab-app-context");

export function useApp(): AppContext {
  const context = inject(APP_CONTEXT);
  if (!context) throw new Error("App context is not provided");
  return context;
}

export function createAppContext(deps: AppContextDeps = {}): AppContext {
  const storage = deps.storage ?? localStorage;
  const pollerDeps = deps.pollerDeps ?? browserDeps;

  const state = reactive<AppState>({
    auth: "loading",
    authError: null,
    session: null,
    workerShutdown: null,
    refreshSeconds: readRefreshSeconds(storage),
    metricWindow: readMetricWindow(storage),
    theme: readTheme(storage, deps.prefersDark ?? true),
    timeMode: readTimeMode(storage),
    timeZone: null,
    keepAliveDefaultSeconds: 900,
  });

  const pollers = new PollerRegistry(state.refreshSeconds, pollerDeps);
  const nowMs = ref(pollerDeps.now());
  let clock: ReturnType<typeof setInterval> | null = null;

  const api = createApiClient({
    fetch: deps.fetch,
    onUnauthorized: () => {
      if (!state.workerShutdown) state.auth = "login";
    },
  });

  async function establish(load: () => Promise<SessionResponse>): Promise<void> {
    state.authError = null;
    try {
      state.session = await load();
      state.auth = "ready";
    } catch (error) {
      state.session = null;
      if (error instanceof ApiError && error.status === 401) {
        state.auth = "login";
      } else {
        state.auth = "error";
      }
      state.authError = describeError(error);
    }
  }

  return {
    api,
    pollers,
    state,
    nowMs,
    bootstrap: async () => {
      await establish(() => api.loadSession());
      // A plain "not signed in" on first load is the normal path to the sign-in form, not an error.
      if (state.auth === "login") state.authError = null;
    },
    signIn: (credential) => establish(() => api.login(credential)),
    async signOut() {
      await api.logout().catch(() => undefined);
      state.session = null;
      state.auth = "login";
    },
    setRefreshSeconds(seconds) {
      writeRefreshSeconds(storage, seconds);
      state.refreshSeconds = seconds;
      pollers.setIntervalSeconds(seconds);
    },
    setMetricWindow(seconds) {
      writeMetricWindow(storage, seconds);
      state.metricWindow = seconds;
    },
    setTheme(theme) {
      writeTheme(storage, theme);
      state.theme = theme;
    },
    setTimeMode(mode) {
      writeTimeMode(storage, mode);
      state.timeMode = mode;
    },
    workerShuttingDown(accepted) {
      state.workerShutdown = accepted;
      pollers.halt();
      if (clock !== null) clearInterval(clock);
      clock = null;
    },
    applySettings(settings) {
      state.timeZone = settings.timezone;
      state.keepAliveDefaultSeconds = settings.keep_alive_default_seconds;
    },
    fmtTime: (iso) => fmtTime(iso, state.timeMode, state.timeZone ?? undefined),
    startClock() {
      if (clock !== null) return;
      clock = setInterval(() => (nowMs.value = pollerDeps.now()), 1000);
    },
  };
}
