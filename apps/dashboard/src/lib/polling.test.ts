import { describe, expect, test } from "bun:test";
import { controlledFetcher, FakeClock, flush } from "../test/fake-clock.ts";
import { Poller, PollerRegistry } from "./polling.ts";

function setup(intervalSeconds = 15) {
  const clock = new FakeClock();
  const { fetcher, calls } = controlledFetcher<number>();
  const poller = new Poller(fetcher, intervalSeconds, clock);
  return { clock, calls, poller };
}

describe("Poller", () => {
  test("polls immediately on start, then one interval after each completion", async () => {
    const { clock, calls, poller } = setup(15);
    poller.start();
    expect(calls.length).toBe(1);
    expect(poller.state.loading).toBe(true);

    calls[0]!.resolve(1);
    await flush();
    expect(poller.state.data).toBe(1);
    expect(poller.state.loading).toBe(false);
    expect(poller.state.lastSuccessAt).toBe(clock.nowMs);

    await clock.advance(14_999);
    expect(calls.length).toBe(1);
    await clock.advance(1);
    expect(calls.length).toBe(2);
  });

  test("never stacks: a slow request blocks further polls, including manual refresh", async () => {
    const { clock, calls, poller } = setup(5);
    poller.start();
    await clock.advance(60_000);
    expect(calls.length).toBe(1);

    void poller.refresh();
    void poller.refresh();
    await flush();
    expect(calls.length).toBe(1);

    calls[0]!.resolve(1);
    await flush();
    await clock.advance(5_000);
    expect(calls.length).toBe(2);
  });

  test("changing the interval cancels the old timer and uses the new cadence", async () => {
    const { clock, calls, poller } = setup(60);
    poller.start();
    calls[0]!.resolve(1);
    await flush();
    expect(clock.pendingTimers).toBe(1);

    poller.setIntervalSeconds(5);
    expect(calls.length).toBe(2);
    calls[1]!.resolve(2);
    await flush();
    expect(clock.pendingTimers).toBe(1);

    await clock.advance(5_000);
    expect(calls.length).toBe(3);
    calls[2]!.resolve(3);
    await flush();
    await clock.advance(4_999);
    expect(calls.length).toBe(3);
    expect(clock.pendingTimers).toBe(1);
  });

  test("changing the interval aborts the in-flight request and ignores its result", async () => {
    const { calls, poller } = setup(15);
    poller.start();
    poller.setIntervalSeconds(30);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls.length).toBe(2);

    calls[0]!.resolve(111);
    calls[1]!.resolve(222);
    await flush();
    expect(poller.state.data).toBe(222);
    expect(poller.state.failures).toBe(0);
  });

  test("an aborted request that rejects is not counted as a failure", async () => {
    const { calls, poller } = setup(15);
    poller.start();
    poller.setIntervalSeconds(30);
    calls[0]!.reject(new DOMException("aborted", "AbortError"));
    await flush();
    expect(poller.state.failures).toBe(0);
    expect(poller.state.error).toBeNull();
  });

  test("stop aborts the request, clears the timer and ends polling", async () => {
    const { clock, calls, poller } = setup(5);
    poller.start();
    poller.stop();
    expect(calls[0]!.signal.aborted).toBe(true);
    calls[0]!.resolve(1);
    await clock.advance(120_000);
    expect(calls.length).toBe(1);
    expect(clock.pendingTimers).toBe(0);
    expect(poller.state.data).toBeNull();

    await poller.refresh();
    expect(calls.length).toBe(1);
  });

  test("backs off exponentially on failure, capped, and recovers", async () => {
    const { clock, calls, poller } = setup(15);
    poller.start();
    calls[0]!.resolve(7);
    await flush();
    const firstSuccess = poller.state.lastSuccessAt;

    const expectedDelays = [30, 60, 120, 240, 300, 300];
    await clock.advance(15_000);
    for (const [i, delay] of expectedDelays.entries()) {
      const call = calls[i + 1]!;
      call.reject(new Error("boom"));
      await flush();
      expect(poller.state.failures).toBe(i + 1);
      expect(poller.state.data).toBe(7);
      expect(poller.state.lastSuccessAt).toBe(firstSuccess);
      await clock.advance(delay * 1000 - 1);
      expect(calls.length).toBe(i + 2);
      await clock.advance(1);
      expect(calls.length).toBe(i + 3);
    }

    calls.at(-1)!.resolve(8);
    await flush();
    expect(poller.state.failures).toBe(0);
    expect(poller.state.error).toBeNull();
    await clock.advance(15_000);
    expect(calls.length).toBe(expectedDelays.length + 3);
  });

  test("pauses while the document is hidden and resumes immediately when visible", async () => {
    const { clock, calls, poller } = setup(5);
    poller.start();
    calls[0]!.resolve(1);
    await flush();

    clock.hidden = true;
    await clock.advance(60_000);
    expect(calls.length).toBe(1);
    expect(poller.state.paused).toBe(true);
    expect(clock.pendingTimers).toBe(0);

    clock.hidden = false;
    poller.visibilityChanged();
    expect(calls.length).toBe(2);
    expect(poller.state.paused).toBe(false);
  });

  test("manual refresh polls now and restarts the schedule without a duplicate timer", async () => {
    const { clock, calls, poller } = setup(60);
    poller.start();
    calls[0]!.resolve(1);
    await flush();

    await clock.advance(30_000);
    const refreshed = poller.refresh();
    expect(calls.length).toBe(2);
    calls[1]!.resolve(2);
    await refreshed;
    expect(clock.pendingTimers).toBe(1);

    await clock.advance(59_999);
    expect(calls.length).toBe(2);
    await clock.advance(1);
    expect(calls.length).toBe(3);
  });

  test("staleness reflects failures and age of the last success", async () => {
    const { clock, calls, poller } = setup(15);
    poller.start();
    expect(poller.isStale()).toBe(false);
    calls[0]!.resolve(1);
    await flush();
    expect(poller.isStale()).toBe(false);

    clock.nowMs += 15_000 * 3;
    expect(poller.isStale()).toBe(true);
  });

  test("notifies subscribers and stops notifying after unsubscribe", async () => {
    const { calls, poller } = setup(15);
    let seen = 0;
    const unsubscribe = poller.subscribe(() => seen++);
    poller.start();
    calls[0]!.resolve(1);
    await flush();
    expect(seen).toBeGreaterThanOrEqual(2);
    const before = seen;
    unsubscribe();
    poller.stop();
    expect(seen).toBe(before);
  });
});

