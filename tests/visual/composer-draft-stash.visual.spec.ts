import { expect, test, type Page } from "@playwright/test";

// #833: the composer sets a draft aside and brings it back later, per
// conversation, without touching send, queue or steer.
const HARNESS_URL = "/ux-audit.html?scenario=normal";
const STORAGE_KEY = "halv.composer.draftStash.v1";

// The harness can take a minute to start on a loaded machine.
test.describe.configure({ timeout: 180_000 });

type StashMap = Record<
  string,
  { id: string; text: string; mentions: string[]; stashedAt: number }[]
>;

async function openHarness(page: Page) {
  await page.goto(HARNESS_URL);
  await conversationRow(page, "Audit agent refactor").waitFor({ timeout: 90_000 });
}

function conversationRow(page: Page, title: string) {
  return page.locator(".group button", { hasText: title }).first();
}

function composer(page: Page) {
  return page.getByRole("textbox").last();
}

function stashButton(page: Page) {
  return page.getByRole("button", { name: "Stash draft", exact: true });
}

function stashedChip(page: Page) {
  return page.getByRole("button", { name: /^Stashed drafts: \d+$/ });
}

function stashList(page: Page) {
  return page.getByRole("region", { name: "Stashed drafts" });
}

function readStash(page: Page) {
  return page.evaluate(
    (key) => JSON.parse(window.localStorage.getItem(key) ?? "{}") as StashMap,
    STORAGE_KEY,
  );
}

test("a stashed draft comes back after a reload, and sending is unchanged", async ({
  page,
}) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();

  await expect(stashButton(page)).toBeDisabled();
  await composer(page).fill("First idea to keep for later");
  await stashButton(page).click();
  await expect(composer(page)).toHaveValue("");
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 1");

  // The shortcut stashes the draft too.
  await composer(page).fill("Second idea");
  await page.keyboard.press("Control+Shift+S");
  await expect(composer(page)).toHaveValue("");
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 2");

  // Another conversation has its own stash.
  await conversationRow(page, "Proxy restart investigation").click();
  await expect(stashedChip(page)).toHaveCount(0);
  await conversationRow(page, "Audit agent refactor").click();
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 2");

  await page.reload();
  await conversationRow(page, "Audit agent refactor").waitFor({ timeout: 90_000 });
  await conversationRow(page, "Audit agent refactor").click();
  await stashedChip(page).click();
  const list = stashList(page);
  await expect(list).toContainText("2 of 20 stashed");
  // The newest comes first.
  await expect(list.getByRole("listitem").first()).toContainText("Second idea");

  await list
    .getByRole("button", { name: "Delete stashed draft: Second idea" })
    .click();
  await expect(list.getByRole("listitem")).toHaveCount(1);

  await list
    .getByRole("button", { name: "Restore stashed draft: First idea to keep for later" })
    .click();
  await expect(composer(page)).toHaveValue("First idea to keep for later");
  await expect(stashedChip(page)).toHaveCount(0);
  expect(Object.keys(await readStash(page))).toHaveLength(0);

  // The restored draft sends like any other.
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(composer(page)).toHaveValue("");
  await expect(page.getByText("First idea to keep for later").first()).toBeVisible();
});

test("/stash keeps its text with its mentions, and restoring over text asks first", async ({
  page,
}) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();

  await composer(page).fill("/stash Check @{src/lib.rs} later");
  await composer(page).press("Enter");
  await expect(composer(page)).toHaveValue("");
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 1");
  const stored = Object.values(await readStash(page)).flat();
  expect(stored).toHaveLength(1);
  expect(stored[0]?.text).toBe("Check @{src/lib.rs} later");
  expect(stored[0]?.mentions).toEqual(["src/lib.rs"]);

  // An empty composer opens the list instead.
  await page.keyboard.press("Control+Shift+S");
  await expect(stashList(page)).toBeVisible();

  await composer(page).fill("Text I am writing now");
  await stashList(page)
    .getByRole("button", { name: "Restore stashed draft: Check @{src/lib.rs} later" })
    .click();
  await expect(stashList(page)).toContainText(
    "The composer has text. Stash it and restore this draft?",
  );
  await stashList(page).getByRole("button", { name: "Cancel" }).click();
  await expect(composer(page)).toHaveValue("Text I am writing now");

  await stashList(page)
    .getByRole("button", { name: "Restore stashed draft: Check @{src/lib.rs} later" })
    .click();
  await stashList(page).getByRole("button", { name: "Stash and restore" }).click();
  await expect(composer(page)).toHaveValue("Check @{src/lib.rs} later");
  // The text that was in the composer took the restored draft's place.
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 1");
  const after = Object.values(await readStash(page)).flat();
  expect(after.map((entry) => entry.text)).toEqual(["Text I am writing now"]);
});

test("a full stash keeps the draft and says why", async ({ page }) => {
  await openHarness(page);
  await conversationRow(page, "Audit agent refactor").click();
  await composer(page).fill("Seed");
  await stashButton(page).click();
  const [scope] = Object.keys(await readStash(page));
  expect(scope).toMatch(/^conversation:/);

  await page.evaluate(
    ([key, scopeName]) => {
      const list = Array.from({ length: 20 }, (_, index) => ({
        id: `seed-${index}`,
        text: `Stashed draft ${index + 1}`,
        mentions: [],
        stashedAt: 1_700_000_000_000 + index,
      }));
      window.localStorage.setItem(key, JSON.stringify({ [scopeName]: list }));
    },
    [STORAGE_KEY, scope as string] as const,
  );
  await page.reload();
  await conversationRow(page, "Audit agent refactor").waitFor({ timeout: 90_000 });
  await conversationRow(page, "Audit agent refactor").click();
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 20");

  await composer(page).fill("One draft too many");
  await stashButton(page).click();
  await expect(
    page.getByText("The stash holds 20 drafts. Delete one to stash another."),
  ).toBeVisible();
  await expect(composer(page)).toHaveValue("One draft too many");
  await expect(stashList(page)).toContainText("20 of 20 stashed");

  // /stash with text: the command's clear gives the text and its mention
  // back instead of losing them.
  await composer(page).fill("/stash Keep @{src/lib.rs} for later");
  await composer(page).press("Enter");
  await expect(
    page.getByText("The stash holds 20 drafts. Delete one to stash another."),
  ).toBeVisible();
  await expect(composer(page)).toHaveValue("Keep @{src/lib.rs} for later");
  await page.waitForTimeout(300);
  await expect(composer(page)).toHaveValue("Keep @{src/lib.rs} for later");
  const refused = Object.values(await readStash(page)).flat();
  expect(refused).toHaveLength(20);
  expect(refused.some((entry) => entry.text.startsWith("Keep"))).toBe(false);

  await stashList(page)
    .getByRole("button", { name: "Delete stashed draft: Stashed draft 1", exact: true })
    .click();
  await stashButton(page).click();
  await expect(composer(page)).toHaveValue("");
  await expect(stashedChip(page)).toHaveAccessibleName("Stashed drafts: 20");
  const [kept] = Object.values(await readStash(page)).flat();
  expect(kept?.text).toBe("Keep @{src/lib.rs} for later");
  expect(kept?.mentions).toEqual(["src/lib.rs"]);
});
