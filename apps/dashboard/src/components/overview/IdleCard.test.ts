import { makeContext, mountWith } from "../../test/harness.ts";
import { describe, expect, test } from "bun:test";
import { statusRunningIdle, statusStopped } from "../../test/fixtures.ts";

const { default: IdleCard } = await import("./IdleCard.vue");

describe("idle card", () => {
  test("shows the 900 second policy and counts down locally from the server value", async () => {
    const { ctx, clock, calls } = makeContext();
    const wrapper = mountWith(IdleCard, ctx, { props: { status: statusRunningIdle(), receivedAt: clock.nowMs } });
    expect(wrapper.text()).toContain("900 seconds");
    expect(wrapper.get("[data-testid='idle-countdown']").text()).toBe("10m 00s");

    ctx.nowMs.value = clock.nowMs + 75_000;
    await wrapper.vm.$nextTick();
    expect(wrapper.get("[data-testid='idle-countdown']").text()).toBe("8m 45s");
    expect(calls.length).toBe(0);
  });

  test("snaps to a new observation", async () => {
    const { ctx, clock } = makeContext();
    const wrapper = mountWith(IdleCard, ctx, { props: { status: statusRunningIdle(), receivedAt: clock.nowMs } });
    ctx.nowMs.value = clock.nowMs + 300_000;
    await wrapper.vm.$nextTick();
    expect(wrapper.get("[data-testid='idle-countdown']").text()).toBe("5m 00s");

    const next = statusRunningIdle();
    next.idle.remaining_seconds = 900;
    await wrapper.setProps({ status: next, receivedAt: clock.nowMs + 300_000 });
    expect(wrapper.get("[data-testid='idle-countdown']").text()).toBe("15m 00s");
  });

  test("reaching zero sends no request and no mutation", async () => {
    const { ctx, clock, calls } = makeContext();
    const wrapper = mountWith(IdleCard, ctx, { props: { status: statusRunningIdle(), receivedAt: clock.nowMs } });
    ctx.nowMs.value = clock.nowMs + 3_600_000;
    await wrapper.vm.$nextTick();
    await clock.advance(60_000);
    expect(wrapper.get("[data-testid='idle-countdown']").text()).toBe("0s");
    expect(wrapper.text()).toContain("GPU decides");
    expect(calls.length).toBe(0);
    expect(wrapper.find("button").exists()).toBe(false);
  });

  test("a stale observation is flagged instead of silently counting down as if current", () => {
    const { ctx, clock } = makeContext();
    const fresh = mountWith(IdleCard, ctx, { props: { status: statusRunningIdle(), receivedAt: clock.nowMs } });
    expect(fresh.find("[data-testid='idle-stale']").exists()).toBe(false);

    const stale = mountWith(IdleCard, ctx, { props: { status: statusRunningIdle(), receivedAt: clock.nowMs, stale: true } });
    expect(stale.get("[data-testid='idle-stale']").text()).toContain("last observation");
  });

  test("shows the reason instead of a countdown while work holds the GPU", () => {
    const { ctx, clock } = makeContext();
    const status = statusRunningIdle({ active_requests: 1, queued_requests: 2 });
    status.idle = { ...status.idle, remaining_seconds: null, reason: "active_inference" };
    const wrapper = mountWith(IdleCard, ctx, { props: { status, receivedAt: clock.nowMs } });
    expect(wrapper.find("[data-testid='idle-countdown']").exists()).toBe(false);
    expect(wrapper.get("[data-testid='idle-reason']").text()).toBe("active inference");
    expect(wrapper.text()).toContain("1 active");
    expect(wrapper.text()).toContain("2 queued");
  });

  test("when stopped there is no countdown, only the last stop reason and time", () => {
    const { ctx, clock } = makeContext();
    const wrapper = mountWith(IdleCard, ctx, { props: { status: statusStopped(), receivedAt: clock.nowMs } });
    expect(wrapper.find("[data-testid='idle-countdown']").exists()).toBe(false);
    expect(wrapper.get("[data-testid='idle-reason']").text()).toBe("instance stopped");
    const lastStop = wrapper.get("[data-testid='last-stop']").text();
    expect(lastStop).toContain("idle timeout");
    expect(lastStop).toContain("2026-12-06 19:57:00 UTC");
  });
});
