import { expect, test } from "@playwright/test";
import { continueInTerminal } from "./continueInTerminal";

// "Continue in terminal" ends the GUI session of a conversation and starts a
// terminal session (ADR 0007). Agent sessions then shows one row for it.
test("Agent sessions shows a conversation that continued in the terminal one time", async ({ page }) => {
  await page.goto("/ux-audit.html?scenario=normal&ghostty=off");
  const row = page.locator(".group button", { hasText: "Audit agent refactor" }).first();
  await row.waitFor({ timeout: 30_000 });
  await row.click();
  await page.evaluate(async () => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    // @ts-expect-error The dev server serves the source module.
    const { agentSessionStore } = await import("/src/agentSessions.ts");
    const conversations = await ipc.storage.listConversations();
    const idOf = (title: string) =>
      conversations.find((item: { title: string }) => item.title === title).id;
    const gui = (id: string, title: string, status: string) => ({
      id, agentKind: "codex", laneKind: "codexChatGpt", mode: "gui",
      projectId: 1, conversationId: idOf(title), conversationTitle: title,
      model: "gpt-5.6-sol", cwd: "/tmp/audit", pid: 41, status,
      cliSessionId: `${id}-thread`,
      createdAt: "2026-08-16T12:00:00Z", lastActiveAt: "2026-08-16T12:00:00Z",
    });
    const rows = [
      gui("gui-continued", "Audit agent refactor", "waiting_input"),
      gui("gui-old", "Release checklist", "exited"),
    ];
    const list = ipc.agent.sessionList;
    ipc.agent.sessionList = async (...args: unknown[]) => [
      ...rows.map((session) => ({ ...session })),
      ...await list(...args),
    ];
    const kill = ipc.agent.sessionKill;
    ipc.agent.sessionKill = async (args: { sessionId: string }) => {
      const session = rows.find((item) => item.id === args.sessionId);
      if (!session) return kill(args);
      session.status = "exited";
      return { ...session };
    };
    await agentSessionStore.refreshSessions();
    // The old session has the selection, as after a visit to its row.
    agentSessionStore.select("gui-continued");
  });

  await continueInTerminal(page);
  const sessions = () => page.evaluate(async () => {
    // @ts-expect-error The dev server serves the source module.
    const { agentSessionStore } = await import("/src/agentSessions.ts");
    const { entries } = agentSessionStore.getSnapshot();
    const { conversationId } = entries.find(
      (entry: { session: { id: string } }) => entry.session.id === "gui-continued",
    ).session;
    return entries
      .filter((entry: { session: { conversationId?: string } }) =>
        entry.session.conversationId === conversationId)
      .map((entry: { session: { mode: string; status: string } }) =>
        `${entry.session.mode} ${entry.session.status}`)
      .sort();
  });
  // The registry keeps the two sessions.
  await expect.poll(sessions).toEqual(["gui exited", "terminal_embedded running"]);

  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
  const list = page.locator(".agent-session-list");
  const continued = list.getByRole("listitem").filter({ hasText: "Audit agent refactor" });
  await expect(continued).toHaveCount(1);
  // The row that remains is the terminal, and it has the selection.
  await expect(continued).toHaveClass(/agent-session-list-row-selected/);
  await expect(page.locator(".agent-sessions-main .terminal-pane")).toHaveCount(1);

  // A GUI session that nothing continued keeps its row and still opens.
  const old = list.getByRole("listitem").filter({ hasText: "Release checklist" });
  await expect(old).toHaveCount(1);
  await old.locator(".agent-session-list-select").click();
  await expect(old).toHaveClass(/agent-session-list-row-selected/);
  await expect(page.locator(".agent-sessions-main").getByText("Release checklist").first()).toBeVisible();
});

// "Open agent terminal" uses the open conversation but starts a new CLI
// session. It continues nothing, so the ended GUI session keeps its row.
test("a new terminal in the same conversation keeps the row of an ended GUI session", async ({ page }) => {
  await page.goto("/ux-audit.html?scenario=normal&ghostty=off");
  const row = page.locator(".group button", { hasText: "Audit agent refactor" }).first();
  await row.waitFor({ timeout: 30_000 });
  await row.click();
  await page.evaluate(async () => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    // @ts-expect-error The dev server serves the source module.
    const { agentSessionStore } = await import("/src/agentSessions.ts");
    const title = "Audit agent refactor";
    const conversation = (await ipc.storage.listConversations())
      .find((item: { title: string }) => item.title === title);
    const ended = {
      id: "gui-ended", agentKind: "codex", laneKind: "codexChatGpt", mode: "gui",
      projectId: 1, conversationId: conversation.id, conversationTitle: title,
      model: "gpt-5.6-sol", cwd: "/tmp/audit", pid: 41, status: "exited",
      cliSessionId: "gui-ended-thread",
      createdAt: "2026-08-16T12:00:00Z", lastActiveAt: "2026-08-16T12:00:00Z",
    };
    const list = ipc.agent.sessionList;
    ipc.agent.sessionList = async (...args: unknown[]) => [{ ...ended }, ...await list(...args)];
    await agentSessionStore.refreshSessions();
  });

  await page.getByLabel("Workspace and application menu", { exact: true }).click();
  await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
  const overlay = page.locator(".agent-sessions-overlay");
  const rows = overlay.locator(".agent-session-list").getByRole("listitem")
    .filter({ hasText: "Audit agent refactor" });
  await expect(rows).toHaveCount(1);

  await overlay.getByRole("button", { name: /Open agent terminal/ }).click();
  const form = overlay.locator(".agent-session-new-form");
  await form.locator(".agent-session-agent-card", { hasText: "Codex" }).click();
  await form.getByRole("button", { name: "Open terminal", exact: true }).click();
  await expect(form).toHaveCount(0);

  await expect(rows).toHaveCount(2);
  // The new terminal has the selection. The old session still opens.
  const old = rows.filter({ has: page.getByTitle("Session stopped", { exact: true }) });
  await expect(old).toHaveCount(1);
  await expect(old).not.toHaveClass(/agent-session-list-row-selected/);
  await old.locator(".agent-session-list-select").click();
  await expect(old).toHaveClass(/agent-session-list-row-selected/);
});
