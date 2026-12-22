import { continueInTerminal } from "./continueInTerminal";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { taskRouteDismissalsStorageKey } from "../../src/taskBoard.ts";
import { AGENT_STATUS_SESSION_IDS as IDS } from "../../src/harness/agent-status.ts";
import type { ProjectShipStatus, WorkspaceStatus } from "../../src/types.ts";
import type {
  ProjectCommitArgs,
  ProjectPathArgs,
  ProjectReviewSnapshotForCwdArgs,
  ProjectWorkspaceIdArgs,
} from "../../src/ipc.ts";
import { openVisualState } from "./capture";
import { openWorkspaceTabs } from "./workspaceTabsProbe";

async function openTerminalDiffFixture(
  page: Page,
  theme: "dark" | "light" = "dark",
) {
  await openVisualState(page, `marketing-pro-${theme}`);
  await page.getByRole("button", { name: "Close agent sessions" }).click();
  await page
    .getByRole("button", { name: /Agent conversation Release readiness audit/ })
    .first()
    .click();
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
    surface.getByRole("button", { name: "web · 2 changed files" }),
  ).toBeVisible();
  await expect(
    surface.getByRole("button", { name: "design-system · 2 changed files" }),
  ).toBeVisible();
}

test("diff rail collapsed", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);

  await expect(surface.getByRole("button", { name: "Open diff rail" })).toBeVisible();
  await expect(surface).toHaveScreenshot("diff-rail-collapsed.png");
});

