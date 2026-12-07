import { flush, makeContext, mountWith } from "../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { controlledFetcher } from "../test/fake-clock.ts";

const { default: RefreshControl } = await import("./RefreshControl.vue");

describe("refresh control", () => {
  test("offers exactly 5, 15, 30 and 60 seconds with 15 selected by default", () => {
    const { ctx } = makeContext();
    const wrapper = mountWith(RefreshControl, ctx, { props: { receivedAt: null, stale: false } });
    const select = wrapper.get("[data-testid='refresh-interval']");
    expect(wrapper.findAll("[data-testid='refresh-interval'] option").map((o) => o.attributes("value"))).toEqual(["5", "15", "30", "60"]);
    expect((select.element as HTMLSelectElement).value).toBe("15");
    expect(select.attributes("aria-label")).toBeTruthy();
  });

  test("changing the interval persists it and re-times every active poller", async () => {
    const { ctx, clock, storage } = makeContext();
    const { fetcher, calls } = controlledFetcher<number>();
    ctx.pollers.acquire("status", fetcher);
    calls[0]!.resolve(1);
    await flush();

    const wrapper = mountWith(RefreshControl, ctx, { props: { receivedAt: null, stale: false } });
    await wrapper.get("[data-testid='refresh-interval']").setValue("5");
    expect(storage["lab.refreshSeconds"]).toBe("5");
    expect(ctx.state.refreshSeconds).toBe(5);
    expect(calls.length).toBe(2);
    calls[1]!.resolve(2);
    await flush();
    expect(clock.pendingTimers).toBe(1);
    await clock.advance(5_000);
    expect(calls.length).toBe(3);
  });

  test("the stored interval is restored after a reload", () => {
    const first = makeContext();
    first.ctx.setRefreshSeconds(60);
    const reloaded = makeContext(undefined, first.storage);
    const wrapper = mountWith(RefreshControl, reloaded.ctx, { props: { receivedAt: null, stale: false } });
    expect((wrapper.get("[data-testid='refresh-interval']").element as HTMLSelectElement).value).toBe("60");
    expect(reloaded.ctx.pollers.intervalSeconds).toBe(60);
  });

  test("manual refresh polls every active resource once, without stacking", async () => {
    const { ctx } = makeContext();
    const { fetcher, calls } = controlledFetcher<number>();
    ctx.pollers.acquire("status", fetcher);
    calls[0]!.resolve(1);
    await flush();

    const wrapper = mountWith(RefreshControl, ctx, { props: { receivedAt: null, stale: false } });
    await wrapper.get("[data-testid='refresh-now']").trigger("click");
    await wrapper.get("[data-testid='refresh-now']").trigger("click");
    expect(calls.length).toBe(2);
  });

  test("shows the last successful update and a stale marker", () => {
    const { ctx } = makeContext();
    const at = Date.parse("2026-12-06T20:00:00Z");
    const wrapper = mountWith(RefreshControl, ctx, { props: { receivedAt: at, stale: true } });
    expect(wrapper.get("[data-testid='last-updated']").text()).toContain("2026-12-06 20:00:00 UTC");
    expect(wrapper.get("[data-testid='stale-badge']").text()).toContain("Stale");

    const fresh = mountWith(RefreshControl, ctx, { props: { receivedAt: at, stale: false } });
    expect(fresh.find("[data-testid='stale-badge']").exists()).toBe(false);
  });
});
