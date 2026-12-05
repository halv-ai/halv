import { expect, test, type Locator, type Page } from "@playwright/test";
import { taskRouteDismissalsStorageKey } from "../../src/taskBoard.ts";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import { openVisualState } from "./capture";
import { openWorkspaceTabs } from "./workspaceTabsProbe";

async function openTerminalDiffFixture(page: Page) {
  await openVisualState(page, "marketing-pro-dark");
  await page.getByRole("button", { name: "Close agent sessions" }).click();
  await page
    .getByRole("button", { name: /Agent conversation Release readiness audit/ })
    .first()
    .click();
  const dismissHint = page.getByRole("button", { name: "Dismiss Pro mode hint" });
  if (await dismissHint.isVisible()) await dismissHint.click();
  const surface = page.locator(".terminal-diff-surface-agent").first();
  await expect(surface.locator(".terminal-pane")).toHaveCount(1, {
    timeout: 15_000,
  });
  await expect(surface.locator(".terminal-pane")).toHaveAttribute(
    "data-terminal-scene-complete", "true",
  );
  // Opening the completed conversation acknowledges its yellow indicator.
  await expect(
    surface.locator(
      ".terminal-status-label .agent-session-status-dot-waiting_input",
    ),
  ).toBeHidden({ timeout: 5_000 });
  return surface;
}

async function expectRepositoryGroups(surface: Locator) {
  await expect(
    surface.getByRole("button", { name: /web 2 changed files/ }),
  ).toBeVisible();
  await expect(
    surface.getByRole("button", { name: /design-system 2 changed files/ }),
  ).toBeVisible();
}

test("diff rail collapsed", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);

  await expect(surface.getByRole("button", { name: "Open diff rail" })).toBeVisible();
  await expect(surface).toHaveScreenshot("diff-rail-collapsed.png");
});

test("task routing starts compact and can be opened and closed", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  const openButton = surface.getByRole("button", { name: "Open task routing" });
  await expect(openButton).toBeVisible();
  await expect(openButton).toHaveAttribute("aria-expanded", "false");
  await expect(openButton).toContainText(
    "1 Active · 2 Completed · 1 Failed · 1 Escalated",
  );
  await expect(openButton.locator("strong")).toHaveText("1");

  const surfaceBox = await surface.boundingBox();
  const terminalBox = await surface.locator(".terminal-panel-agent").boundingBox();
  const compactBox = await surface.getByRole("complementary", { name: "Task routing" }).boundingBox();
  expect(surfaceBox).not.toBeNull();
  expect(terminalBox).not.toBeNull();
  expect(compactBox).not.toBeNull();
  expect(compactBox!.width).toBeLessThanOrEqual(44);
  expect(terminalBox!.width / surfaceBox!.width).toBeGreaterThan(0.85);

  await openButton.click();
  const closeButton = surface.getByRole("button", { name: "Collapse task routing" });
  await expect(closeButton).toBeVisible();
  await expect(closeButton).toHaveAttribute("aria-expanded", "true");
  await expect(surface.getByText("Completed", { exact: true }).first()).toBeVisible();
  const dismissCompleted = surface.getByRole("button", {
    name: "Dismiss completed task Rename the settings header",
  });
  await expect(dismissCompleted).toBeVisible();
  await expect(surface).toHaveScreenshot("task-routing-open.png");

  await dismissCompleted.click();
  await expect(dismissCompleted).toBeHidden();
  await closeButton.click();
  await expect(openButton).toBeVisible();
});

