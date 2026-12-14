import { defineConfig } from "@playwright/test";
import visualConfig from "./playwright.config";

const port = Number(process.env.HALV_PERF_PORT ?? 1494);
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  ...visualConfig,
  testDir: "./tests/perf",
  testMatch: "**/*.perf.spec.ts",
  outputDir: "test-results/perf",
  timeout: 180_000,
  use: {
    ...visualConfig.use,
    baseURL,
    browserName: "chromium",
    deviceScaleFactor: 1,
  },
  // Measure a production build: the dev server's unbundled modules and
  // React's development checks would dominate the numbers.
  webServer: {
    command: `pnpm exec vite build --config vite.perf.config.ts --logLevel warn && pnpm exec vite preview --config vite.perf.config.ts --port ${port}`,
    url: `${baseURL}/ux-audit.html`,
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
