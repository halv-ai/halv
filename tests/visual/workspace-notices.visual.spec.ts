import { expect, test, type Page } from "@playwright/test";
import { activeTab, openWorkspaceTabs, treeRow } from "./workspaceTabsProbe";

// Workspace notices of the header (#1389, #1396): a failed handoff shows in
// every layout, a handoff notice stays in its workspace, the workspaces menu
// fits in the window, and the environment pickers read the files again.

const HANDOFF_ERROR = "conversation has no active workspace";

type HarnessWindow = typeof window & {
  __harnessHandoffError?: string;
  __harnessEnvironmentError?: string;
  __harnessEnvironmentMissing?: boolean;
};

async function setHarness(page: Page, values: Partial<HarnessWindow>) {
  await page.evaluate((entries) => Object.assign(window, entries), values as Record<string, unknown>);
}

async function collapseSidebar(page: Page) {
  await page.getByRole("button", { name: "Collapse sidebar" }).click();
  await expect(switcher(page)).toBeVisible();
}

function switcher(page: Page) {
  return page.locator("[data-app-header]").getByRole("button", { name: /^Workspace: / });
}

function menu(page: Page) {
  return page.getByRole("dialog", { name: "Workspaces" });
}

async function handOffToLocal(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Hand off to Local" }).click();
}

async function expectMenuInsideHeader(page: Page) {
  const box = await menu(page).boundingBox();
  const header = await page.locator("[data-app-header]").boundingBox();
  if (!box || !header) throw new Error("the menu or the header is not visible");
  expect(box.x).toBeGreaterThanOrEqual(header.x);
  expect(box.x + box.width).toBeLessThanOrEqual(header.x + header.width);
  // The close button and the title are at the two ends of the menu.
  await menu(page).getByRole("button", { name: "Close workspace switcher" }).click({ trial: true });
  await menu(page).getByText("Workspaces", { exact: true }).click({ trial: true });
}

for (const collapsed of [false, true]) {
  test(`a failed handoff shows its error with the sidebar ${collapsed ? "collapsed" : "open"}`, async ({ page }) => {
    await openWorkspaceTabs(page);
    await treeRow(page, "conversation:audit-proxy").click();
    await expect(activeTab(page)).toHaveText(/Proxy restart/);
    if (collapsed) await collapseSidebar(page);
    await setHarness(page, { __harnessHandoffError: HANDOFF_ERROR });
    await handOffToLocal(page);
    const alert = page.getByRole("alert").filter({ hasText: HANDOFF_ERROR });
    await expect(alert).toBeVisible();
    if (collapsed) {
      // The open menu shows the error itself, so it never shows twice.
      await switcher(page).click();
      await expect(menu(page).getByRole("alert")).toHaveText(HANDOFF_ERROR);
      await expect(alert).toHaveCount(1);
      await page.keyboard.press("Escape");
    }
    await alert.getByRole("button", { name: "Dismiss" }).click();
    await expect(alert).toHaveCount(0);
  });
}

test("a handoff error goes away when another workspace shows", async ({ page }) => {
  await openWorkspaceTabs(page);
  await treeRow(page, "conversation:audit-proxy").click();
  await setHarness(page, { __harnessHandoffError: HANDOFF_ERROR });
  await handOffToLocal(page);
  const alert = page.getByRole("alert").filter({ hasText: HANDOFF_ERROR });
  await expect(alert).toBeVisible();
  await treeRow(page, "conversation:audit-docs-sweep").click();
  await expect(activeTab(page)).toHaveText(/Docs refresh sweep/);
  await expect(alert).toHaveCount(0);
});

test("a handoff notice shows only in the workspace of the handoff", async ({ page }) => {
  await openWorkspaceTabs(page);
  await treeRow(page, "conversation:audit-proxy").click();
  await expect(activeTab(page)).toHaveText(/Proxy restart/);
  await handOffToLocal(page);
  const notice = page.getByText("Handed off to Local.", { exact: true });
  await expect(notice).toBeVisible();
  await treeRow(page, "conversation:audit-docs-sweep").click();
  await expect(activeTab(page)).toHaveText(/Docs refresh sweep/);
  await expect(notice).toHaveCount(0);
  // The handoff is old news after the visit to the other workspace.
  await treeRow(page, "conversation:audit-proxy").click();
  await expect(activeTab(page)).toHaveText(/Proxy restart/);
  await expect(notice).toHaveCount(0);
});

for (const size of [{ width: 1280, height: 800 }, { width: 420, height: 720 }]) {
  test(`the workspaces menu fits with the sidebar collapsed (${size.width}px)`, async ({ page }) => {
    await openWorkspaceTabs(page);
    await treeRow(page, "conversation:audit-proxy").click();
    await collapseSidebar(page);
    await page.setViewportSize(size);
    await switcher(page).click();
    await expectMenuInsideHeader(page);
    // The menu follows a resize while it is open.
    await page.setViewportSize({ width: 700, height: 720 });
    await expectMenuInsideHeader(page);
  });
}

