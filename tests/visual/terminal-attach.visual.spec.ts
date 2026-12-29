import { continueInTerminal } from "./continueInTerminal";
import { expect, test, type Page } from "@playwright/test";
import type { AgentStatusEntry } from "../../src/agentPaneStatus";
import type { HarnessTerminalRestartWindow } from "../../src/harness/mock-ipc";
import type { ConversationSummary } from "../../src/types";

async function openInterruptedCodexPane(page: Page, failEveryAttempt: boolean) {
  await page.goto("/ux-audit.html?state=marketing-app-dark&ghostty=off");
  await expect(
    page.locator('.conversation-mode-surface .terminal-pane[data-terminal-scene-complete="true"]'),
  ).toHaveCount(3, { timeout: 20_000 });
  await page.clock.install();
  await page.evaluate(async (failEveryAttempt) => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    const original = ipc.terminal.attach;
    let attempts = 0;
    ipc.terminal.attach = (args: { sessionId: string }) => {
      if (args.sessionId.includes("codex")) {
        Reflect.set(window, "__codexAttachAttempts", ++attempts);
        if (attempts === 1 || failEveryAttempt) return new Promise(() => {});
      }
      return original(args);
    };
  }, failEveryAttempt);
  await page.locator('summary[aria-label="Workspace and application menu"]').click();
  await page.getByRole("button", { name: "Agent sessions", exact: true }).click();
  const pane = page.locator('.agent-sessions-overlay .terminal-pane[data-terminal-session-id*="codex"]');
  await expect(pane.getByText("Opening terminal…")).toBeVisible();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__codexAttachAttempts"))).toBe(1);
  return pane;
}

test("a stalled Codex snapshot reconnects to the same pane", { tag: "@main-only" }, async ({ page }) => {
  const pane = await openInterruptedCodexPane(page, false);
  const sessionId = await pane.getAttribute("data-terminal-session-id");

  await page.clock.fastForward(10_500);

  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(pane).toHaveAttribute("data-terminal-session-id", sessionId!);
  await expect(pane.getByText("Opening terminal…")).toHaveCount(0);
});

test("a Codex pane reports snapshots that time out twice", { tag: "@main-only" }, async ({ page }) => {
  const pane = await openInterruptedCodexPane(page, true);

  await page.clock.fastForward(10_500);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__codexAttachAttempts"))).toBe(2);
  await page.clock.fastForward(10_500);

  await expect(pane.getByText("Opening terminal…")).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "The terminal service did not answer in time." }).first()).toBeVisible();
});

