import { defineConfig, mergeConfig } from "vite";
import baseConfig from "./vite.config";

// A production build of the visual QA harness for the performance budget.
// React and the app run their production code, as in the shipped app.
export default mergeConfig(
  baseConfig,
  defineConfig({
    build: {
      outDir: "test-results/perf-dist",
      emptyOutDir: true,
      rollupOptions: { input: { harness: "ux-audit.html" } },
      target: "chrome120",
      minify: "esbuild",
      sourcemap: false,
    },
    preview: { host: "127.0.0.1", strictPort: true },
  }),
);
