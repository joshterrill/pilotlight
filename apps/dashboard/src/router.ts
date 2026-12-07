import type { Component } from "vue";
import { createMemoryHistory, createRouter, createWebHashHistory, type RouteLocationNormalized } from "vue-router";

export const NAV = [
  { name: "overview", label: "Overview", path: "/" },
  { name: "models", label: "Models", path: "/models" },
  { name: "jobs", label: "Jobs", path: "/jobs" },
  { name: "benchmarks", label: "Benchmarks", path: "/benchmarks" },
  { name: "logs", label: "Logs", path: "/logs" },
  { name: "workspaces", label: "Workspaces", path: "/workspaces" },
  { name: "settings", label: "Settings", path: "/settings" },
] as const;

export type PageName = (typeof NAV)[number]["name"];

/**
 * Hash history keeps every route on the single static `index.html`, so the bundle works behind any static
 * file server without rewrite rules.
 */
export function createLabRouter(pages: Record<PageName, Component>, memory = false) {
  return createRouter({
    history: memory ? createMemoryHistory() : createWebHashHistory(),
    routes: [
      ...NAV.map((item) => ({
        path: item.path,
        name: item.name,
        component: pages[item.name],
        props: (route: RouteLocationNormalized) =>
          item.name === "benchmarks" && typeof route.query.profile === "string" ? { initialProfile: route.query.profile } : {},
      })),
      { path: "/:pathMatch(.*)*", redirect: "/" },
    ],
  });
}
