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

for (const trigger of ["window focus", "Orca wallet-changed"] as const) {
  test(`startup keeps the newer catalog from ${trigger} when preferences arrive last`, async ({ page }) => {
    const startup = await openStartup(page, { holdPreferences: true });
    const watch = await watchModelReads(page);
    const isFocus = trigger === "window focus";
    if (isFocus) {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    } else {
      // The native retry notifies the app through the wallet, not through
      // a focus refresh or an import button in the app.
      await page.evaluate(async () => {
        const harness = window as Window & {
          __TAURI_INTERNALS__?: { invoke: (command: string, args: object) => Promise<unknown> };
        };
        await harness.__TAURI_INTERNALS__!.invoke("wallet_orca_import", {});
      });
    }

    const readCatalog = async () => {
      const groups = await composerModelGroups(page);
      const modelIds = groups.flatMap((group) => group.models);
      return {
        refreshed: isFocus
          ? modelIds.includes(REFRESH_MODEL)
          : groups.some((group) => group.label === "Claude" && group.models.length > 0),
        stale: modelIds.includes(STARTUP_ONLY_MODEL),
      };
    };
    const newerCatalog = { refreshed: true, stale: false };
    await expect(responseOptions(page)).toBeVisible();
    await expect.poll(readCatalog).toEqual(newerCatalog);
    expect(await watch.modelReads()).toBeGreaterThan(0);
    await expect(restoredMessage(page)).toHaveCount(0);

    await startup.releasePreferences();
    await expectRestoredConversation(page);
    const catalogAfterRestore = await readCatalog();
    await expectHydratedDraftDefaults(page);
    expect(await watch.focusEvents()).toBe(isFocus ? 1 : 0);
    expect(
      catalogAfterRestore,
      "Restoring the chat after preferences arrive must not bring back the startup catalog",
    ).toEqual(newerCatalog);
  });
}

test("startup without a refresh publishes its catalog and restores the saved chat", async ({ page }) => {
  await openStartup(page, { holdPreferences: false });
  await expectRestoredConversation(page);
  expect(await composerModelIds(page)).toContain(STARTUP_ONLY_MODEL);
  await expectHydratedDraftDefaults(page);
});

const STARTUP_ONLY_MODEL = "startup-only-model";
const REFRESH_MODEL = "gpt-5.6-sol";

type StartupWindow = Window & {
  __installStartupProbe?: () => Promise<void>;
  __startupProbe?: {
    catalogRead: boolean;
    preferencesHeld: boolean;
    releasePreferences: () => void;
  };
};

async function openStartup(page: Page, { holdPreferences }: { holdPreferences: boolean }) {
  await page.addInitScript(({ holdPreferences, startupOnlyModel, refreshModel }) => {
    const harness = window as StartupWindow;
    harness.__installStartupProbe = async () => {
      const modulePath = "/src/ipc.ts";
      const { ipc }: typeof import("../../src/ipc") = await import(modulePath);
      window.localStorage.setItem("halv.workspace.last-active-conversation.v1", "audit-markdown");

      let releasePreferences!: () => void;
      const released = new Promise<void>((resolve) => { releasePreferences = resolve; });
      const startup = { catalogRead: false, preferencesHeld: false, releasePreferences };
      harness.__startupProbe = startup;

      const listModels = ipc.chat.listModels;
      let modelReads = 0;
      ipc.chat.listModels = async () => {
        const call = ++modelReads;
        const models = await listModels();
        if (call !== 1) return models;
        startup.catalogRead = true;
        // Replace one row so neither a later read nor the fallback catalog
        // can look like the startup catalog.
        return models.map((model) => model.id === refreshModel
          ? { ...model, id: startupOnlyModel, label: startupOnlyModel }
          : model);
      };

      const getPreferences = ipc.preferences.get;
      let firstStartupPreferences = true;
      ipc.preferences.get = async () => {
        const startupRead = modelReads === 1 && firstStartupPreferences;
        if (startupRead) firstStartupPreferences = false;
        const preferences = await getPreferences();
        if (!startupRead) return preferences;
        if (holdPreferences) {
          startup.preferencesHeld = true;
          await released;
        }
        return { ...preferences, defaultModel: "gpt-5.6-luna", defaultEffort: "high", showDotShortcut: true };
      };
    };
  }, { holdPreferences, startupOnlyModel: STARTUP_ONLY_MODEL, refreshModel: REFRESH_MODEL });

  // The app uses the harness IPC transport, not window.invoke. Install the
  // wrappers after that transport exists and before the real app mounts.
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({
      response,
      body: body.replace(install, `${install}\n  await window.__installStartupProbe();`),
    });
  });
  await page.goto("/ux-audit.html?state=orca-import-failed");
  if (holdPreferences) {
    await page.waitForFunction(() => {
      const probe = (window as StartupWindow).__startupProbe;
      return probe?.catalogRead && probe.preferencesHeld;
    });
  }
  return {
    releasePreferences: () => page.evaluate(() => {
      (window as StartupWindow).__startupProbe!.releasePreferences();
    }),
  };
}

function restoredMessage(page: Page) {
  return page.getByText("Show me a concise Vite multi-page entry example.", { exact: true });
}

async function expectRestoredConversation(page: Page) {
  // Seeing the saved transcript and the shortcut proves startup did not
  // skip the rest of hydration when it discarded the old catalog.
  await expect(restoredMessage(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Open Dot", exact: true })).toBeVisible();
}

async function expectHydratedDraftDefaults(page: Page) {
  await page.getByRole("button", { name: "New chat", exact: true }).first().click();
  await expect(responseOptions(page)).toHaveAccessibleName(/^Response options: gpt-5\.6-luna .*high/i);
}

async function composerModelIds(page: Page) {
  return (await composerModelGroups(page)).flatMap((group) => group.models);
}
