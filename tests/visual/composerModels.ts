import { expect, type Page } from "@playwright/test";

/** The composer model of the current view, as its Response options label. */
export function responseOptions(page: Page) {
  return page.getByRole("button", { name: /^Response options: / });
}

/**
 * The option groups of the composer Model menu, as "group: id,id".
 *
 * The menu opens with the keyboard. Why: the composer grows a hint line on
 * pointerdown, so a mouse click can end outside the button.
 */
export async function composerModelGroups(page: Page) {
  const button = responseOptions(page);
  await button.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("dialog", { name: "Response options", exact: true });
  await expect(menu).toBeVisible();
  const groups = await menu.locator("select").first().evaluate((select) =>
    [...select.querySelectorAll("optgroup")].map((group) => ({
      label: group.label,
      models: [...group.querySelectorAll("option")].map((option) => option.value),
    })),
  );
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  return groups;
}

export async function claudeModelsInComposer(page: Page) {
  return (await composerModelGroups(page)).some((group) => group.label === "Claude");
}

/**
 * Counts the window focus events, the model list reads and the lane reads
 * from now on.
 * A focus refresh also reloads the models, so a test of another path must
 * see no focus event.
 */
export async function watchModelReads(page: Page) {
  await page.evaluate(async () => {
    const watched = window as Window & {
      __focusEvents?: number;
      __modelReads?: number;
      __laneReads?: number;
    };
    watched.__focusEvents = 0;
    watched.__modelReads = 0;
    watched.__laneReads = 0;
    window.addEventListener("focus", () => {
      watched.__focusEvents = (watched.__focusEvents ?? 0) + 1;
    });
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const listModels = ipc.chat.listModels;
    ipc.chat.listModels = (...args: unknown[]) => {
      watched.__modelReads = (watched.__modelReads ?? 0) + 1;
      return listModels(...args);
    };
    const laneOptions = ipc.agent.sessionLaneOptions;
    ipc.agent.sessionLaneOptions = (...args: unknown[]) => {
      watched.__laneReads = (watched.__laneReads ?? 0) + 1;
      return laneOptions(...args);
    };
  });
  return {
    focusEvents: () =>
      page.evaluate(() => (window as Window & { __focusEvents?: number }).__focusEvents ?? 0),
    modelReads: () =>
      page.evaluate(() => (window as Window & { __modelReads?: number }).__modelReads ?? 0),
    laneReads: () =>
      page.evaluate(() => (window as Window & { __laneReads?: number }).__laneReads ?? 0),
  };
}

/** The names in the composer credential profile menu, without the no-pin row. */
export async function composerCredentialProfiles(page: Page) {
  const button = responseOptions(page);
  await button.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("dialog", { name: "Response options", exact: true });
  await expect(menu).toBeVisible();
  const names = await menu.locator("select").nth(1).evaluate((select) =>
    [...(select as HTMLSelectElement).options].map((option) => option.text),
  );
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  return names.filter((name) => name !== "Default (no pin)");
}

/** True when the app lane store has the Claude subscription signed in. */
export function claudeLaneSignedIn(page: Page) {
  return page.evaluate(async () => {
    const modulePath = "/src/agentSessions.ts";
    const { agentSessionStore } = await import(modulePath);
    const claude = (
      agentSessionStore.getSnapshot().laneOptions as {
        agentKind: string;
        lanes: { kind: string; loggedIn: boolean | null }[];
      }[]
    ).find((agent) => agent.agentKind === "claude");
    return claude?.lanes.find((lane) => lane.kind === "claudeSubscription")?.loggedIn ?? null;
  });
}

/** Where "Continue in terminal" opens: it tells if the app saw Ghostty in
 *  the probe. The menu of the header can stay closed. */
export function continueInTerminalTitle(page: Page) {
  return page.locator("[data-continue-in-terminal]").first().getAttribute("title");
}

/**
 * Holds the next read of the lanes, the CLI probe and the credential
 * profiles. The held calls give an older state: Claude Code signed out, no
 * Ghostty, and the OpenAI profile named "Stale work key". Later calls pass.
 *
 * Each call keeps its own `held` flag before the first await. Why: a
 * shared flag read after the await has the value of a later call.
 */
export async function holdNextAgentAccountsRead(page: Page) {
  await page.evaluate(async () => {
    const modulePath = "/src/ipc.ts";
    const { ipc } = await import(modulePath);
    const harness = window as Window & {
      __heldAgentReads?: number;
      __releaseAgentReads?: () => void;
    };
    harness.__heldAgentReads = 0;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    harness.__releaseAgentReads = release;
    type Fn = (...args: unknown[]) => Promise<unknown>;
    function holdOnce(target: Record<string, Fn>, key: string, older: (value: unknown) => unknown) {
      const original = target[key];
      let armed = true;
      target[key] = async (...args: unknown[]) => {
        const held = armed;
        armed = false;
        const value = await original(...args);
        if (!held) return value;
        harness.__heldAgentReads = (harness.__heldAgentReads ?? 0) + 1;
        await released;
        return older(value);
      };
    }
    holdOnce(ipc.agent, "sessionLaneOptions", (value) =>
      (value as { agentKind: string; lanes: { kind: string; loggedIn: boolean | null }[] }[]).map(
        (agent) => ({
          ...agent,
          lanes: agent.lanes.map((lane) =>
            lane.kind === "claudeSubscription" ? { ...lane, loggedIn: false } : lane,
          ),
        }),
      ),
    );
    holdOnce(ipc.agent, "sessionProbe", (value) => ({
      ...(value as object),
      ghostty: { found: false, version: null, applescriptReady: false },
    }));
    holdOnce(ipc.storage, "listCredentialProfiles", (value) =>
      (value as { name: string }[]).map((profile) =>
        profile.name === "API work key" ? { ...profile, name: "Stale work key" } : profile,
      ),
    );
  });
  return {
    held: () =>
      page.evaluate(() => (window as Window & { __heldAgentReads?: number }).__heldAgentReads ?? 0),
    release: () =>
      page.evaluate(() => {
        (window as Window & { __releaseAgentReads?: () => void }).__releaseAgentReads?.();
      }),
  };
}