describe("PollerRegistry", () => {
  test("shares one poller per resource so several subscribers make one request", async () => {
    const clock = new FakeClock();
    const registry = new PollerRegistry(15, clock);
    const a = controlledFetcher<number>();
    const b = controlledFetcher<number>();

    const first = registry.acquire("status", a.fetcher);
    const second = registry.acquire("status", b.fetcher);
    expect(second).toBe(first);
    expect(a.calls.length).toBe(1);
    expect(b.calls.length).toBe(0);

    a.calls[0]!.resolve(1);
    await flush();
    await clock.advance(15_000);
    expect(a.calls.length).toBe(2);
  });

  test("stops a resource only when its last subscriber releases it", async () => {
    const clock = new FakeClock();
    const registry = new PollerRegistry(5, clock);
    const { fetcher, calls } = controlledFetcher<number>();
    registry.acquire("status", fetcher);
    registry.acquire("status", fetcher);
    calls[0]!.resolve(1);
    await flush();

    registry.release("status");
    await clock.advance(5_000);
    expect(calls.length).toBe(2);
    calls[1]!.resolve(2);
    await flush();

    registry.release("status");
    await clock.advance(60_000);
    expect(calls.length).toBe(2);
    expect(clock.pendingTimers).toBe(0);
  });

  test("applies an interval change to every active poller", async () => {
    const clock = new FakeClock();
    const registry = new PollerRegistry(60, clock);
    const a = controlledFetcher<number>();
    const b = controlledFetcher<number>();
    registry.acquire("a", a.fetcher);
    registry.acquire("b", b.fetcher);
    a.calls[0]!.resolve(1);
    b.calls[0]!.resolve(1);
    await flush();

    registry.setIntervalSeconds(5);
    expect(registry.intervalSeconds).toBe(5);
    a.calls[1]!.resolve(2);
    b.calls[1]!.resolve(2);
    await flush();
    await clock.advance(5_000);
    expect(a.calls.length).toBe(3);
    expect(b.calls.length).toBe(3);
  });

  test("halt stops everything and later subscribers never start polling", async () => {
    const clock = new FakeClock();
    const registry = new PollerRegistry(5, clock);
    const a = controlledFetcher<number>();
    registry.acquire("a", a.fetcher);
    registry.halt();
    expect(a.calls[0]!.signal.aborted).toBe(true);

    const b = controlledFetcher<number>();
    registry.acquire("b", b.fetcher);
    await clock.advance(60_000);
    expect(b.calls.length).toBe(0);
    expect(clock.pendingTimers).toBe(0);
  });
});