test("the environment picker of the workspaces menu follows the files", async ({ page }) => {
  await openWorkspaceTabs(page, "dark", "environments=1");
  await treeRow(page, "conversation:audit-proxy").click();
  await collapseSidebar(page);
  await switcher(page).click();
  await menu(page).getByRole("button", { name: /^Creation options/ }).click();
  const picker = menu(page).getByRole("combobox", { name: "Environment" });
  const options = picker.getByRole("option");
  await expect(options).toHaveText(["Default (no setup)", "Dev"]);
  await picker.selectOption({ label: "Dev" });

  const reopen = async () => {
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await switcher(page).click();
    const toggle = menu(page).getByRole("button", { name: /^Creation options/ });
    if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  };
  // A broken file, then a deleted file, leaves the list.
  await setHarness(page, { __harnessEnvironmentError: "expected `=`" });
  await reopen();
  await expect(options).toHaveText(["Default (no setup)"]);
  await setHarness(page, { __harnessEnvironmentError: undefined, __harnessEnvironmentMissing: true });
  await reopen();
  await expect(options).toHaveText(["Default (no setup)"]);
  // The file is back: the list and the stored choice are too.
  await setHarness(page, { __harnessEnvironmentMissing: false });
  await reopen();
  await expect(options).toHaveText(["Default (no setup)", "Dev"]);
  await expect(picker.locator("option:checked")).toHaveText("Dev");
});

test("the Local environments panel lists a file that was added while Halv was open", async ({ page }) => {
  await page.addInitScript(() => {
    (window as HarnessWindow).__harnessEnvironmentMissing = true;
  });
  await openWorkspaceTabs(page, "dark", "environments=1");
  await treeRow(page, "conversation:audit-proxy").click();
  await setHarness(page, { __harnessEnvironmentMissing: false });
  await configureEnvironments(page);
  await expect(page.getByText("environment.toml").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^Dev\b/ })).toBeVisible();
});

type PendingWindow = typeof window & { pendingResponses: Array<() => void> };

async function releaseResponse(page: Page, index: number) {
  await page.evaluate(async (i) => {
    (window as PendingWindow).pendingResponses[i]();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, index);
}

async function expectPending(page: Page, count: number) {
  await expect.poll(() => page.evaluate(() => (window as PendingWindow).pendingResponses.length)).toBe(count);
}

test("a pending handoff cannot report its failure in another workspace", async ({ page }) => {
  await openWorkspaceTabs(page);
  await treeRow(page, "conversation:audit-proxy").click();
  await expect(activeTab(page)).toHaveText(/Proxy restart/);
  await page.evaluate(async (message) => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const pending: Array<() => void> = [];
    (window as PendingWindow).pendingResponses = pending;
    ipc.workspace.handoff = () => new Promise((_, reject) => {
      pending.push(() => reject(new Error(message)));
    });
  }, HANDOFF_ERROR);
  await handOffToLocal(page);
  await expectPending(page, 1);
  await treeRow(page, "conversation:audit-docs-sweep").click();
  await expect(activeTab(page)).toHaveText(/Docs refresh sweep/);
  await releaseResponse(page, 0);
  await expect(page.getByRole("alert").filter({ hasText: HANDOFF_ERROR })).toHaveCount(0);
});

async function configureEnvironments(page: Page) {
  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Local environments", exact: true }).click();
}

async function holdEnvironmentReads(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("halv.localEnvironment.v2.1", "/Users/auditor/Projects/halv/.codex/environments/environment.toml");
  });
  await openWorkspaceTabs(page, "dark", "environments=1");
  await treeRow(page, "conversation:audit-proxy").click();
  const panel = page.getByRole("dialog", { name: "Local environments" });
  const setup = panel.getByRole("textbox", { name: "Default script", exact: true }).first();
  await configureEnvironments(page);
  await expect(setup).toHaveValue("pnpm install");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await page.evaluate(async () => {
    const { ipc } = (await import("/src/ipc.ts")) as typeof import("../../src/ipc");
    const list = ipc.local.environmentList;
    const pending: Array<() => void> = [];
    (window as PendingWindow).pendingResponses = pending;
    ipc.local.environmentList = async (args) => {
      const rows = await list(args);
      if (args.projectId !== 1) return rows;
      const config = rows[0].config;
      if (!config) throw new Error("The fixture environment has no config.");
      config.setup.script = "pnpm install --frozen-lockfile";
      await new Promise<void>((resolve) => pending.push(resolve));
      return rows;
    };
  });
  await configureEnvironments(page);
  await expectPending(page, 1);
  return { panel, setup };
}

test("a superseded read cannot initialize the editor with a cached script", async ({ page }) => {
  const { panel, setup } = await holdEnvironmentReads(page);
  await configureEnvironments(page);
  await expectPending(page, 2);
  await releaseResponse(page, 0);
  await expect.soft(panel).toHaveCount(0);
  await releaseResponse(page, 1);
  await expect(setup).toBeEditable();
  await expect(setup).toHaveValue("pnpm install --frozen-lockfile");
});

test("a pending environment read cannot open the editor in another project", async ({ page }) => {
  const { panel } = await holdEnvironmentReads(page);
  await treeRow(page, "workspace:primary-2").click();
  await expect(page.locator('[data-tree-key="workspace:primary-2"]')).toHaveAttribute("aria-current", "page");
  await releaseResponse(page, 0);
  await expect(panel).toHaveCount(0);
});
