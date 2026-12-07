import { createApp } from "vue";
import App from "./App.vue";
import { APP_CONTEXT, createAppContext } from "./app-context.ts";
import BenchmarksPage from "./pages/BenchmarksPage.vue";
import JobsPage from "./pages/JobsPage.vue";
import LogsPage from "./pages/LogsPage.vue";
import ModelsPage from "./pages/ModelsPage.vue";
import OverviewPage from "./pages/OverviewPage.vue";
import SettingsPage from "./pages/SettingsPage.vue";
import WorkspacesPage from "./pages/WorkspacesPage.vue";
import { createLabRouter } from "./router.ts";
import "./style.css";

const context = createAppContext({ prefersDark: window.matchMedia("(prefers-color-scheme: dark)").matches });
// Applied before the first paint so the stored theme does not flash.
document.documentElement.classList.toggle("dark", context.state.theme === "dark");
context.startClock();

const router = createLabRouter({
  overview: OverviewPage,
  models: ModelsPage,
  jobs: JobsPage,
  benchmarks: BenchmarksPage,
  logs: LogsPage,
  workspaces: WorkspacesPage,
  settings: SettingsPage,
});

createApp(App).provide(APP_CONTEXT, context).use(router).mount("#app");