for (const pending of ["attach", "replay", "attach timeout", "replay timeout"] as const) {
  test(`a new Codex tab shows its exit while ${pending} is pending`, { tag: "@main-only" }, async ({ page }) => {
    await page.goto("/ux-audit.html?state=workspace-tabs-dark&flags=projectTree,workspaceTabs,shellTabs&sidebar=projects&ghostty=off");
    await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "workspace-tabs-dark", { timeout: 20_000 });
    if (pending.endsWith("timeout")) await page.clock.install();
    await page.evaluate(async (pending) => {
      // @ts-expect-error The dev server serves the source module.
      const { ipc } = await import("/src/ipc.ts");
      const screen = "\r\naccount/read failed\r\n";
      let sessionId: string | undefined;
      let release!: () => void;
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const trace = { pending: false, attachCalls: 0, release, get sessionId() { return sessionId; } };
      Reflect.set(window, "__codexOpeningTrace", trace);

      const create = ipc.agent.terminalCreate;
      ipc.agent.terminalCreate = async (...args: Parameters<typeof create>) => {
        const result = await create(...args);
        sessionId = result.id;
        return result;
      };
      const attach = ipc.terminal.attach;
      ipc.terminal.attach = async (args: { sessionId: string }) => {
        if (args.sessionId !== sessionId) return attach(args);
        trace.attachCalls += 1;
        if (pending.startsWith("attach")) {
          trace.pending = true;
          await hold;
        }
        return { ...await attach(args), scrollback: screen };
      };
      if (pending.startsWith("replay")) {
        // Use the same optimized xterm module as TerminalPane.
        const source = await (await fetch("/src/components/TerminalPane.tsx")).text();
        const specifier = source.match(/from "([^"]*xterm[^"]*\.js[^"]*)"/)?.[1];
        if (!specifier) throw new Error("The pane's xterm module was not found");
        const { Terminal } = await import(specifier);
        const write = Terminal.prototype.write;
        Terminal.prototype.write = function (data: string | Uint8Array, callback?: () => void) {
          if (data !== screen || !callback) return write.call(this, data, callback);
          write.call(this, data, () => {
            trace.pending = true;
            void hold.then(callback);
          });
        };
      }
    }, pending);

    const strip = page.locator("[data-workspace-tab-strip]");
    await strip.getByRole("button", { name: "New tab", exact: true }).click();
    await page.getByRole("menu", { name: "New tab" }).locator(".workspace-tab-menu-label")
      .getByText("Codex", { exact: true }).click();
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "__codexOpeningTrace").pending)).toBe(true);
    const sessionId: string = await page.evaluate(() => Reflect.get(window, "__codexOpeningTrace").sessionId);
    const pane = page.locator(`.terminal-pane[data-terminal-session-id="${sessionId}"]`);
    await expect(pane.getByText("Opening terminal…", { exact: true })).toBeVisible();

    await page.evaluate(async (sessionId) => {
      // @ts-expect-error The dev server serves the source module.
      const { exitHarnessTerminal } = await import("/src/harness/mock-ipc.ts");
      await exitHarnessTerminal(sessionId, { exitCode: 1 });
    }, sessionId);
    const failure = pane.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true });
    await expect(failure).toBeVisible();
    await expect(pane).toHaveAttribute("data-terminal-scene-complete", "false");
    await expect(pane.getByText("Opening terminal…", { exact: true })).toHaveCount(0);

    if (pending === "attach timeout") {
      const attachCalls = () => page.evaluate(() => Reflect.get(window, "__codexOpeningTrace").attachCalls);
      await expect.poll(attachCalls).toBeGreaterThanOrEqual(2);
      const callsBeforeTimeout = await attachCalls();
      await page.clock.fastForward(10_500);
      await expect.poll(attachCalls).toBeGreaterThan(callsBeforeTimeout);
      await page.clock.fastForward(10_500);
      await expect(failure).toBeVisible();
      await expect(page.getByText("The terminal service did not answer in time.", { exact: true })).toHaveCount(0);
      return;
    }
    if (pending === "replay timeout") {
      await page.clock.fastForward(10_500);
      await expect(failure).toBeVisible();
      await expect(page.getByText("The terminal view did not finish drawing the terminal output in time.", { exact: true })).toHaveCount(0);
      await expect(pane).toHaveAttribute("data-terminal-scene-complete", "false");
      return;
    }

    await page.evaluate(() => Reflect.get(window, "__codexOpeningTrace").release());
    await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
    await expect(failure).toBeVisible();
    await expect(pane.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
  });
}

async function startReplayProbe(page: Page) {
  await page.goto("/ux-audit.html?state=workspace-tabs-dark&ghostty=off");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "workspace-tabs-dark", { timeout: 20_000 });
  await page.clock.install();
  await page.evaluate(async () => {
    // @ts-expect-error The dev server serves the test fixture.
    const { installTerminalReplayProbe } = await import("/tests/visual/terminalReplayProbe.tsx");
    const probe = installTerminalReplayProbe();
    Reflect.set(window, "__terminalReplayProbe", probe);
    probe.render();
  });
  const state = () => page.evaluate(() => Reflect.get(window, "__terminalReplayProbe").state());
  await expect.poll(async () => (await state()).pending).toBe(1);
  const pane = page.locator("#terminal-replay-probe .terminal-pane");
  await expect(pane.getByText("Opening terminal…", { exact: true })).toBeVisible();
  return { pane, state };
}

test("a missing xterm replay callback times out and releases the shell", { tag: "@main-only" }, async ({ page }) => {
  const { pane, state } = await startReplayProbe(page);
  await page.clock.fastForward(10_500);
  await expect.poll(async () => (await state()).errors).toEqual(["The terminal view did not finish drawing the terminal output in time."]);
  await expect(pane.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
  await pane.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type("pwd");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await state()).input.join("")).toBe("pwd\r");
  await page.evaluate(() => Reflect.get(window, "__terminalReplayProbe").release(0));
  expect((await state()).attached).toEqual([]);
});

