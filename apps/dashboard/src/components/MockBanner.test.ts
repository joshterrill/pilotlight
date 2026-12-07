import { mount } from "../test/setup.ts";
import { expect, test } from "bun:test";

const { default: MockBanner } = await import("./MockBanner.vue");

test("shows a persistent, announced banner when the API reports mock data", () => {
  const wrapper = mount(MockBanner, { props: { mock: true } });
  expect(wrapper.text()).toContain("MOCK DATA — local development");
  expect(wrapper.find("[role='status']").exists()).toBe(true);
  expect(wrapper.find("button").exists()).toBe(false);
});

test("renders nothing for real data", async () => {
  const wrapper = mount(MockBanner, { props: { mock: false } });
  expect(wrapper.text()).toBe("");
  expect(wrapper.find("[role='status']").exists()).toBe(false);
  // Reactivity crosses the test harness and the compiled component (one Vue runtime, not two).
  await wrapper.setProps({ mock: true });
  expect(wrapper.find("[role='status']").exists()).toBe(true);
});