test("the collapsed rail keeps its label vertical when the browser forces horizontal buttons", async ({
  page,
}) => {
  const surface = await openTerminalDiffFixture(page);
  // The browser style sheet of WebKitGTK has this rule.
  await page.addStyleTag({ content: "button { writing-mode: horizontal-tb !important; }" });

  const button = surface.getByRole("button", { name: "Open diff rail" });
  const rail = (await button.boundingBox())!;
  for (const text of ["◧", "DIFF"]) {
    const box = (await button.getByText(text, { exact: true }).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(rail.x);
    expect(box.x + box.width).toBeLessThanOrEqual(rail.x + rail.width);
    if (text === "DIFF") expect(box.height).toBeGreaterThan(box.width);
  }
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

async function openDiffRail(page: Page, theme: "dark" | "light" = "dark") {
  const surface = await openTerminalDiffFixture(page, theme);
  await surface.getByRole("button", { name: "Open diff rail" }).click();
  await expect(
    surface.getByText("src/release.ts", { exact: true }).first(),
  ).toBeVisible();
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  return { surface, rail };
}

function contrastRatio(foreground: string, background: string) {
  const channels = (value: string) =>
    (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number);
  const luminance = (value: string) => {
    const [red, green, blue] = channels(value).map((channel) => {
      const unit = channel / 255;
      return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [light, dark] = [luminance(foreground), luminance(background)].sort(
    (left, right) => right - left,
  );
  return (light + 0.05) / (dark + 0.05);
}

async function expectReadablePlaceholder(field: Locator) {
  const colors = await field.evaluate((node) => ({
    placeholder: getComputedStyle(node, "::placeholder").color,
    fill: getComputedStyle(node).backgroundColor,
  }));
  expect(
    contrastRatio(colors.placeholder, colors.fill),
    await field.getAttribute("aria-label") ?? "",
  ).toBeGreaterThanOrEqual(4.5);
}

// Direction A of #128 at the two window sizes that QA checks.
for (const theme of ["light", "dark"] as const) {
  for (const [width, height] of [
    [1200, 800],
    [900, 640],
  ] as const) {
    test(`diff rail A ${theme} ${width}x${height}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const { surface, rail } = await openDiffRail(page, theme);
      const railBox = (await rail.boundingBox())!;
      // 520 px at 1200; 440 px under 1000 px.
      expect(Math.round(railBox.width)).toBe(width < 1000 ? 440 : 520);
      // The agent pane stays visible beside the rail.
      const pane = surface.locator(".terminal-panel-agent");
      const paneBox = (await pane.boundingBox())!;
      expect(paneBox.width).toBeGreaterThan(120);
      expect(paneBox.x + paneBox.width).toBeLessThanOrEqual(railBox.x + 0.5);
      await expect(page).toHaveScreenshot(
        `diff-rail-a-${theme}-${width}x${height}.png`,
      );
    });
  }
}

test("the rail header has one icon button style with names and tooltips", async ({
  page,
}) => {
  const { rail } = await openDiffRail(page);
  const buttons = rail.locator(".diff-rail-header-actions button");
  await expect(buttons).toHaveCount(4);
  for (const button of await buttons.all()) {
    await expect(button).toHaveClass(/diff-rail-icon-button/);
    await expect(button).toHaveAttribute("data-tip", /\S/);
    expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(24);
  }
  await expect(rail.getByRole("button", { name: "Collapse all" })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Refresh diff" })).toBeEnabled();
  const close = rail.getByRole("button", { name: "Close diff rail" });
  await expect(close).toHaveAttribute("data-tip", /^Close diff rail {2}\S+B$/);
  const pin = rail.getByRole("button", { name: "Pin this diff" });
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await expect(pin).toHaveAttribute("data-tip", "Pin this diff");
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");
  await expect(pin).toHaveAttribute("data-tip", "Follow the active pane");
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "false");
  await rail.getByRole("button", { name: "Collapse all" }).click();
  await expect(rail.getByRole("button", { name: "Expand all" })).toBeVisible();
  await expect(rail.locator(".diff-unified-lines")).toHaveCount(0);
  await rail.getByRole("button", { name: "Expand all" }).click();
  await expect(rail.locator(".diff-unified-lines")).toHaveCount(4);
});

test("a repository segment filters the files; only All shows repository headers", async ({
  page,
}) => {
  const { surface, rail } = await openDiffRail(page);
  const segments = rail.getByRole("group", { name: "Repository" });
  await expect(segments.getByRole("button")).toHaveText(["All", "web2", "design-system2"]);
  await expect(segments.getByRole("button", { name: "All" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expectRepositoryGroups(surface);
  await expect(rail.locator(".diff-file-header")).toHaveCount(4);

  await segments.getByRole("button", { name: "design-system 2" }).click();
  await expect(
    segments.getByRole("button", { name: "design-system 2" }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(rail.locator(".diff-repository-header")).toHaveCount(0);
  await expect(rail.locator(".diff-file-header")).toHaveCount(2);

  await segments.getByRole("button", { name: "All" }).click();
  await expectRepositoryGroups(surface);
  await expect(rail.locator(".diff-file-header")).toHaveCount(4);
});

test("following the active pane clears a filter for a different repository", async ({ page }) => {
  const { surface, rail } = await openDiffRail(page);
  const segments = rail.getByRole("group", { name: "Repository" });
  const designSystem = segments.getByRole("button", { name: "design-system 2" });
  await designSystem.click();
  await expect(designSystem).toHaveAttribute("aria-pressed", "true");
  const pin = rail.getByRole("button", { name: "Pin this diff" });
  await pin.click();

  // Publish the same activation event that the terminal pane sends to the rail.
  await page.evaluate(async () => {
    // @ts-expect-error Served by the harness dev server.
    const { diffRailStore } = await import("/src/diffRail.ts");
    const { activeSessionId } = diffRailStore.getSnapshot().selection;
    if (!activeSessionId) throw new Error("Fixture has no active pane");
    diffRailStore.setActivePane(activeSessionId);
  });
  await expect(designSystem).toHaveAttribute("aria-pressed", "true");
  await pin.click();
  await expect(segments.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
  await expectRepositoryGroups(surface);
});

test("the scope select lists the six scopes beside Unified, Split and the path filter", async ({
  page,
}) => {
  const { rail } = await openDiffRail(page);
  const scope = rail.getByRole("combobox", { name: "Diff scope" });
  await expect(scope.locator("option")).toHaveText([
    "Working tree",
    "Unstaged",
    "Staged",
    "Last turn",
    "Branch range",
    "Commit",
  ]);
  await expect(rail.getByRole("group", { name: "Diff view" }).getByRole("button")).toHaveText([
    "Unified",
    "Split",
  ]);
  await expect(rail.getByRole("textbox", { name: "Filter changed files" })).toHaveAttribute(
    "placeholder",
    "Filter files by path",
  );
  for (const value of ["working_tree", "unstaged", "staged", "last_turn"]) {
    await scope.selectOption(value);
    await expect(rail.locator(".diff-file-header").first()).toBeVisible();
  }
  for (const value of ["branch", "commit"]) {
    await scope.selectOption(value);
    await expect(rail.getByText(`Load a ${value} reference`)).toBeVisible();
    await expect(rail.getByRole("textbox", { name: `${value} reference` })).toBeVisible();
  }
});

for (const theme of ["light", "dark"] as const) {
  test(`line numbers, file rows and placeholders keep their contrast in ${theme}`, async ({
    page,
  }) => {
    const { rail } = await openDiffRail(page, theme);
    const rows = await rail.locator(".diff-line").evaluateAll((lines) =>
      lines.map((line) => {
        const background = (element: Element | null): string => {
          for (let node = element; node; node = node.parentElement) {
            const color = getComputedStyle(node).backgroundColor;
            if (!/rgba\(.*, 0\)$/.test(color) && color !== "transparent") return color;
          }
          return "rgb(255, 255, 255)";
        };
        const number = line.querySelector("button > span")!;
        const style = getComputedStyle(number);
        return {
          kind: line.className,
          color: style.color,
          fontSize: style.fontSize,
          background: background(line),
          strip: getComputedStyle(line).borderLeftWidth,
        };
      }),
    );
    expect(new Set(rows.map((row) => row.kind.split(" ")[1]))).toEqual(
      new Set(["diff-line-context", "diff-line-delete", "diff-line-add"]),
    );
    for (const row of rows) {
      expect(row.fontSize).toBe("11px");
      expect(row.strip).toBe("0px");
      expect(contrastRatio(row.color, row.background), row.kind).toBeGreaterThanOrEqual(4.5);
    }
    // "M" is neutral, not the accent.
    const status = rail.locator(".diff-file-status").first();
    await expect(status).toHaveText("M");
    const statusStyle = await status.evaluate((node) => ({
      color: getComputedStyle(node).color,
      secondary: getComputedStyle(document.documentElement)
        .getPropertyValue("--content-secondary")
        .trim(),
    }));
    expect(statusStyle.color).toBe(`rgb(${statusStyle.secondary.split(" ").join(", ")})`);
    // Placeholders use the muted ink on the field fill, not the browser gray.
    for (const name of ["Filter changed files", "AI review focus"]) {
      await expectReadablePlaceholder(rail.getByRole("textbox", { name }));
    }
  });
}

test("Send comments becomes the primary button only with a comment", async ({ page }) => {
  const { rail } = await openDiffRail(page);
  const send = rail.getByRole("button", { name: /^Send comments/ });
  await expect(send).toHaveText("Send comments (0)");
  await expect(send).toBeDisabled();
  await expect(send).not.toHaveClass(/diff-rail-button-primary/);
  await rail.locator(".diff-line-add button").first().click();
  await rail.getByRole("textbox", { name: /^Review comment for line/ }).fill("Log the fallback reason");
  await expect(send).toHaveText("Send comments (1)");
  await expect(send).toBeEnabled();
  await expect(send).toHaveClass(/diff-rail-button-primary/);
});

test("Stage enables Commit without changing Push availability", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  const { rail } = await openDiffRail(page, "light");
  const ship = rail.getByRole("form", { name: "Ship" });
  await expect(rail.getByRole("button", { name: "Review with AI" })).toBeVisible();
  const push = ship.getByRole("button", { name: "Push", exact: true });
  await expect(push).toBeEnabled();
  await expect(ship.getByRole("textbox", { name: "Commit message" })).toBeDisabled();

  await rail.getByRole("combobox", { name: "Diff scope" }).selectOption("unstaged");
  await rail.getByRole("button", { name: "stage" }).first().click();
  await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
  await expect(push).toBeEnabled();
  const commit = ship.getByRole("button", { name: "Commit", exact: true });
  await expect(commit).toHaveClass(/diff-rail-button-primary/);
  await ship.getByRole("textbox", { name: "Commit message" }).fill("Verify release checksums");
  await expect(rail).toHaveScreenshot("diff-rail-ship-staged.png");

  await commit.click();
  await expect(rail.getByText("[main abc1234] Verify release checksums")).toBeVisible();
  await expect(ship.getByText("Staged changes", { exact: true })).toHaveCount(0);
  await expect(ship.getByRole("textbox", { name: "Commit message" })).toBeDisabled();
  await expect(push).toBeEnabled();

  await push.click();
  await expect(rail.getByText("Branch 'main' set up to track 'origin/main'.")).toBeVisible();
  await expect(push).toBeEnabled();
});

test("Push stays available when the staged read fails", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  const read = await page.evaluateHandle(async () => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = await import("/src/ipc.ts");
    const state = { failed: false };
    ipc.project.shipStatus = async () => {
      state.failed = true;
      throw new Error("git diff failed");
    };
    return state;
  });
  await surface.getByRole("button", { name: "Open diff rail" }).click();
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  const ship = rail.getByRole("form", { name: "Ship" });
  await expect.poll(() => read.evaluate(({ failed }) => failed)).toBe(true);
  await expect(ship.getByText("Staged changes", { exact: true })).toHaveCount(0);
  await expectReadablePlaceholder(ship.getByRole("textbox", { name: "Commit message" }));
  await expect(ship.getByRole("button", { name: "Push", exact: true })).toBeEnabled();
});

type ShipHarnessWindow = typeof window & {
  __harnessShipBranch?: string;
  __harnessShipFault?: "commit" | "push" | "pull_request" | "github_cli";
  shipSteps?: string[];
  openedLinks?: string[];
};

// The harness branch is main, the default branch, unless a test names one.
async function openShipFixture(
  page: Page,
  harness: Pick<ShipHarnessWindow, "__harnessShipBranch" | "__harnessShipFault">,
) {
  await page.addInitScript((flags) => Object.assign(window, flags), harness);
  await page.setViewportSize({ width: 1200, height: 800 });
  const { rail } = await openDiffRail(page, "light");
  await page.evaluate(async () => {
    const target = window as ShipHarnessWindow;
    target.shipSteps = [];
    target.openedLinks = [];
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = await import("/src/ipc.ts");
    const shipStep = ipc.project.shipStep;
    ipc.project.shipStep = (args: { step: string }) => {
      target.shipSteps!.push(args.step);
      return shipStep(args);
    };
    ipc.app.openExternalUrl = async ({ url }: { url: string }) => {
      target.openedLinks!.push(url);
    };
  });
  const ship = rail.getByRole("form", { name: "Ship" });
  await rail.getByRole("combobox", { name: "Diff scope" }).selectOption("unstaged");
  await rail.getByRole("button", { name: "stage" }).first().click();
  await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
  await ship.getByRole("textbox", { name: "Commit message" }).fill("Verify release checksums");
  return { rail, ship };
}

function shipSteps(page: Page) {
  return page.evaluate(() => (window as ShipHarnessWindow).shipSteps ?? []);
}

test("Ship commits, pushes and shows the pull request with pending checks", async ({ page }) => {
  const { rail, ship } = await openShipFixture(page, { __harnessShipBranch: "feature/release-checksums" });
  await ship.getByRole("button", { name: "Ship", exact: true }).click();

  await expect(rail.getByRole("status")).toHaveText("Committed and pushed. Opened pull request #42.");
  expect(await shipSteps(page)).toEqual(["commit", "push", "pull_request"]);
  await expect(ship.getByRole("textbox", { name: "Commit message" })).toHaveValue("");
  await expect(ship.getByText("Staged changes", { exact: true })).toHaveCount(0);
  const pullRequest = rail.getByRole("region", { name: "Pull request" });
  await expect(pullRequest.getByRole("link", { name: "#42 Verify release checksums" })).toBeVisible();
  await expect(pullRequest).toContainText("In draft");
  await expect(pullRequest).toContainText("2 passed · 1 pending");
  await expect(pullRequest).toContainText("Review required");
  // Commit and Push stay available beside Ship.
  await expect(ship.getByRole("button", { name: "Push", exact: true })).toBeEnabled();
  await expect(ship.getByRole("button", { name: "Ship", exact: true })).toBeEnabled();
  await expect(rail).toHaveScreenshot("diff-rail-ship-pull-request.png");

  await pullRequest.getByRole("link", { name: "#42 Verify release checksums" }).click();
  await expect.poll(() => page.evaluate(() => (window as ShipHarnessWindow).openedLinks))
    .toEqual(["https://github.com/example/halv/pull/42"]);

  // A second Ship reuses the open pull request.
  await ship.getByRole("button", { name: "Ship", exact: true }).click();
  await expect(rail.getByRole("status")).toHaveText("Pushed. Pull request #42 is up to date.");
  await expect(rail.getByRole("region", { name: "Pull request" })).toHaveCount(1);
});

test("Ship keeps the commit when the push fails", async ({ page }) => {
  const { rail, ship } = await openShipFixture(page, {
    __harnessShipBranch: "feature/release-checksums",
    __harnessShipFault: "push",
  });
  await ship.getByRole("button", { name: "Ship", exact: true }).click();

  await expect(rail.getByRole("status")).toHaveText("Committed, but push failed: Fixture push failed");
  expect(await shipSteps(page)).toEqual(["commit", "push"]);
  // The commit succeeded, so its message is cleared and nothing stays staged.
  await expect(ship.getByRole("textbox", { name: "Commit message" })).toHaveValue("");
  await expect(ship.getByText("Staged changes", { exact: true })).toHaveCount(0);
  await expect(rail.getByRole("region", { name: "Pull request" })).toHaveCount(0);
  await expect(ship.getByRole("button", { name: "Ship", exact: true })).toBeEnabled();
});

test("Ship refuses staged changes without a commit message", async ({ page }) => {
  const { rail, ship } = await openShipFixture(page, { __harnessShipBranch: "feature/release-checksums" });
  await ship.getByRole("textbox", { name: "Commit message" }).fill("");
  await ship.getByRole("button", { name: "Ship", exact: true }).click();

  await expect(rail.getByRole("status")).toHaveText(
    "Ship needs a commit message for the staged changes. Type one, then ship again.",
  );
  expect(await shipSteps(page)).toEqual(["commit"]);
  await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
  await expect(rail.getByRole("region", { name: "Pull request" })).toHaveCount(0);
});

test("Ship refuses the default branch without a commit or a push", async ({ page }) => {
  const { rail, ship } = await openShipFixture(page, {});
  await ship.getByRole("button", { name: "Ship", exact: true }).click();

  await expect(rail.getByRole("status")).toHaveText(
    "Ship needs a branch. Create or select a branch other than the default branch, then ship again.",
  );
  expect(await shipSteps(page)).toEqual(["commit"]);
  await expect(ship.getByRole("textbox", { name: "Commit message" })).toHaveValue("Verify release checksums");
  await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
  await expect(rail.getByRole("region", { name: "Pull request" })).toHaveCount(0);
});

const SHIP_PROJECT_ID = 3;
const SHIP_PROJECT_ROOT = "/Users/auditor/Projects/halv/web";
const WORKTREE_ID = "audit-ship-worktree";
const PUSH_REASON = "Nothing to push yet. Commit the staged changes first.";

for (const destination of ["original origin", "changed origin", "deleted remote branch"] as const) {
  for (const staged of [false, true]) {
    test(`Push stays available with ${destination} (${staged ? "staged" : "clean"})`, async ({ page }) => {
      const fixture = mkdtempSync(join(tmpdir(), "halv-ship-"));
      try {
        const work = join(fixture, "work");
        const originA = join(fixture, "a.git");
        const originB = join(fixture, "b.git");
        const env = {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
          HOME: fixture, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file", LC_ALL: "C",
        };
        const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
          cwd, env, encoding: "utf8", timeout: 5_000,
        }).trim();
        const push = () => git(work, "push", "--porcelain", "--set-upstream", "origin", "--", "main");
        mkdirSync(work);
        git(work, "init", "-q", "-b", "main");
        git(work, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
          "commit", "-qm", "Initial commit", "--allow-empty");
        git(fixture, "init", "-q", "--bare", originA);
        git(fixture, "init", "-q", "--bare", originB);
        git(work, "remote", "add", "origin", originA);
        push();
        if (destination === "changed origin") git(work, "remote", "set-url", "origin", originB);
        if (destination === "deleted remote branch") git(originA, "update-ref", "-d", "refs/heads/main");
        if (staged) {
          writeFileSync(join(work, "staged.txt"), "Staged, not committed.\n");
          git(work, "add", "--", "staged.txt");
        }
        const status = {
          staged: Boolean(git(work, "diff", "--cached", "--name-only")),
          // The same local ref reports zero, even when the remote needs a Push.
          ahead: Number(git(work, "rev-list", "--count", "@{upstream}..HEAD")),
        };
        expect(status).toEqual({ staged, ahead: 0 });

        const surface = await openTerminalDiffFixture(page);
        const writes: ProjectWorkspaceIdArgs[] = [];
        await page.exposeFunction("pushToBareFixture", (args: ProjectWorkspaceIdArgs) => {
          writes.push(args);
          return push();
        });
        await page.evaluate(async (status) => {
          // @ts-expect-error Served by the harness dev server.
          const { ipc } = await import("/src/ipc.ts");
          ipc.project.shipStatus = async () => status;
          ipc.project.push = (window as typeof window & {
            pushToBareFixture: (args: ProjectWorkspaceIdArgs) => Promise<string>;
          }).pushToBareFixture;
        }, status);
        await surface.getByRole("button", { name: "Open diff rail" }).click();
        const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
        const ship = rail.getByRole("form", { name: "Ship" });
        if (staged) await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
        else await expect(ship.getByRole("textbox", { name: "Commit message" })).not.toBeEditable();
        const pushButton = ship.getByRole("button", { name: "Push", exact: true });
        await expect(pushButton).toBeEnabled();
        await expect(rail.getByText(PUSH_REASON, { exact: true })).toHaveCount(0);
        await pushButton.click();
        await expect(rail.getByRole("status")).toContainText(
          destination === "original origin" ? "[up to date]" : "[new branch]",
        );
        expect(writes).toEqual([{ id: SHIP_PROJECT_ID, workspaceId: null }]);
        const target = destination === "changed origin" ? originB : originA;
        expect(git(target, "rev-parse", "refs/heads/main")).toBe(git(work, "rev-parse", "HEAD"));
        expect(Boolean(git(work, "diff", "--cached", "--name-only"))).toBe(staged);
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    });
  }
}

type ShipRead = ProjectWorkspaceIdArgs & { expectedRoot?: string };
type ShipTargetCalls = {
  reads: ShipRead[];
  commits: ProjectCommitArgs[];
  pushes: ProjectWorkspaceIdArgs[];
};
type ShipTargetProbeWindow = typeof window & {
  installShipTargetProbe: () => Promise<void>;
  shipTargetCalls: ShipTargetCalls;
};

async function mockShipTarget(page: Page, root: string, registered: boolean) {
  await page.addInitScript(({ root, registered, projectId, worktreeId }) => {
    const target = window as ShipTargetProbeWindow;
    target.installShipTargetProbe = async () => {
      // @ts-expect-error Served by the harness dev server.
      const { ipc } = await import("/src/ipc.ts");
      const calls: ShipTargetCalls = { reads: [], commits: [], pushes: [] };
      target.shipTargetCalls = calls;
      // The pane already discovers a second repository from its transcript.
      // Replace that root, leaving the pane's primary repository unchanged.
      const gitRootForPath = ipc.project.gitRootForPath;
      ipc.project.gitRootForPath = async (args: ProjectPathArgs) => {
        const resolved = await gitRootForPath(args);
        return resolved === "/Users/auditor/Projects/design-system" ? root : resolved;
      };
      const readSnapshot = ipc.project.reviewSnapshotForCwd;
      ipc.project.reviewSnapshotForCwd = async (args: ProjectReviewSnapshotForCwdArgs) => {
        const snapshot = await readSnapshot(args);
        return args.cwd === root ? { ...snapshot, projectId } : snapshot;
      };
      const listWorkspaces = ipc.workspace.list;
      ipc.workspace.list = async (args: { projectId: number }): Promise<WorkspaceStatus[]> => {
        const rows: WorkspaceStatus[] = await listWorkspaces(args);
        const primary = rows.find((row) => row.kind === "primary");
        if (!registered || args.projectId !== projectId || !primary) return rows;
        return [...rows, { ...primary, id: worktreeId, name: "Ship worktree", rootPath: root, kind: "worktree" }];
      };
      ipc.project.shipStatus = async (args: ShipRead) => {
        calls.reads.push(args);
        return { staged: true };
      };
      ipc.project.commit = async (args: ProjectCommitArgs) => {
        calls.commits.push(args);
        return "Fixture commit complete";
      };
      ipc.project.push = async (args: ProjectWorkspaceIdArgs) => {
        calls.pushes.push(args);
        return "Fixture push complete";
      };
    };
  }, { root, registered, projectId: SHIP_PROJECT_ID, worktreeId: WORKTREE_ID });
  // Install the IPC fixtures before the app loads the project's workspaces.
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    const marker = "installUxAuditHarness(selection);";
    expect(source).toContain(marker);
    await route.fulfill({
      response,
      body: source.replace(marker, `${marker}\n  await window.installShipTargetProbe();`),
    });
  });
}

function shipTargetCalls(page: Page) {
  return page.evaluate(() => (window as ShipTargetProbeWindow).shipTargetCalls);
}

async function selectShipRepository(rail: Locator, name: string) {
  const repository = rail.getByRole("group", { name: "Repository" })
    .getByRole("button", { name: `${name} 2`, exact: true });
  await repository.click();
  await expect(repository).toHaveAttribute("aria-pressed", "true");
  await expect(rail.getByRole("button", { name: "Review with AI" })).toBeEnabled();
}

async function afterRailPaint(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  }));
}

test("ship regression: a nested root sharing the project ID keeps Review but not Ship", async ({ page }) => {
  await mockShipTarget(page, `${SHIP_PROJECT_ROOT}/nested`, false);
  const { rail } = await openDiffRail(page);
  const ship = rail.getByRole("form", { name: "Ship" });
  await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
  const primaryReads = (await shipTargetCalls(page)).reads;
  expect(primaryReads).toHaveLength(1);

  await selectShipRepository(rail, "nested");
  await expect(rail.locator(".diff-file-header")).toHaveCount(2);
  await afterRailPaint(page);
  expect.soft(await ship.count(), "No Ship controls for the nested root").toBe(0);
  expect(await shipTargetCalls(page)).toEqual({ reads: primaryReads, commits: [], pushes: [] });
  expect(primaryReads).toEqual([{ id: SHIP_PROJECT_ID, workspaceId: null, expectedRoot: SHIP_PROJECT_ROOT }]);
});

test("ship regression: a registered worktree uses its exact root and workspace ID", async ({ page }) => {
  const root = `${SHIP_PROJECT_ROOT}/ship-worktree`;
  await mockShipTarget(page, root, true);
  const { rail } = await openDiffRail(page);
  const ship = rail.getByRole("form", { name: "Ship" });
  await expect(ship.getByText("Staged changes", { exact: true })).toBeVisible();
  await selectShipRepository(rail, "ship-worktree");
  // Keep the target while Commit refreshes the snapshot. The pane still
  // belongs to the primary repository when the rail follows it.
  const pin = rail.getByRole("button", { name: "Pin this diff" });
  await pin.click();
  await expect(pin).toHaveAttribute("aria-pressed", "true");

  const args = { id: SHIP_PROJECT_ID, workspaceId: WORKTREE_ID };
  const worktreeRead = async () => (await shipTargetCalls(page)).reads.find((read) => read.workspaceId === WORKTREE_ID);
  await expect.poll(worktreeRead).toMatchObject(args);
  await ship.getByRole("textbox", { name: "Commit message" }).fill("Verify release checksums");
  await ship.getByRole("button", { name: "Commit", exact: true }).click();
  await expect(rail.getByRole("status").filter({ hasText: "Fixture commit complete" })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Refresh diff" })).toBeEnabled();
  await ship.getByRole("button", { name: "Push", exact: true }).click();
  await expect(rail.getByRole("status").filter({ hasText: "Fixture push complete" })).toBeVisible();
  const calls = await shipTargetCalls(page);
  expect(calls.commits).toEqual([{ ...args, message: "Verify release checksums" }]);
  expect(calls.pushes).toEqual([args]);
  expect(await worktreeRead()).toEqual({ ...args, expectedRoot: root });
});

async function gateShipReads(page: Page) {
  const probe = await page.evaluateHandle(async () => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = await import("/src/ipc.ts");
    const gate = {
      reads: [] as ShipRead[],
      finished: 0,
      peak: 0,
      replies: [] as Array<(status: ProjectShipStatus) => void>,
    };
    ipc.project.shipStatus = async (args: ShipRead) => {
      gate.reads.push(args);
      gate.peak = Math.max(gate.peak, gate.reads.length - gate.finished);
      const reply = await new Promise<ProjectShipStatus>((resolve) => gate.replies.push(resolve));
      gate.finished++;
      return reply;
    };
    return gate;
  });
  return {
    counts: () => probe.evaluate(({ reads, finished, peak }) => ({ started: reads.length, finished, peak })),
    reads: () => probe.evaluate(({ reads }) => reads),
    reply: (index: number, status: ProjectShipStatus) => probe.evaluate((gate, { index, status }) => {
      gate.replies[index](status);
    }, { index, status }),
  };
}

test("ship regression: closing, reopening and switching roots do not overlap reads", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  const gate = await gateShipReads(page);
  const open = surface.getByRole("button", { name: "Open diff rail" });
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  const close = rail.getByRole("button", { name: "Close diff rail" });
  await open.click();
  await expect.poll(gate.counts).toEqual({ started: 1, finished: 0, peak: 1 });
  for (let cycle = 0; cycle < 3; cycle++) {
    await close.click();
    await expect(open).toBeVisible();
    await open.click();
    await expect(close).toBeVisible();
  }
  await afterRailPaint(page);
  expect(await gate.counts()).toEqual({ started: 1, finished: 0, peak: 1 });

  // A completed old read must not publish while the latest visit is reading.
  const stagedLabel = rail.getByText("Staged changes", { exact: true });
  await gate.reply(0, { staged: true });
  await expect.poll(gate.counts).toEqual({ started: 2, finished: 1, peak: 1 });
  await afterRailPaint(page);
  await expect(stagedLabel).toHaveCount(0);
  await selectShipRepository(rail, "design-system");
  await afterRailPaint(page);
  expect(await gate.counts()).toEqual({ started: 2, finished: 1, peak: 1 });
  await gate.reply(1, { staged: true });
  await expect.poll(gate.counts).toEqual({ started: 3, finished: 2, peak: 1 });
  await afterRailPaint(page);
  await expect(stagedLabel).toHaveCount(0);
  expect(await gate.reads()).toEqual([
    { id: SHIP_PROJECT_ID, workspaceId: null, expectedRoot: SHIP_PROJECT_ROOT },
    { id: SHIP_PROJECT_ID, workspaceId: null, expectedRoot: SHIP_PROJECT_ROOT },
    { id: 2, workspaceId: null, expectedRoot: "/Users/auditor/Projects/design-system" },
  ]);
  await gate.reply(2, { staged: true });
  await expect(stagedLabel).toBeVisible();
  await expect(rail.getByRole("button", { name: "Push", exact: true })).toBeEnabled();
  expect(await gate.counts()).toEqual({ started: 3, finished: 3, peak: 1 });
});

test("ship regression: a pre-Push reply cannot restore stale staged status", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  const gate = await gateShipReads(page);
  await surface.getByRole("button", { name: "Open diff rail" }).click();
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  const ship = rail.getByRole("form", { name: "Ship" });
  const push = ship.getByRole("button", { name: "Push", exact: true });
  await expect.poll(gate.counts).toEqual({ started: 1, finished: 0, peak: 1 });
  await expect(push).toBeEnabled();
  await push.click();
  await expect(rail.getByText("Branch 'main' set up to track 'origin/main'.", { exact: true })).toBeVisible();
  await afterRailPaint(page);
  expect(await gate.counts()).toEqual({ started: 1, finished: 0, peak: 1 });

  await gate.reply(0, { staged: true });
  await expect.poll(gate.counts).toEqual({ started: 2, finished: 1, peak: 1 });
  await afterRailPaint(page);
  await expect(ship.getByText("Staged changes", { exact: true })).toHaveCount(0);
  await expect(push).toBeEnabled();
  await gate.reply(1, { staged: false });
  await expect(ship.getByRole("textbox", { name: "Commit message" })).toBeDisabled();
  await expect(push).toBeEnabled();
});

test("ship regression: failed diff Refresh invalidates staged status until recovery", async ({ page }) => {
  const surface = await openTerminalDiffFixture(page);
  const probe = await page.evaluateHandle(async ({ root }) => {
    // @ts-expect-error Served by the harness dev server.
    const { ipc } = await import("/src/ipc.ts");
    const state = { failDiff: false, epoch: 0, reads: [] as number[] };
    const readSnapshot = ipc.project.reviewSnapshotForCwd;
    ipc.project.reviewSnapshotForCwd = async (args: ProjectReviewSnapshotForCwdArgs) => {
      if (args.cwd === root && state.failDiff) throw new Error("Fixture diff refresh failed");
      const snapshot = await readSnapshot(args);
      if (args.cwd === root) state.epoch++;
      return snapshot;
    };
    ipc.project.shipStatus = async () => {
      state.reads.push(state.epoch);
      return { staged: true };
    };
    return state;
  }, { root: SHIP_PROJECT_ROOT });
  await surface.getByRole("button", { name: "Open diff rail" }).click();
  const rail = surface.getByRole("complementary", { name: "Diff rail", exact: true });
  const refresh = rail.getByRole("button", { name: "Refresh diff" });
  const push = rail.getByRole("button", { name: "Push", exact: true });
  const stagedLabel = rail.getByText("Staged changes", { exact: true });
  await expect(stagedLabel).toBeVisible();
  await expect(push).toBeEnabled();
  const initialReads = await probe.evaluate((state) => state.reads);

  await probe.evaluate((state) => { state.failDiff = true; });
  await refresh.click();
  await expect(rail.getByText("Fixture diff refresh failed", { exact: true })).toBeVisible();
  await expect(stagedLabel).toHaveCount(0);
  await expect(push).toBeEnabled();
  expect(await probe.evaluate((state) => state.reads)).toEqual(initialReads);

  const recoveryEpoch = await probe.evaluate((state) => {
    state.failDiff = false;
    return state.epoch + 1;
  });
  await refresh.click();
  await expect(rail.getByText("Fixture diff refresh failed", { exact: true })).toHaveCount(0);
  await expect.poll(() => probe.evaluate((state) => state.reads)).toContain(recoveryEpoch);
  await expect(stagedLabel).toBeVisible();
  await expect(push).toBeEnabled();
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
  await continueInTerminal(page);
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
  await expect(rail.getByRole("button", { name: /^halv · \d+ changed files?$/ })).toBeVisible();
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

type PtyWrite = { sessionId: string; data: string };

function ptyWrites(page: Page) {
  return page.evaluate(() =>
    (window as Window & { __harnessTerminalWrites?: PtyWrite[] }).__harnessTerminalWrites ?? [],
  );
}

function agentSessionSends(page: Page) {
  return page.evaluate(() =>
    (window as Window & {
      __harnessAgentSessionSends?: { sessionId: string; text: string }[];
    }).__harnessAgentSessionSends ?? [],
  );
}

/** The review writes of a pane: one bracketed paste, then Enter on its own. */
function reviewWrites(writes: PtyWrite[], sessionId: string) {
  const own = writes.filter((write) => write.sessionId === sessionId);
  const paste = own.findIndex((write) => write.data.startsWith("\u001b[200~"));
  return paste < 0 ? [] : own.slice(paste);
}

test("terminal review draft survives reload and sends to the owning pane", async ({ page }) => {
  const { rail } = await openDiffRail(page);
  const line = rail.getByRole("button", { name: /const channel = manifest.releaseChannel/ }).first();
  await line.click();
  await rail.getByRole("textbox", { name: "Review comment for line 9" }).fill("Explain the release channel fallback");
  await expect(rail.getByRole("button", { name: "Send comments (1)" })).toBeEnabled();
  await page.reload();
  await page.getByRole("button", { name: "Close agent sessions" }).click();
  await page.getByRole("button", { name: /Agent conversation Release readiness audit/ }).first().click();
  await expect(rail).toBeVisible();
  const send = rail.getByRole("button", { name: "Send comments (1)" });
  await expect(send).toBeEnabled();
  await line.click();
  await expect(rail.getByRole("textbox", { name: "Review comment for line 9" })).toHaveValue("Explain the release channel fallback");
  await send.click();
  // A terminal pane has no protocol input: the review goes through its PTY
  // as one bracketed paste, then Enter on its own.
  await expect.poll(async () => reviewWrites(await ptyWrites(page), "marketing-pro-claude")).toEqual([
    {
      sessionId: "marketing-pro-claude",
      data: "\u001b[200~Address this code review feedback for snapshot audit-review:\n\n- src/release.ts:9 (new): Explain the release channel fallback\u001b[201~",
    },
    { sessionId: "marketing-pro-claude", data: "\r" },
  ]);
  expect(await agentSessionSends(page)).toEqual([]);
  await expect(rail.getByRole("button", { name: "Send comments (0)" })).toBeDisabled();
  await expect(rail.getByRole("status")).toContainText("Review feedback sent to");
});

test("Review with AI pastes the diff into the terminal pane", async ({ page }) => {
  const { rail } = await openDiffRail(page);
  await rail.getByRole("textbox", { name: "AI review focus" }).fill("release channel");
  await rail.getByRole("button", { name: "Review with AI" }).click();
  await expect(rail.getByRole("status")).toContainText("Review sent to");
  const writes = reviewWrites(await ptyWrites(page), "marketing-pro-claude");
  expect(writes).toHaveLength(2);
  expect(writes[0].data).toMatch(/^\u001b\[200~Review the working tree diff for snapshot /);
  expect(writes[0].data).toContain("Review focus: release channel");
  expect(writes[0].data).toContain("<review_diff>");
  expect(writes[0].data.endsWith("</review_diff>\u001b[201~")).toBe(true);
  // The diff cannot end the paste early.
  expect(writes[0].data.slice(6, -6)).not.toContain("\u001b");
  expect(writes[1].data).toBe("\r");
  expect(await agentSessionSends(page)).toEqual([]);
});

test("a refused terminal send keeps the drafts and the pane title", async ({ page }) => {
  const { rail, surface } = await openDiffRail(page);
  const title = await surface.locator(".terminal-status-label").first().innerText();
  await rail.getByRole("button", { name: /const channel = manifest.releaseChannel/ }).first().click();
  await rail.getByRole("textbox", { name: "Review comment for line 9" }).fill("Explain the release channel fallback");
  await page.evaluate(() => {
    (window as Window & { __harnessTerminalWriteFault?: string }).__harnessTerminalWriteFault =
      "terminal session `marketing-pro-claude` was not found";
  });
  await rail.getByRole("button", { name: "Send comments (1)" }).click();
  await expect(rail.getByRole("status")).toContainText("was not found");
  await expect(rail.getByRole("button", { name: "Send comments (1)" })).toBeEnabled();
  expect(await agentSessionSends(page)).toEqual([]);
  expect(reviewWrites(await ptyWrites(page), "marketing-pro-claude")).toEqual([]);
  await expect(surface.locator(".terminal-status-label").first()).toHaveText(title);
});

test("the rail sends nothing while the agent waits on an approval", async ({ page }) => {
  const { rail } = await openDiffRail(page);
  await rail.getByRole("button", { name: /const channel = manifest.releaseChannel/ }).first().click();
  await rail.getByRole("textbox", { name: "Review comment for line 9" }).fill("Explain the release channel fallback");
  const setStatus = (status: "needsApproval" | "working") =>
    page.evaluate((next) => {
      (window as Window & { __harnessSetAgentStatus?: (entry: unknown) => void })
        .__harnessSetAgentStatus?.({
          sessionId: "marketing-pro-claude",
          status: next,
          reason: next === "needsApproval" ? "permission" : undefined,
          updatedAt: Date.now(),
          unread: false,
          waitSeq: next === "needsApproval" ? 1 : 0,
          turnSeq: 1,
          source: "presence",
          prompt: next === "needsApproval"
            ? { kind: "approval", toolName: "Bash", command: "touch probe.txt" }
            : undefined,
        });
    }, status);
  await setStatus("needsApproval");

  // Enter would answer the prompt: the rail refuses and says why.
  const reason =
    "The agent is waiting for your answer in its terminal. Answer it there before you send review feedback.";
  const send = rail.getByRole("button", { name: "Send comments (1)" });
  const review = rail.getByRole("button", { name: "Review with AI" });
  await expect(send).toBeDisabled();
  await expect(send).toHaveAttribute("title", reason);
  await expect(review).toBeDisabled();
  await expect(review).toHaveAttribute("title", reason);
  expect(reviewWrites(await ptyWrites(page), "marketing-pro-claude")).toEqual([]);

  // A working agent takes the review as its next message, and the draft stayed.
  await setStatus("working");
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(async () => reviewWrites(await ptyWrites(page), "marketing-pro-claude")).toHaveLength(2);
  await expect(rail.getByRole("status")).toContainText("Review feedback sent to");
});