test("a callback from a replaced xterm cannot drain or complete the new replay", { tag: "@main-only" }, async ({ page }) => {
  const { pane, state } = await startReplayProbe(page);
  // A saved view that becomes live again recreates xterm within the same React pane.
  await page.evaluate(() => Reflect.get(window, "__terminalReplayProbe").render("Saved output"));
  await expect(pane.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
  await page.evaluate(() => Reflect.get(window, "__terminalReplayProbe").render());
  await expect.poll(async () => (await state()).pending).toBe(2);
  await page.evaluate(async () => {
    const probe = Reflect.get(window, "__terminalReplayProbe");
    await probe.emitLive();
    probe.release(0);
  });
  expect(await state()).toMatchObject({ attached: [], errors: [], liveWrites: [] });
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "false");
  await expect(pane.getByText("Opening terminal…", { exact: true })).toBeVisible();

  await page.evaluate(() => Reflect.get(window, "__terminalReplayProbe").release(1));
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  expect(await state()).toMatchObject({
    attached: ["replay-probe-session"], errors: [], liveWrites: [1],
  });
});

// #758: Codex exits with 1 at each point of the opening. The tab must show
// the exit and its actions, never "Opening terminal…" or "Starting Codex…".
async function openCodexTabThatExits(page: Page, when: "before attach" | "after replay") {
  await page.goto("/ux-audit.html?state=workspace-tabs-dark&flags=projectTree,workspaceTabs,shellTabs&sidebar=projects&ghostty=off");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "workspace-tabs-dark", { timeout: 20_000 });
  await page.evaluate(async (when) => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    // @ts-expect-error The dev server serves the source module.
    const { exitHarnessTerminal } = await import("/src/harness/mock-ipc.ts");
    const trace: { sessionId?: string } = {};
    Reflect.set(window, "__codexExitTrace", trace);
    const create = ipc.agent.terminalCreate;
    ipc.agent.terminalCreate = async (...args: Parameters<typeof create>) => {
      const result = await create(...args);
      trace.sessionId = result.id;
      // The process ends before any pane or list knows its row.
      if (when === "before attach") {
        await exitHarnessTerminal(result.id, { exitCode: 1, lastScreen: "\r\nError: not logged in\r\n" });
      }
      return result;
    };
    if (when === "before attach") {
      // The panel list was read before the exit. It still names the row as
      // running, and the exit event came before the panel knew that row.
      const list = ipc.terminal.list;
      ipc.terminal.list = async (...args: Parameters<typeof list>) =>
        (await list(...args)).map((row: { id: string }) =>
          row.id === trace.sessionId
            ? { ...row, status: "running", exitCode: undefined, exitedAt: undefined }
            : row);
    }
  }, when);
  const strip = page.locator("[data-workspace-tab-strip]");
  await strip.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menu", { name: "New tab" }).locator(".workspace-tab-menu-label")
    .getByText("Codex", { exact: true }).click();
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__codexExitTrace").sessionId)).toBeTruthy();
  const sessionId: string = await page.evaluate(() => Reflect.get(window, "__codexExitTrace").sessionId);
  return { sessionId, body: page.locator('[data-workspace-tab-body][data-active="true"]') };
}

test("a Codex tab whose agent exits with 1 before the attach shows the exit", { tag: "@main-only" }, async ({ page }) => {
  const { sessionId, body } = await openCodexTabThatExits(page, "before attach");
  const pane = body.locator(`.terminal-pane[data-terminal-session-id="${sessionId}"]`);
  await expect(pane.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true })).toBeVisible();
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(body.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
  await expect(body.getByText("Starting Codex…", { exact: true })).toHaveCount(0);
});

test("a Codex tab whose agent exits with 1 after the replay shows the exit", { tag: "@main-only" }, async ({ page }) => {
  const { sessionId, body } = await openCodexTabThatExits(page, "after replay");
  const pane = body.locator(`.terminal-pane[data-terminal-session-id="${sessionId}"]`);
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  await page.evaluate(async (sessionId) => {
    // @ts-expect-error The dev server serves the source module.
    const { exitHarnessTerminal } = await import("/src/harness/mock-ipc.ts");
    await exitHarnessTerminal(sessionId, { exitCode: 1 });
  }, sessionId);
  await expect(pane.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true })).toBeVisible();
  await expect(body.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
  await expect(body.getByText("Starting Codex…", { exact: true })).toHaveCount(0);
});

