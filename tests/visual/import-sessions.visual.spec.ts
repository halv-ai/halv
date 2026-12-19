import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";
import { expectHeldKeysIgnored } from "./heldKeys";
import { strip } from "./workspaceTabsProbe";

// Import sessions (#834): the Claude Code and Codex sessions that the
// project ran outside Halv, and their resume in a terminal tab.

const ROOT = "/Users/auditor/Projects/halv";
const CLAUDE_ID = "0a1b2c3d-0000-4000-8000-000000000001";
const CODEX_ID = "0a1b2c3d-0000-4000-8000-000000000002";
const OPEN_ID = "0a1b2c3d-0000-4000-8000-000000000003";

const LIST = {
  sessions: [
    {
      agentKind: "codex",
      cliSessionId: CODEX_ID,
      cwd: ROOT,
      startedAt: "2026-08-12T09:00:00.000Z",
      updatedAt: "2026-08-13T14:10:00+00:00",
      title: "Speed up the release build",
      accountId: null,
      openConversationId: null,
    },
    {
      agentKind: "claude",
      cliSessionId: CLAUDE_ID,
      cwd: ROOT,
      startedAt: "2026-08-11T10:00:00.000Z",
      updatedAt: "2026-08-12T18:30:00+00:00",
      title: "Fix the flaky login test in the onboarding flow",
      accountId: "system",
      openConversationId: null,
    },
    {
      agentKind: "claude",
      cliSessionId: OPEN_ID,
      cwd: ROOT,
      startedAt: "2026-08-10T10:00:00.000Z",
      updatedAt: "2026-08-10T12:00:00+00:00",
      title: "Audit the docs sweep",
      accountId: null,
      openConversationId: "audit-docs-sweep",
    },
  ],
  skipped: 2,
  elapsedMs: 4,
};

type HarnessWindow = Window & {
  __harnessImportSessions?: unknown;
  __harnessImportSessionsRequests?: string[];
  __harnessTerminalLaunches?: Array<Record<string, unknown>>;
};

async function openWorkspace(page: Page, list: unknown = LIST) {
  await page.addInitScript((sessions) => {
    (window as HarnessWindow).__harnessImportSessions = sessions;
  }, list);
  await openVisualState(
    page,
    "workspace-tabs-dark",
    "flags=projectTree,workspaceTabs,shellTabs&sidebar=projects&ghostty=off",
  );
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
}

function dialog(page: Page) {
  return page.getByRole("dialog", { name: "Import sessions", exact: true });
}

function row(page: Page, title: string) {
  return dialog(page).getByTestId("import-session-row").filter({ hasText: title });
}

async function launches(page: Page) {
  return page.evaluate(() => (window as HarnessWindow).__harnessTerminalLaunches ?? []);
}

test("the first visit of a project offers its sessions from outside Halv once", async ({ page }) => {
  await openWorkspace(page);
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText(
    "Halv found Claude Code and Codex sessions you started in Halv Desktop before.",
  );
  expect(await page.evaluate(() => (window as HarnessWindow).__harnessImportSessionsRequests)).toContain(ROOT);

  // Agent, date and title, newest first; a session Halv runs is marked.
  const rows = dialog(page).getByTestId("import-session-row");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Codex");
  await expect(rows.nth(0)).toContainText("Speed up the release build");
  await expect(rows.nth(1)).toContainText("Claude Code");
  await expect(rows.nth(1)).toContainText("CLI account");
  await expect(row(page, "Audit the docs sweep")).toContainText("Open in Halv");
  await expect(row(page, "Audit the docs sweep").getByRole("button", { name: "Resume in terminal" })).toHaveCount(0);
  await expect(dialog(page).getByRole("note")).toHaveText("2 history files could not be read and were skipped.");

  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await expect(strip(page)).toBeVisible();
  await page.waitForTimeout(500);
  await expect(dialog(page)).toHaveCount(0);
});

test("a project whose sessions all run in Halv offers nothing on its first visit", async ({ page }) => {
  await openWorkspace(page, { sessions: [LIST.sessions[2]], skipped: 0, elapsedMs: 1 });
  await expect
    .poll(() => page.evaluate(() => (window as HarnessWindow).__harnessImportSessionsRequests?.length ?? 0))
    .toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);
});

test("a first visit whose list fails offers the sessions on the next visit", async ({ page }) => {
  await page.addInitScript(() => {
    // Only the first load fails.
    if (sessionStorage.getItem("importSessionsFailedOnce")) return;
    sessionStorage.setItem("importSessionsFailedOnce", "1");
    (window as HarnessWindow & { __harnessImportSessionsError?: string }).__harnessImportSessionsError =
      "Permission denied (os error 13)";
  });
  await openWorkspace(page);
  await expect
    .poll(() => page.evaluate(() => (window as HarnessWindow).__harnessImportSessionsRequests?.length ?? 0))
    .toBeGreaterThan(0);
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);

  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator('main[data-workspace-tabs="ready"]').waitFor();
  await expect(dialog(page)).toBeVisible();
});

