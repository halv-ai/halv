import { expect, test, type Page } from "@playwright/test";
import {
  composerCredentialProfiles,
  composerModelGroups,
  responseOptions,
  watchModelReads,
} from "./composerModels";

// A window focus starts the agent refresh. Before, one focus ran the lane
// options and the CLI probes twice. These commands blocked the app main
// thread, which also delivers the keys. The spec counts the calls that the
// focus handler starts synchronously, so the 5-second status poll cannot add
// a call.
test("a window focus runs each refresh command once", async ({ page }) => {
  await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
  await expect(
    page.locator('.terminal-pane[data-terminal-scene-complete="true"]').first(),
  ).toBeVisible({ timeout: 30_000 });

  const counts = await page.evaluate(async () => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    const watched: Record<string, string[]> = {
      agent: ["sessionLaneOptions", "sessionProbe"],
      auth: ["status", "credentialStatus", "anthropicStatus"],
      chat: ["listModels"],
      sidecar: ["status"],
      storage: ["listCredentialProfiles"],
    };
    const counts: Record<string, number> = {};
    let counting = true;
    for (const [group, methods] of Object.entries(watched)) {
      for (const method of methods) {
        const original = ipc[group][method];
        ipc[group][method] = (...args: unknown[]) => {
          const name = `${group}.${method}`;
          if (counting) counts[name] = (counts[name] ?? 0) + 1;
          return original(...args);
        };
      }
    }
    window.dispatchEvent(new Event("focus"));
    counting = false;
    return counts;
  });

  expect(counts).toEqual({
    "agent.sessionLaneOptions": 1,
    "agent.sessionProbe": 1,
    "auth.anthropicStatus": 1,
    "auth.credentialStatus": 1,
    "auth.status": 1,
    "chat.listModels": 1,
    "sidecar.status": 1,
    "storage.listCredentialProfiles": 1,
  });
});

// Two model reads can end out of order: a focus read that started first
// can end after a newer read. Only the newest read may write the models.
test("an older model read that ends last does not bring back the old list", async ({ page }) => {
  await page.goto("/ux-audit.html?state=orca-import-failed");
  // A cold dev server can take a while to serve the first page.
  await expect(responseOptions(page)).toBeVisible({ timeout: 30_000 });
  expect(await composerModelIds(page)).toContain("gpt-5.6-luna");

  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const listModels = ipc.chat.listModels;
    const harness = window as Window & {
      __releaseOldRead?: () => void;
      __newerReadDone?: boolean;
    };
    let calls = 0;
    ipc.chat.listModels = async (...args: unknown[]) => {
      calls += 1;
      const call = calls;
      const rows: { id: string }[] = await listModels(...args);
      if (call > 1) {
        harness.__newerReadDone = true;
        return rows;
      }
      // The first read has the old list, without gpt-5.6-luna, and ends
      // only when the test lets it.
      await new Promise<void>((resolve) => {
        harness.__releaseOldRead = resolve;
      });
      return rows.filter((row) => row.id !== "gpt-5.6-luna");
    };
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  // The newer read ends first and writes the list.
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as Window & { __newerReadDone?: boolean }).__newerReadDone,
      ),
    )
    .toBe(true);
  await expect.poll(() => composerModelIds(page)).toContain("gpt-5.6-luna");
  const released = await page.evaluate(() => {
    const release = (window as Window & { __releaseOldRead?: () => void }).__releaseOldRead;
    release?.();
    return Boolean(release);
  });
  expect(released).toBe(true);
  // Let the old read end and React render.
  await page.evaluate(
    () => new Promise((resolve) => window.setTimeout(resolve, 300)),
  );
  expect(await composerModelIds(page)).toContain("gpt-5.6-luna");
});

// A failed profile read is not an empty list. The focus read keeps the
// last profiles, and the composer keeps its profile menu.
test("a focus read with a failed profile read keeps the last profiles", async ({ page }) => {
  await page.goto("/ux-audit.html?state=orca-import-failed");
  // A cold dev server can take a while to serve the first page.
  await expect(responseOptions(page)).toBeVisible({ timeout: 30_000 });
  expect(await composerCredentialProfiles(page)).toContain("API work key");
  const watch = await watchModelReads(page);

  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const harness = window as Window & { __profileReadFailed?: boolean };
    const listCredentialProfiles = ipc.storage.listCredentialProfiles;
    ipc.storage.listCredentialProfiles = async (...args: unknown[]) => {
      if (harness.__profileReadFailed) return listCredentialProfiles(...args);
      harness.__profileReadFailed = true;
      throw new Error("profile read failed");
    };
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => watch.modelReads()).toBe(1);
  // Let the focus read end and React render.
  await page.evaluate(
    () => new Promise((resolve) => window.setTimeout(resolve, 300)),
  );
  expect(
    await page.evaluate(
      () => (window as Window & { __profileReadFailed?: boolean }).__profileReadFailed,
    ),
  ).toBe(true);
  expect(await composerCredentialProfiles(page)).toContain("API work key");
});

async function composerModelIds(page: Page) {
  return (await composerModelGroups(page)).flatMap((group) => group.models);
}