// #776: a conversation whose terminal already exited goes on in the GUI.
// The app then switches it back to a terminal. The ended terminal must not
// hide the live GUI session, or the switch never starts a new terminal.
async function switchGuiConversationWithEndedTerminal(page: Page, newTerminalExits: boolean) {
  await page.goto("/ux-audit.html?state=workspace-tabs-dark&flags=projectTree,workspaceTabs,shellTabs&sidebar=projects&ghostty=off");
  await expect(page.locator("html")).toHaveAttribute("data-visual-ready", "workspace-tabs-dark", { timeout: 20_000 });
  await page.evaluate(async (newTerminalExits) => {
    // @ts-expect-error The dev server serves the source module.
    const { ipc } = await import("/src/ipc.ts");
    // @ts-expect-error The dev server serves the source module.
    const { exitHarnessTerminal } = await import("/src/harness/mock-ipc.ts");
    const trace = { created: [] as string[], killed: [] as string[], extra: [] as Record<string, unknown>[] };
    Reflect.set(window, "__guiSwitch", trace);
    const create = ipc.agent.terminalCreate;
    ipc.agent.terminalCreate = async (...args: Parameters<typeof create>) => {
      const result = await create(...args);
      trace.created.push(result.id);
      if (trace.created.length === 1 || newTerminalExits) {
        await exitHarnessTerminal(result.id, { exitCode: 1, lastScreen: "\r\naccount/read failed\r\n" });
      }
      return result;
    };
    const list = ipc.agent.sessionList;
    ipc.agent.sessionList = async (...args: Parameters<typeof list>) => [...trace.extra, ...await list(...args)];
    const kill = ipc.agent.sessionKill;
    ipc.agent.sessionKill = async (args: { sessionId: string }) => {
      trace.killed.push(args.sessionId);
      const extra = trace.extra.find((row) => row.id === args.sessionId);
      if (extra) {
        extra.status = "exited";
        return { ...extra };
      }
      return kill(args);
    };
  }, newTerminalExits);
  const strip = page.locator("[data-workspace-tab-strip]");
  await strip.getByRole("button", { name: "New tab", exact: true }).click();
  await page.getByRole("menu", { name: "New tab" }).locator(".workspace-tab-menu-label")
    .getByText("Codex", { exact: true }).click();
  const body = page.locator('[data-workspace-tab-body][data-active="true"]');
  await expect(body.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true })).toBeVisible();
  // The conversation goes on in the GUI after the terminal exited.
  await page.evaluate(async () => {
    // @ts-expect-error The dev server serves the source module.
    const { agentSessionStore } = await import("/src/agentSessions.ts");
    const trace = Reflect.get(window, "__guiSwitch");
    const ended = agentSessionStore.getSnapshot().entries
      .find((entry: { session: { id: string } }) => entry.session.id === trace.created[0]).session;
    const later = new Date(Date.parse(ended.createdAt) + 60_000).toISOString();
    trace.extra.push({
      ...ended,
      id: "gui-after-ended-terminal",
      mode: "gui",
      status: "waiting_input",
      cliSessionId: "gui-thread",
      laneKind: "codexChatGpt",
      exitCode: undefined,
      createdAt: later,
      lastActiveAt: later,
    });
    await agentSessionStore.refreshSessions();
  });
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__guiSwitch").killed)).toEqual(["gui-after-ended-terminal"]);
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__guiSwitch").created.length)).toBe(2);
  const sessionId: string = await page.evaluate(() => Reflect.get(window, "__guiSwitch").created[1]);
  return { body, pane: body.locator(`.terminal-pane[data-terminal-session-id="${sessionId}"]`) };
}

test("the GUI → terminal switch opens a new terminal after an earlier one exited", { tag: "@main-only" }, async ({ page }) => {
  const { body, pane } = await switchGuiConversationWithEndedTerminal(page, false);
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(pane.locator(".terminal-exit-card")).toHaveCount(0);
  await expect(body.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
});

test("the GUI → terminal switch shows the exit of its new terminal after an earlier one exited", { tag: "@main-only" }, async ({ page }) => {
  const { body, pane } = await switchGuiConversationWithEndedTerminal(page, true);
  await expect(pane.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true })).toBeVisible();
  await expect(body.getByText("Opening terminal…", { exact: true })).toHaveCount(0);
  await expect(body.getByText("Starting Codex…", { exact: true })).toHaveCount(0);
});

