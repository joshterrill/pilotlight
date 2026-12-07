export interface PollerDeps {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
  isHidden(): boolean;
}

export const browserDeps: PollerDeps = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
  isHidden: () => typeof document !== "undefined" && document.hidden,
};

export interface PollState<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  lastSuccessAt: number | null;
  failures: number;
  paused: boolean;
}

export type Fetcher<T> = (signal: AbortSignal) => Promise<T>;

const MAX_BACKOFF_SECONDS = 300;
const STALE_AFTER_INTERVALS = 2.5;

export class Poller<T> {
  state: PollState<T> = { data: null, error: null, loading: false, lastSuccessAt: null, failures: 0, paused: false };

  private timer: unknown = null;
  private controller: AbortController | null = null;
  private inFlight: Promise<void> | null = null;
  private generation = 0;
  private running = false;
  private readonly listeners = new Set<(state: PollState<T>) => void>();

  constructor(
    private readonly fetcher: Fetcher<T>,
    private intervalSeconds: number,
    private readonly deps: PollerDeps = browserDeps,
  ) {}

  subscribe(listener: (state: PollState<T>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.poll(false);
  }

  stop(): void {
    this.running = false;
    this.cancelTimer();
    this.abort();
    this.patch({ loading: false, paused: false });
  }

  setIntervalSeconds(seconds: number): void {
    if (seconds === this.intervalSeconds) return;
    this.intervalSeconds = seconds;
    this.restart();
  }

  restart(): void {
    if (!this.running) return;
    this.cancelTimer();
    this.abort();
    void this.poll(false);
  }

  refresh(): Promise<void> {
    if (!this.running) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    this.cancelTimer();
    return this.poll(true);
  }

  visibilityChanged(): void {
    if (!this.running || this.deps.isHidden() || !this.state.paused || this.inFlight) return;
    this.cancelTimer();
    void this.poll(false);
  }

  isStale(): boolean {
    if (this.state.failures > 0) return this.state.lastSuccessAt !== null;
    if (this.state.lastSuccessAt === null) return false;
    return this.deps.now() - this.state.lastSuccessAt > this.intervalSeconds * 1000 * STALE_AFTER_INTERVALS;
  }

  private poll(manual: boolean): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (!manual && this.deps.isHidden()) {
      this.patch({ paused: true });
      return Promise.resolve();
    }
    const generation = ++this.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.patch({ loading: true, paused: false });

    const run = (async () => {
      try {
        const data = await this.fetcher(controller.signal);
        if (generation !== this.generation) return;
        this.patch({ data, error: null, failures: 0, lastSuccessAt: this.deps.now(), loading: false });
      } catch (error) {
        if (generation !== this.generation) return;
        this.patch({ error: toError(error), failures: this.state.failures + 1, loading: false });
      }
      if (generation !== this.generation) return;
      this.controller = null;
      this.inFlight = null;
      if (this.running) this.schedule();
    })();
    this.inFlight = run;
    return run;
  }

  private schedule(): void {
    const backoff = Math.min(this.intervalSeconds * 2 ** this.state.failures, Math.max(MAX_BACKOFF_SECONDS, this.intervalSeconds));
    const delaySeconds = this.state.failures > 0 ? backoff : this.intervalSeconds;
    this.timer = this.deps.setTimeout(() => {
      this.timer = null;
      void this.poll(false);
    }, delaySeconds * 1000);
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  private abort(): void {
    // Bumping the generation makes the superseded request's result a no-op when it settles.
    this.generation++;
    this.controller?.abort();
    this.controller = null;
    this.inFlight = null;
  }

  private patch(change: Partial<PollState<T>>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener(this.state);
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

export class PollerRegistry {
  private readonly entries = new Map<string, { poller: Poller<unknown>; subscribers: number }>();
  private halted = false;

  constructor(
    public intervalSeconds: number,
    private readonly deps: PollerDeps = browserDeps,
  ) {}

  acquire<T>(key: string, fetcher: Fetcher<T>): Poller<T> {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { poller: new Poller<unknown>(fetcher, this.intervalSeconds, this.deps), subscribers: 0 };
      this.entries.set(key, entry);
    }
    entry.subscribers++;
    if (!this.halted) entry.poller.start();
    return entry.poller as Poller<T>;
  }

  release(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.subscribers--;
    if (entry.subscribers > 0) return;
    entry.poller.stop();
    this.entries.delete(key);
  }

  setIntervalSeconds(seconds: number): void {
    this.intervalSeconds = seconds;
    for (const { poller } of this.entries.values()) poller.setIntervalSeconds(seconds);
  }

  visibilityChanged(): void {
    for (const { poller } of this.entries.values()) poller.visibilityChanged();
  }

  refreshAll(): Promise<void> {
    return Promise.all([...this.entries.values()].map(({ poller }) => poller.refresh())).then(() => undefined);
  }

  halt(): void {
    this.halted = true;
    for (const { poller } of this.entries.values()) poller.stop();
  }

  get isHalted(): boolean {
    return this.halted;
  }
}