test("the agent labels have one width, so the titles line up", async ({ page }) => {
  await openWorkspace(page);
  await expect(dialog(page).getByTestId("import-session-row")).toHaveCount(3);
  const boxes = await dialog(page)
    .getByTestId("import-session-agent")
    .evaluateAll((labels) =>
      labels.map((label) => {
        const box = label.getBoundingClientRect();
        const title = label.nextElementSibling!.getBoundingClientRect();
        return { width: Math.round(box.width), titleLeft: Math.round(title.left), clipped: label.scrollWidth > label.clientWidth };
      }),
    );
  expect(new Set(boxes.map((box) => box.width)).size).toBe(1);
  expect(new Set(boxes.map((box) => box.titleLeft)).size).toBe(1);
  expect(boxes.every((box) => !box.clipped)).toBe(true);
});

test("the workspace menu lists the sessions, filters them, and resumes one in an agent tab", async ({ page }) => {
  await openWorkspace(page);
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);

  const workspace = page.locator('[role="treeitem"][data-tree-key="workspace:primary-1"]');
  await workspace.locator(":scope > .project-tree-row").click({ button: "right" });
  await page.getByRole("menu").first().getByRole("menuitem", { name: "Import sessions…", exact: true }).click();
  await expect(dialog(page)).toContainText(
    "Claude Code and Codex sessions started in Halv Desktop outside Halv. Halv only reads their history.",
  );

  await dialog(page).getByRole("button", { name: "Codex · 1", exact: true }).click();
  await expect(dialog(page).getByTestId("import-session-row")).toHaveCount(1);
  await dialog(page).getByRole("button", { name: "All · 3", exact: true }).click();
  await dialog(page).getByRole("searchbox", { name: "Search sessions" }).fill("login flaky");
  await expect(dialog(page).getByTestId("import-session-row")).toHaveCount(1);
  await dialog(page).getByRole("searchbox", { name: "Search sessions" }).fill("nothing like this");
  await expect(dialog(page)).toContainText("No sessions match this search.");
  await dialog(page).getByRole("searchbox", { name: "Search sessions" }).fill("");

  const before = (await launches(page)).length;
  await row(page, "Fix the flaky login test").getByRole("button", { name: "Resume in terminal" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(async () => (await launches(page)).length).toBe(before + 1);
  const launch = (await launches(page)).at(-1)!;
  expect(launch).toMatchObject({
    agentKind: "claude",
    cwd: ROOT,
    projectId: 1,
    resumeCliSessionId: CLAUDE_ID,
    resumeMissing: "fail",
  });
  // The session lives in the CLI's own folder: a subscription lane resumes
  // it with that account.
  const lane = launch.lane as { kind: string };
  expect(launch.accountId).toBe(lane.kind === "claudeSubscription" ? "system" : undefined);
  // The new agent conversation takes the title of the session.
  await expect(strip(page).locator(".workspace-tab")).toContainText([
    "Fix the flaky login test in the onboarding flow",
  ]);
});

test("a session already in Halv opens its conversation", async ({ page }) => {
  await openWorkspace(page);
  const before = (await launches(page)).length;
  await row(page, "Audit the docs sweep").getByRole("button", { name: "Go to conversation" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('[role="treeitem"][data-tree-key="conversation:audit-docs-sweep"]')).toHaveAttribute(
    "aria-current",
    "page",
  );
  expect((await launches(page)).length).toBe(before);
});

test("a history that cannot be read shows the reason and a retry", async ({ page }) => {
  await openWorkspace(page, { sessions: [], skipped: 0, elapsedMs: 0 });
  await page.evaluate(() => {
    (window as HarnessWindow & { __harnessImportSessionsError?: string }).__harnessImportSessionsError =
      "Permission denied (os error 13)";
  });
  const workspace = page.locator('[role="treeitem"][data-tree-key="workspace:primary-1"]');
  await workspace.locator(":scope > .project-tree-row").click({ button: "right" });
  await page.getByRole("menu").first().getByRole("menuitem", { name: "Import sessions…", exact: true }).click();
  await expect(dialog(page).getByRole("alert")).toContainText("Halv could not read the session history.");
  await expect(dialog(page).getByRole("alert")).toContainText("Permission denied (os error 13)");
  await dialog(page).getByRole("button", { name: "Try again" }).click();
  await expect(dialog(page)).toContainText("No Claude Code or Codex sessions found for this project.");
});

test("held Enter and Space leave the offer open", async ({ page }) => {
  await openWorkspace(page);
  const close = dialog(page).getByRole("button", { name: "Close import sessions", exact: true });
  await close.focus();
  await expectHeldKeysIgnored(close);
  await expect(dialog(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
});