/** Sends a message that opens a terminal. Its agent stays silent. */
async function sendToSilentAgent(page: Page, text: string, exitsAtOnce = false) {
  await page.goto("/ux-audit.html?scenario=normal&ghostty=off");
  await openConversation(page, "Audit agent refactor");
  await continueInTerminal(page);
  await page.evaluate(async (path) => {
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const attach = ipc.terminal.attach;
    ipc.terminal.attach = async (args) => ({ ...await attach(args), sequence: 0, scrollback: "" });
  }, "/src/ipc.ts");
  if (exitsAtOnce) {
    await page.evaluate(async ({ ipcPath, mockPath }) => {
      const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
      const { exitHarnessTerminal } = (await import(mockPath)) as typeof import("../../src/harness/mock-ipc");
      const create = ipc.agent.terminalCreate;
      ipc.agent.terminalCreate = async (args) => {
        const session = await create(args);
        await exitHarnessTerminal(session.id, { exitCode: 1 });
        return session;
      };
    }, { ipcPath: "/src/ipc.ts", mockPath: "/src/harness/mock-ipc.ts" });
  }
  await composerField(page).fill(text);
  await page.getByRole("button", { name: "Send" }).first().click();
  const pane = page.locator(".terminal-pane");
  if (exitsAtOnce) return "";
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(composerField(page)).toHaveCount(0);
  return (await pane.getAttribute("data-terminal-session-id"))!;
}

const composerField = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });

async function openConversation(page: Page, title: string) {
  await page.locator(".group button", { hasText: title }).first().click({ timeout: 30_000 });
}

async function exitAgent(page: Page, sessionId: string) {
  await page.evaluate(async ({ path, sessionId }) => {
    const { exitHarnessTerminal } = (await import(path)) as typeof import("../../src/harness/mock-ipc");
    await exitHarnessTerminal(sessionId, { exitCode: 1 });
  }, { path: "/src/harness/mock-ipc.ts", sessionId });
}

const SILENT_EXIT = "Terminal failed to open — The agent terminal exited while opening.";

test("a message shows again under its terminal when the agent exits without output", async ({ page }) => {
  const sessionId = await sendToSilentAgent(page, "Check the release notes");
  await exitAgent(page, sessionId);
  await expect(page.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true })).toBeVisible();
  await expect(composerField(page)).toBeVisible();
  await expect(composerField(page)).toHaveValue("Check the release notes");
  await expect(page.getByText(SILENT_EXIT).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Edit queued message", exact: true })).toHaveCount(0);

  // A new opening ignores only sessions that are more than two seconds old.
  await page.waitForTimeout(2_500);
  await page.getByRole("button", { name: "Send" }).first().click();
  await expect(composerField(page)).toHaveCount(0);
  await expect(page.getByText(SILENT_EXIT).filter({ visible: true })).toHaveCount(0);
});

