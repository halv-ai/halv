import { sep } from "node:path";
import { defineConfig } from "@playwright/test";
import { probeVisualServer, visualPort, visualServerHint } from "./tests/visual/server.ts";

const root = import.meta.dirname.split(sep).join("/");
const port = visualPort(root, process.env);
const baseURL = `http://127.0.0.1:${port}`;
const url = `${baseURL}/ux-audit.html`;
const server = await probeVisualServer(url, root);
// Playwright's own error only says the port is in use.
const hint = visualServerHint(server, port, root);
if (hint) console.error(hint);

export default defineConfig({
  testDir: "./tests/visual",
  testMatch: "**/*.visual.spec.ts",
  outputDir: "test-results/playwright",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: "line",
  snapshotPathTemplate: "{testDir}/__screenshots__/{arg}{ext}",
  expect: {
    // The default 5 s fails on a loaded machine, before the page misbehaves.
    timeout: 20_000,
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      scale: "device",
    },
  },
  use: {
    baseURL,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
    contextOptions: {
      reducedMotion: "reduce",
    },
    colorScheme: "dark",
    locale: "en-US",
    timezoneId: "UTC",
    trace: "retain-on-failure",
    video: "off",
  },
  webServer: {
    command: `node_modules/.bin/vite --host 127.0.0.1 --port ${port} --strictPort`,
    url,
    reuseExistingServer: !process.env.CI && server === "ours",
    timeout: 120_000,
  },
});