test("task routing rail can dismiss when every visible task is finished", async ({
  page,
}) => {
  await page.goto("ux-audit.html?state=marketing-pro-dark", {
    waitUntil: "domcontentloaded",
  });
  await page.evaluate(
    ({ key, value }) => window.localStorage.setItem(key, value),
    {
      key: taskRouteDismissalsStorageKey("audit-marketing"),
      value: JSON.stringify({
        version: 1,
        routes: [
          {
            id: "route-3",
            updatedAt: "2026-09-21T10:09:12.000Z",
          },
        ],
      }),
    },
  );
  const surface = await openTerminalDiffFixture(page);
  const openButton = surface.getByRole("button", { name: "Open task routing" });
  await expect(openButton.locator("strong")).toHaveText("0");
  await openButton.click();

  const dismissAll = surface.getByRole("button", {
    name: "Close all",
  });
  await expect(dismissAll).toBeVisible();
  await dismissAll.click();
  await expect(
    surface.getByRole("complementary", { name: "Task routing" }),
  ).toBeHidden();
});

test("task routing closes finished tasks while running tasks stay first", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  await surface.getByRole("button", { name: "Open task routing" }).click();
  const board = surface.getByRole("complementary", { name: "Task routing" });
  await expect(board.locator(".task-board-row").first().getByText("Running", { exact: true })).toBeVisible();
  await expect(board.getByText(/Suggested route:/).first()).toBeVisible();
  await board.getByRole("button", { name: "Close all", exact: true }).click();
  await expect(board.locator(".task-board-row")).toHaveCount(1);
  await expect(board.getByText("Running", { exact: true })).toBeVisible();
  await expect(board.getByRole("button", { name: "Close all", exact: true })).toBeHidden();
  await expect(board.getByRole("button", { name: /Dismiss .* task/ })).toHaveCount(0);
});

test("diff rail expanded in unified mode", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  await surface.getByRole("button", { name: "Open diff rail" }).click();
  await expect(
    surface.getByText("src/release.ts", { exact: true }).first(),
  ).toBeVisible();
  await expectRepositoryGroups(surface);
  await expect(surface.getByRole("button", { name: "Unified" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await expect(surface).toHaveScreenshot("diff-rail-unified.png");
});

test("diff rail expanded in split mode", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  await surface.getByRole("button", { name: "Open diff rail" }).click();
  await expect(
    surface.getByText("src/release.ts", { exact: true }).first(),
  ).toBeVisible();
  await expectRepositoryGroups(surface);
  await surface.getByRole("button", { name: "Split" }).click();
  await expect(surface.getByRole("button", { name: "Split" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await expect(surface).toHaveScreenshot("diff-rail-split.png");
});

// The native app resolves the Git root of a new pane (git rev-parse) faster
// than it reads a dirty worktree (about 100 ms). With the rail already open,
// the first fetch starts with the pane's pending key, and the root arrives
// before the snapshot. The group must still leave "Loading changes".
// Gates, not delays, make this order: the root waits for the first fetch,
// and the snapshot waits until the rail published the resolved root.
test("an open rail loads changes when the pane root resolves during the fetch", async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      "halv.diffRail.v1",
      JSON.stringify({ version: 1, open: true, width: 520, viewMode: "unified" }),
    );
  });
  await page.goto("/ux-audit.html?scenario=normal&ghostty=off");
  const conversation = page
    .locator(".group button", { hasText: "Audit agent refactor" })
    .first();
  await conversation.waitFor({ timeout: 30_000 });
  await page.evaluate(async () => {
    const target = window as typeof window & { __diffRailOrder?: string[] };
    target.__diffRailOrder = [];
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = await import("/src/ipc.ts");
    // @ts-expect-error Served by the harness dev server.
    const { diffRailStore } = await import("/src/diffRail.ts");
    let fetchStarted!: () => void;
    const firstFetch = new Promise<void>((resolve) => {
      fetchStarted = resolve;
    });
    let rootReturned!: (root: string | null) => void;
    const resolvedRoot = new Promise<string | null>((resolve) => {
      rootReturned = resolve;
    });
    const normalize = (path: string) => path.replace(/\/+$/, "");
    const rootPublished = (root: string) =>
      new Promise<void>((resolve) => {
        const published = () =>
          diffRailStore
            .getSnapshot()
            .panes.some((pane: { gitRoots: string[] }) =>
              pane.gitRoots.includes(normalize(root)),
            );
        if (published()) {
          resolve();
          return;
        }
        const unsubscribe = diffRailStore.subscribe(() => {
          if (!published()) return;
          unsubscribe();
          resolve();
        });
      });
    const readRoot = ipc.project.gitRootForPath;
    ipc.project.gitRootForPath = async (args: { path: string }) => {
      await firstFetch;
      const root = await readRoot(args);
      target.__diffRailOrder!.push("root");
      rootReturned(root);
      return root;
    };
    const readSnapshot = ipc.project.reviewSnapshotForCwd;
    ipc.project.reviewSnapshotForCwd = async (args: { cwd: string }) => {
      target.__diffRailOrder!.push("fetch");
      fetchStarted();
      const root = await resolvedRoot;
      if (root) await rootPublished(root);
      const snapshot = await readSnapshot(args);
      target.__diffRailOrder!.push("snapshot");
      return snapshot;
    };
  });
  await conversation.click();
  const pro = page.getByRole("switch").first();
  if ((await pro.getAttribute("aria-checked")) === "true") await pro.click();
  await pro.click();
  await page.getByPlaceholder(/describe a task|message/i).first().fill("diff check");
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1, { timeout: 15_000 });

  // The order of the native race: fetch starts, root resolves, snapshot ends.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as typeof window & { __diffRailOrder?: string[] })
            .__diffRailOrder ?? [],
      ),
    )
    .toEqual(["fetch", "root", "snapshot"]);
  const rail = page.getByRole("complementary", { name: "Diff rail", exact: true });
  await expect(rail.getByText("Loading changes")).toHaveCount(0);
  await expect(rail.getByRole("button", { name: /halv \d+ changed files?/ })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Refresh diff" })).toBeEnabled();
});