test("a message shows again under its terminal when the agent exits at once", async ({ page }) => {
  await sendToSilentAgent(page, "Check the release notes", true);
  await expect(page.locator(".terminal-exit-card").getByText("Process exited (1)", { exact: true })).toBeVisible();
  await expect(composerField(page)).toHaveValue("Check the release notes");
  await expect(page.getByText(SILENT_EXIT).filter({ visible: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Edit queued message", exact: true })).toHaveCount(0);
});

test("a message waits under its terminal when the agent exits while another conversation is open", async ({ page }) => {
  const sessionId = await sendToSilentAgent(page, "Check the release notes");
  await openConversation(page, "Streaming markdown polish");
  await composerField(page).fill("Other text");
  await exitAgent(page, sessionId);
  // The refusal comes with the next read of the terminal. Until then, a
  // return to the first conversation puts the message in its composer.
  await expect.poll(() => page.evaluate(async (path) => {
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    return (await ipc.storage.listHeldQueues()).map((item) => item.queue).join();
  }, "/src/ipc.ts")).toContain("Check the release notes");
  await expect(composerField(page)).toHaveValue("Other text");
  await openConversation(page, "Audit agent refactor");
  await expect(page.getByText("Check the release notes").filter({ visible: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Edit queued message", exact: true })).toBeVisible();
  await expect(page.getByText(SILENT_EXIT).filter({ visible: true })).toHaveCount(1);
});

/** Reports the turn of an agent, as its hooks do. */
async function reportTurn(page: Page, sessionId: string, status: AgentStatusEntry["status"], turnSeq: number) {
  await page.evaluate((entry) => {
    (window as Window & { __harnessSetAgentStatus?: (entry: AgentStatusEntry) => void }).__harnessSetAgentStatus!(entry);
  }, { sessionId, status, turnSeq, source: "hook", updatedAt: Date.now(), unread: false, waitSeq: 0 } satisfies AgentStatusEntry);
}

const queuedMessages = (page: Page) => page.getByRole("button", { name: "Edit queued message", exact: true });

/** Opens a terminal whose agent works on its first message while these messages wait. */
async function queueBehindTurn(page: Page, texts: string[]) {
  const ended = await sendToSilentAgent(page, "Check the release notes");
  await openConversation(page, "Streaming markdown polish");
  await exitAgent(page, ended);
  await expect.poll(() => page.evaluate(async (path) => {
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    return (await ipc.storage.listHeldQueues()).map((item) => item.queue).join();
  }, "/src/ipc.ts")).toContain("Check the release notes");
  await page.evaluate(async (path) => {
    const { ipc } = (await import(path)) as typeof import("../../src/ipc");
    const { attach, write } = ipc.terminal;
    const sent: string[] = [];
    Reflect.set(window, "__sent", sent);
    ipc.terminal.attach = async (args) => ({ ...await attach(args), sequence: 1, scrollback: "Ready" });
    ipc.terminal.write = (args) => {
      if (args.data !== "\r") sent.push(args.data);
      return write(args);
    };
  }, "/src/ipc.ts");
  // The conversation opens again with a new terminal, which takes the queue.
  await openConversation(page, "Audit agent refactor");
  const pane = page.locator(`.terminal-pane:not([data-terminal-session-id="${ended}"])`);
  await expect(pane).toHaveAttribute("data-terminal-scene-complete", "true");
  const agent = (await pane.getAttribute("data-terminal-session-id"))!;
  const sent = () => page.evaluate(() => Reflect.get(window, "__sent") as string[]);
  for (const text of texts) {
    await composerField(page).fill(text);
    await page.getByRole("button", { name: "Send message", exact: true }).click();
  }
  await expect.poll(sent).toEqual(["Check the release notes"]);
  await reportTurn(page, agent, "working", 1);
  await expect(queuedMessages(page)).toHaveCount(texts.length);
  return { agent, sent };
}

test("queued messages stay in view under the terminal and go out one turn at a time", async ({ page }) => {
  const { agent, sent } = await queueBehindTurn(page, ["Write the changelog", "Tag the release"]);
  const waits = page.getByText("Sends when the agent finishes its turn in the terminal.", { exact: true });
  const sendQueue = page.getByRole("button", { name: "Send queue", exact: true });
  await expect(waits).toBeVisible();
  await expect(sendQueue).toHaveCount(0);

  await reportTurn(page, agent, "done", 1);
  await expect.poll(sent).toEqual(["Check the release notes", "Write the changelog"]);
  await expect(queuedMessages(page)).toHaveCount(1);
  await reportTurn(page, agent, "working", 2);
  await reportTurn(page, agent, "interrupted", 2);
  await expect(page.getByText("The queue waits until you send again.", { exact: true })).toBeVisible();
  expect(await sent()).toHaveLength(2);

  await sendQueue.click();
  await expect.poll(sent).toEqual(["Check the release notes", "Write the changelog", "Tag the release"]);
  await expect(composerField(page)).toHaveCount(0);
});

/** The last queued message goes out while the user writes the next one. */
async function writeWhileQueueEmpties(page: Page) {
  const { agent, sent } = await queueBehindTurn(page, ["Write the changelog"]);
  await composerField(page).pressSequentially("Tag the");
  await reportTurn(page, agent, "done", 1);
  await expect.poll(sent).toEqual(["Check the release notes", "Write the changelog"]);
  await expect(queuedMessages(page)).toHaveCount(0);
  return sent;
}

test("the composer stays while the user writes and the last queued message goes out", async ({ page }) => {
  const sent = await writeWhileQueueEmpties(page);
  // The keys go to the element that has the focus.
  await page.keyboard.type(" release");
  await expect(composerField(page)).toHaveValue("Tag the release");
  await expect(composerField(page)).toBeFocused();
  await expect.poll(async () => (await savedConversation(page)).draft).toBe("Tag the release");

  await openConversation(page, "Streaming markdown polish");
  await expect(composerField(page)).toHaveValue("");
  await openConversation(page, "Audit agent refactor");
  await expect(composerField(page)).toHaveValue("Tag the release");

  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect.poll(sent).toEqual(["Check the release notes", "Write the changelog", "Tag the release"]);
  await expect(composerField(page)).toHaveCount(0);
});

test("the composer that the user empties stays until the focus leaves it", async ({ page }) => {
  await writeWhileQueueEmpties(page);
  await composerField(page).press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect.poll(async () => (await savedConversation(page)).draft).toBe("");
  await page.keyboard.type("Other text");
  await expect(composerField(page)).toHaveValue("Other text");

  await composerField(page).press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(composerField(page)).toBeFocused();
  await page.locator(".terminal-pane").filter({ visible: true }).last().click();
  await expect(composerField(page)).toHaveCount(0);
});

const RETURNED = "Check the release notes";
const RESTART_KEY = "terminal-attach-test:conversation";

const savedConversation = (page: Page) => page.evaluate(async (path) => {
  const { ipc } = (await import(path)) as typeof import("../../src/ipc");
  return (await ipc.storage.listConversations()).find((item) => item.title === "Audit agent refactor")!;
}, "/src/ipc.ts");

/** Loads the app again with this conversation, as its database would. The app opens the last conversation. */
async function restartWith(page: Page, change: Partial<ConversationSummary> = {}) {
  const conversation = { ...await savedConversation(page), ...change };
  await page.evaluate(({ key, conversation }) => {
    sessionStorage.setItem(key, JSON.stringify(conversation));
  }, { key: RESTART_KEY, conversation });
  await page.reload();
}

/** Counts the agents that start, and the text each one gets. They end at once while `exits` is set. */
async function installRestarts(page: Page, exits: boolean) {
  await page.addInitScript((key) => {
    const saved = sessionStorage.getItem(key);
    if (saved) {
      (window as HarnessTerminalRestartWindow).__harnessTerminalRestart = { conversation: JSON.parse(saved) as ConversationSummary };
    }
  }, RESTART_KEY);
  await page.addInitScript((exits) => {
    if (sessionStorage.getItem("agents-exit") === null) sessionStorage.setItem("agents-exit", String(exits));
    Reflect.set(window, "__prompts", []);
    Reflect.set(window, "__watchAgents", async (ipcPath: string, mockPath: string) => {
      const { ipc } = (await import(ipcPath)) as typeof import("../../src/ipc");
      const { exitHarnessTerminal } = (await import(mockPath)) as typeof import("../../src/harness/mock-ipc");
      const attach = ipc.terminal.attach;
      const create = ipc.agent.terminalCreate;
      const silent = new Set<string>();
      ipc.terminal.attach = async (args) => {
        const result = await attach(args);
        return silent.has(args.sessionId) ? { ...result, scrollback: "" } : result;
      };
      ipc.agent.terminalCreate = async (args) => {
        const session = await create(args);
        (Reflect.get(window, "__prompts") as unknown[]).push([args.agentKind, args.initialPrompt ?? null]);
        if (sessionStorage.getItem("agents-exit") === "true") {
          silent.add(session.id);
          await exitHarnessTerminal(session.id, { exitCode: 1 });
        }
        return session;
      };
    });
  }, exits);
  await page.route("**/src/harness/entry.ts", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const install = "installUxAuditHarness(selection);";
    expect(body).toContain(install);
    await route.fulfill({
      response,
      body: body.replace(install, `${install}\n  await window.__watchAgents("/src/ipc.ts", "/src/harness/mock-ipc.ts");`),
    });
  });
}

const agentsExit = (page: Page, exits: boolean) =>
  page.evaluate((exits) => sessionStorage.setItem("agents-exit", String(exits)), exits);
const prompts = (page: Page) => page.evaluate(() => Reflect.get(window, "__prompts") as [string, string | null][]);

const AGENTS = {
  claude: { model: "claude-opus-5-5", agentBackend: "claude_session", agentSessionModel: "claude-opus-5-5" },
  codex: {},
} satisfies Record<string, Partial<ConversationSummary>>;

async function sendToAgent(page: Page, agent: keyof typeof AGENTS, exits: boolean) {
  await installRestarts(page, exits);
  await page.goto("/ux-audit.html?scenario=normal&ghostty=off");
  await expect(page.locator(".group button", { hasText: "Audit agent refactor" }).first()).toBeVisible({ timeout: 30_000 });
  await restartWith(page, AGENTS[agent]);
  await openConversation(page, "Audit agent refactor");
  await continueInTerminal(page);
  await composerField(page).fill(RETURNED);
  await page.getByRole("button", { name: "Send" }).first().click();
}

/** An agent ends without output, so its message is back in the composer. Its pane stays open. */
async function returnMessage(page: Page, agent: keyof typeof AGENTS) {
  await sendToAgent(page, agent, true);
  await expect(page.locator(".terminal-exit-card")).toBeVisible();
  await expect(composerField(page)).toHaveValue(RETURNED);
  expect(await prompts(page)).toEqual([[agent, RETURNED]]);
  await expect.poll(async () => (await savedConversation(page)).draft).toBe(RETURNED);
}

async function expectTerminalWithoutComposer(page: Page) {
  await expect(page.locator(".terminal-pane")).toHaveCount(1);
  await expect(page.locator(".terminal-pane")).toHaveAttribute("data-terminal-scene-complete", "true");
  await expect(composerField(page)).toHaveCount(0);
}

for (const agent of ["claude", "codex"] as const) {
  test(`a returned message is in the composer after a restart while ${agent} still fails`, async ({ page }) => {
    await returnMessage(page, agent);
    await restartWith(page);
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    await expect(composerField(page)).toHaveValue(RETURNED);
    await expect(page.getByRole("button", { name: "Edit queued message", exact: true })).toHaveCount(0);
    expect((await prompts(page)).filter(([, prompt]) => prompt)).toEqual([]);
  });

  test(`a returned message goes out once after a restart when ${agent} works again`, async ({ page }) => {
    await returnMessage(page, agent);
    await agentsExit(page, false);
    await restartWith(page);
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    await expect(composerField(page)).toHaveValue(RETURNED);
    await expect(page.getByText(SILENT_EXIT).filter({ visible: true })).toHaveCount(0);
    await page.evaluate(async (path) => {
      const { ipc } = (await import(path)) as typeof import("../../src/ipc");
      const write = ipc.terminal.write;
      const written: string[] = [];
      Reflect.set(window, "__written", written);
      ipc.terminal.write = (args) => { written.push(args.data); return write(args); };
    }, "/src/ipc.ts");
    await page.getByRole("button", { name: "Send" }).first().click();
    await expect(composerField(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate((text) =>
      (Reflect.get(window, "__written") as string[]).filter((data) => data === text).length, RETURNED)).toBe(1);
    await expect.poll(async () => (await savedConversation(page)).draft).toBe("");

    await restartWith(page);
    await expectTerminalWithoutComposer(page);
  });
}

test("the composer of a returned message stays when its text is deleted, until the next restart", async ({ page }) => {
  await returnMessage(page, "codex");
  await agentsExit(page, false);
  await restartWith(page);
  await expect(composerField(page)).toHaveValue(RETURNED);
  await composerField(page).fill("");
  await expect.poll(async () => (await savedConversation(page)).draft).toBe("");
  await expect(composerField(page)).toBeVisible();
  await composerField(page).fill("Other text");
  await expect(composerField(page)).toHaveValue("Other text");
  await composerField(page).fill("");
  await expect.poll(async () => (await savedConversation(page)).draft).toBe("");

  await restartWith(page);
  await expectTerminalWithoutComposer(page);
  await restartWith(page, { draft: "Ordinary draft" });
  await expectTerminalWithoutComposer(page);
});

test("an ordinary draft does not open the composer over a live terminal after a restart", async ({ page }) => {
  await sendToAgent(page, "codex", false);
  await expectTerminalWithoutComposer(page);
  await expect.poll(async () => (await savedConversation(page)).draft).toBe("");
  await restartWith(page, { draft: "Ordinary draft" });
  await expectTerminalWithoutComposer(page);
});
