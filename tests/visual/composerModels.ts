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