// The window can be 900 px wide (its minimum). There, the collapsed rail
// must stay in the row beside the panes and the task board. It must not
// float over them.
async function expectRailBesideItsSiblings(rail: Locator) {
  await expect(rail).toHaveClass(/diff-rail-collapsed/);
  const overlaps = await rail.evaluate((node) => {
    const railBox = node.getBoundingClientRect();
    return Array.from(node.parentElement?.children ?? [])
      .filter((sibling) => sibling !== node)
      .filter((sibling) => {
        const box = sibling.getBoundingClientRect();
        return box.width > 0 && box.right > railBox.left + 0.5 && box.left < railBox.right;
      })
      .map((sibling) => sibling.className);
  });
  expect(overlaps).toEqual([]);
}

test("at 900 px the collapsed rail stays beside a tab body", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await openWorkspaceTabs(page);
  const body = page.locator('.conversation-mode-surface[data-active="true"]');
  const pane = body.locator(".terminal-pane[data-terminal-session-id]");
  await expect(pane).toHaveCount(1);
  const rail = body.getByRole("complementary", { name: "Diff rail", exact: true });
  await expectRailBesideItsSiblings(rail);
  const railBox = (await rail.boundingBox())!;
  const paneBox = (await pane.boundingBox())!;
  expect(paneBox.x + paneBox.width).toBeLessThanOrEqual(railBox.x + 0.5);
});

test("at 900 px the collapsed rail leaves the Account switched card whole", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  await openVisualState(page, "account-restart-dark");
  const card = page
    .locator(`.terminal-pane[data-terminal-session-id="${IDS.done}"]`)
    .getByRole("region", { name: "Account switched", exact: true });
  await expect(card).toBeVisible();
  const surface = page.locator(".terminal-diff-surface", { has: card });
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  await expectRailBesideItsSiblings(rail);
  const railBox = (await rail.boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(railBox.x + 0.5);
  // A click on the right edge of Restart reaches Restart.
  const restart = card.getByRole("button", { name: "Restart", exact: true });
  expect(
    await restart.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const top = document.elementFromPoint(box.right - 1, box.top + box.height / 2);
      return top === node || node.contains(top);
    }),
  ).toBe(true);
});
