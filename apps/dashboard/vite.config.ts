import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite";

const controlPlane = "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [vue(), tailwindcss()],
  build: { outDir: "dist", sourcemap: false, target: "es2022", assetsInlineLimit: 0 },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api": controlPlane, "/__mock": controlPlane },
  },
});
