import { expect, test, type Page } from "@playwright/test";

type Runtime = typeof import("../../src/i18n/runtime.tsx");

async function setLocale(page: Page, locale: Parameters<Runtime["setActiveLocale"]>[0]) {
  await page.evaluate(async (locale) => {
    const path = "/src/i18n/runtime.tsx";
    const { setActiveLocale } = await import(path) as Runtime;
    setActiveLocale(locale);
  }, locale);
}

async function prepareTask(page: Page, goal = "Understand this project") {
  await page.getByRole("radio", { name: new RegExp(goal) }).check();
  await page
    .getByRole("button", { name: "Choose a project folder", exact: true })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Your first task", exact: true }),
  ).toBeVisible();
}

test("a new user can connect, choose a task, edit it, and reach a completed reply", async ({
  page,
}, testInfo) => {
  await page.goto("/ux-audit.html?state=welcome");
  await expect(
    page.getByText("More getting it done.", { exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("01-welcome.png") });
  await page
    .getByRole("button", { name: "Let's try it on my project" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Bring the account you already use." }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Add GLM key" })).toHaveCount(
    0,
  );
  await page.screenshot({ path: testInfo.outputPath("02-connect.png") });
  await page
    .getByRole("button", { name: "Sign in with ChatGPT", exact: true })
    .click();
  await page.getByRole("button", { name: "Choose my first task" }).click();
  await expect(
    page.getByRole("heading", { name: "Make this useful for you." }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("03-choose-task.png") });
  await prepareTask(page, "Find a quick win");
  const prompt = page.getByRole("textbox", {
    name: "Your first task",
    exact: true,
  });
  await expect(prompt).toHaveValue(/one small, useful improvement/);
  await prompt.fill(
    "Review the README and suggest one small improvement. Do not edit files.",
  );
  await page.getByText(/Run in .* · change/).click();
  await page.getByRole("button", { name: "Chat mode" }).click();
  await page.getByText(/Run in .* · change/).click();
  await page.screenshot({ path: testInfo.outputPath("04-ready.png") });
  await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    const original = ipc.chat.send;
    ipc.chat.send = async (args) => {
      (window as any).__firstTaskRequest = args;
      (window as any).__taskSendCount = ((window as any).__taskSendCount ?? 0) + 1;
      return original(args);
    };
  });
  await page.getByRole("button", { name: "Run my first task" }).click();
  await expect(
    page.getByText("Your first result. Your next move.", { exact: true }),
  ).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("halv.guidedFirstTask")),
    )
    .toBe("completed");
  const request = await page.evaluate(() => (window as any).__firstTaskRequest);
  expect(request.agentMode).toBe(true);
  expect(request.approvalPolicy).toBe("read_only");
  expect(request.projectId).toBeGreaterThan(0);
  expect(request.model).toMatch(/^gpt-/);
  await page.screenshot({ path: testInfo.outputPath("05-first-result.png") });
  await page.getByRole("button", { name: "Plan my next step" }).click();
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue(/small implementation plan/);
  await expect(
    page.getByText("Your first result. Your next move.", { exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  // ADR 0021: the Halv Cloud offer never blocks the chat. The second send
  // goes through, and the offer is an inline card, never a dialog.
  await expect
    .poll(() => page.evaluate(() => (window as any).__taskSendCount))
    .toBe(2);
  const pitch = page.getByRole("region", {
    name: "Try Halv Cloud free for 7 days",
    exact: true,
  });
  await expect(pitch).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    pitch.getByRole("button", { name: "Keep going without it", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("05b-cloud-pitch.png") });
  // The payoff line of the card follows the app language, as the rest of
  // the card does (task #2273).
  const payoff = page
    .getByRole("region", { name: /Halv Cloud/ })
    .locator(".space-y-1 > p")
    .first();
  const english = await payoff.innerText();
  expect(english).toMatch(/^(Halv |This reply)/);
  await setLocale(page, "pt-BR");
  await expect(payoff).not.toHaveText(english);
  await expect(payoff).toHaveText(/^(O Halv |Esta resposta)/);
  await page.screenshot({ path: testInfo.outputPath("05c-cloud-pitch-pt-BR.png") });
  await setLocale(page, "en");
  await pitch
    .getByRole("button", { name: "Sign in to start my trial", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Back to chat", exact: true }).click();
  await expect(pitch).toBeVisible();
  await pitch
    .getByRole("button", { name: "Keep going without it", exact: true })
    .click();
  await expect(pitch).toHaveCount(0);
  expect(
    await page.evaluate(() => localStorage.getItem("halv.cloudPitchDismissed")),
  ).toBe("1");
  expect(await page.evaluate(() => (window as any).__taskSendCount)).toBe(2);
});

// A new user connects Claude Code in the gate. The model list of the
// launch had no Claude model, so the gate must reload it before the
// composer opens (the crash "Halv could not open this window").
async function openOwnQuestionComposer(page: Page, addFolder: boolean) {
  await page.getByRole("button", { name: /Choose my first task/ }).click();
  await expect(
    page.getByRole("heading", { name: "Make this useful for you." }),
  ).toBeVisible();
  if (addFolder) {
    await page.getByRole("button", { name: /^Add folder/ }).first().click();
    await page.locator("#project-path-input").fill("/Users/auditor/Projects/qa-repo");
    await page.getByRole("button", { name: "Add folder", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Make this useful for you." }),
    ).toBeVisible();
  }
  await page
    .getByRole("button", { name: "I'll start with my own question", exact: true })
    .click();
}

async function expectClaudeComposer(page: Page, pageErrors: string[]) {
  await expect(
    page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Halv could not open this window.", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Response options: Opus 5\.5/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Connect ChatGPT", exact: true }),
  ).toHaveCount(0);
  expect(pageErrors).toEqual([]);
}

function collectPageErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

for (const addFolder of [false, true]) {
  test(`a Claude Code install in the gate opens the composer with Claude (${addFolder ? "after Add folder" : "no folder"})`, async ({
    page,
  }, testInfo) => {
    const pageErrors = collectPageErrors(page);
    await page.goto(
      "/ux-audit.html?state=connect-gate-claude-missing&flags=projectTree,workspaceTabs,shellTabs",
    );
    await page.getByRole("button", { name: "Install Claude Code" }).click();
    await openOwnQuestionComposer(page, addFolder);
    await expectClaudeComposer(page, pageErrors);
    await page.screenshot({
      path: testInfo.outputPath(`claude-install-composer-${addFolder ? "folder" : "no-folder"}.png`),
    });
  });
}

test("a Claude Code login in the gate opens the composer with Claude", async ({
  page,
}, testInfo) => {
  const pageErrors = collectPageErrors(page);
  await page.goto(
    "/ux-audit.html?state=connect-gate-claude-signed-out&flags=projectTree,workspaceTabs,shellTabs",
  );
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await page
    .getByRole("button", { name: "Close terminal panel", exact: true })
    .first()
    .click();
  await openOwnQuestionComposer(page, false);
  await expectClaudeComposer(page, pageErrors);
  await page.screenshot({
    path: testInfo.outputPath("claude-login-composer.png"),
  });
});

test("a focus refresh does not let the user pass the gate before the models arrive", async ({ page }) => {
  const pageErrors = collectPageErrors(page);
  await page.goto("/ux-audit.html?state=connect-gate-claude-signed-out&flags=projectTree,workspaceTabs,shellTabs");
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.locator('[data-terminal-session-id^="audit-claude-login-"]')).toHaveCount(1);

  // Login signs in Claude in the harness. Focus reports the new lanes
  // while the model list is still in flight.
  await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts" as string);
    const listModels = ipc.chat.listModels;
    ipc.chat.listModels = async () => {
      await new Promise<void>((resolve) => {
        Object.assign(window, { releaseGateModels: resolve });
      });
      return listModels();
    };
    window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(() => page.evaluate(() => "releaseGateModels" in window)).toBe(true);
  // Give the immediate lane response a render while the models are held.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByRole("button", { name: /Choose my first task/ })).toHaveCount(0);

  await page.evaluate(() => (window as Window & { releaseGateModels: () => void }).releaseGateModels());
  await openOwnQuestionComposer(page, false);
  await expectClaudeComposer(page, pageErrors);
});

// The login ends on its own (exit 0): the gate closes the login panel
// and reloads the models, so the composer opens with Claude.
test("a Claude Code login in the gate that exits closes the panel and opens the composer with Claude", async ({
  page,
}) => {
  const pageErrors = collectPageErrors(page);
  await page.goto(
    "/ux-audit.html?state=connect-gate-claude-signed-out&flags=projectTree,workspaceTabs,shellTabs",
  );
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  const pane = page.locator('[data-terminal-session-id^="audit-claude-login-"]');
  await expect(pane).toHaveCount(1);
  const loginId = (await pane.getAttribute("data-terminal-session-id"))!;
  await page.evaluate(async (id) => {
    const modulePath = "/src/harness/mock-ipc.ts";
    const { exitHarnessTerminal } = await import(modulePath);
    await exitHarnessTerminal(id, { exitCode: 0 });
  }, loginId);
  await expect(pane).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Close terminal panel", exact: true }),
  ).toHaveCount(0);
  await openOwnQuestionComposer(page, false);
  await expectClaudeComposer(page, pageErrors);
});

test("changing folders preserves the edited task and empty tasks cannot run", async ({
  page,
}) => {
  await page.goto("/ux-audit.html?state=first-run-fresh");
  await prepareTask(page, "Find a test gap");
  const prompt = page.getByRole("textbox", {
    name: "Your first task",
    exact: true,
  });
  await expect(prompt).toHaveValue(/test configuration/);
  await prompt.fill("My custom read-only question");
  await page
    .getByRole("button", { name: "Change folder", exact: true })
    .click();
  await expect(prompt).toHaveValue("My custom read-only question");
  await prompt.fill("   ");
  await expect(
    page.getByRole("button", { name: "Run my first task" }),
  ).toBeDisabled();
});

test("connection failure keeps a retry and alternative providers accessible", async ({
  page,
}) => {
  await page.goto("/ux-audit.html?state=connect-gate-failed");
  await expect(page.getByRole("alert")).toContainText(
    "ChatGPT connection was not completed",
  );
  await expect(
    page.getByRole("button", { name: "Sign in with ChatGPT", exact: true }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Kimi, GLM, or Grok" }).click();
  await expect(page.getByRole("button", { name: "Add GLM key" })).toBeVisible();
});

test("the first task fits a compact desktop window", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 900, height: 650 });
  await page.goto("/ux-audit.html?state=first-run-codex");
  await expect(
    page.getByRole("button", { name: "Choose a project folder", exact: true }),
  ).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("06-compact.png") });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test("a failed first task can retry without a false completion", async ({
  page,
}) => {
  await page.goto("/ux-audit.html?state=first-run-fresh");
  await prepareTask(page);
  await page.getByText(/Run in .* · change/).click();
  await page.getByRole("button", { name: "Chat mode" }).click();
  await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    const original = ipc.chat.send;
    ipc.chat.send = async (...args) => {
      ipc.chat.send = original;
      throw new Error("Connection interrupted. Please try again.");
    };
  });
  await page.getByRole("button", { name: "Run my first task" }).click();
  const guide = page.getByRole("region", { name: "First task progress" });
  await expect(guide).toContainText("Let's get this task working.");
  expect(
    await page.evaluate(() => localStorage.getItem("halv.guidedFirstTask")),
  ).not.toBe("completed");
  await guide.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(guide).toContainText("Your first result. Your next move.", {
    timeout: 30_000,
  });
  await expect
    .poll(() =>
      page.evaluate(() => localStorage.getItem("halv.guidedFirstTask")),
    )
    .toBe("completed");
});

test("Pro prepares the next task in the same terminal and Enter reaches the terminal", async ({ page }, testInfo) => {
  await page.goto("/ux-audit.html?state=first-run-codex&ghostty=off");
  await expect(page.getByRole("radio", { name: /Find a quick win/ })).toBeChecked();
  await prepareTask(page, "Find a quick win");
  await page.getByText(/Run in .* · change/).click();
  await page.getByRole("button", { name: /^Agent terminal/ }).click();
  await page.getByRole("button", { name: "Run my first task" }).click();
  const pane = page.locator('.terminal-pane:visible').first();
  await expect(pane).toBeVisible();
  const sessionId = (await pane.getAttribute("data-terminal-session-id"))!;
  await page.evaluate(async (sessionId) => {
    const { emitHarnessEvent } = await import("/src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-session-event", { sessionId,
      event: { type: "embeddedTurnStarted", turnId: "guided-first" } });
    await emitHarnessEvent("agent-session-event", { sessionId,
      event: { type: "embeddedTurnFinished", turnId: "guided-first", outcome: "completed" } });
    (window as any).__harnessTerminalWrites = [];
  }, sessionId);
  const guide = page.getByRole("region", { name: "First task progress" });
  await expect(guide).toContainText("Your first result. Your next move.");
  await guide.getByRole("button", { name: "Prepare next task", exact: true }).click();
  await guide.getByRole("textbox", { name: "Next task", exact: true }).fill("Review the proposed fix\nwithout changing files.");
  await page.screenshot({ path: testInfo.outputPath("onboarding-next-task.png"), fullPage: true });
  await guide.getByRole("button", { name: "Prepare in terminal", exact: true }).click();
  await expect(guide).toHaveCount(0);
  const writes = await page.evaluate(() => (window as any).__harnessTerminalWrites);
  expect(writes).toHaveLength(1);
  expect(writes[0].sessionId).toBe(sessionId);
  expect(writes[0].data).toContain("Review the proposed fix without changing files.");
  expect(writes[0].data).not.toMatch(/[\r\n]/);
  // ADR 0021: the Halv Cloud offer never blocks a terminal. Enter goes to
  // the PTY of the same session, and no dialog opens.
  await pane.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => page.evaluate(() => (window as any).__harnessTerminalWrites))
    .toEqual([...writes, { sessionId, data: "\r" }]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("an aborted Pro task never counts as onboarding completion", async ({ page }) => {
  await page.goto("/ux-audit.html?state=first-run-codex&ghostty=off");
  await prepareTask(page);
  await page.getByText(/Run in .* · change/).click();
  await page.getByRole("button", { name: /^Agent terminal/ }).click();
  await page.getByRole("button", { name: "Run my first task" }).click();
  const pane = page.locator('.terminal-pane:visible').first();
  await expect(pane).toBeVisible();
  const sessionId = (await pane.getAttribute("data-terminal-session-id"))!;
  await page.evaluate(async (sessionId) => {
    const { emitHarnessEvent } = await import("/src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-session-event", { sessionId,
      event: { type: "embeddedTurnStarted", turnId: "aborted-first" } });
    await emitHarnessEvent("agent-session-event", { sessionId,
      event: { type: "embeddedTurnFinished", turnId: "aborted-first", outcome: "aborted" } });
  }, sessionId);
  await expect(page.getByRole("region", { name: "First task progress" })).toContainText("Let's get this task working.");
  expect(await page.evaluate(() => localStorage.getItem("halv.guidedFirstTask"))).not.toBe("completed");
  await page.getByRole("region", { name: "First task progress" })
    .getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.getByText("Your first result. Your next move.", { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("halv.guidedFirstTask"))).not.toBe("completed");
  await page.evaluate(async (sessionId) => {
    const { emitHarnessEvent } = await import("/src/harness/mock-ipc.ts");
    await emitHarnessEvent("agent-session-event", { sessionId,
      event: { type: "embeddedTurnStarted", turnId: "retry-first" } });
    await emitHarnessEvent("agent-session-event", { sessionId,
      event: { type: "embeddedTurnFinished", turnId: "retry-first", outcome: "completed" } });
  }, sessionId);
  await expect(page.getByRole("region", { name: "First task progress" }))
    .toContainText("Your first result. Your next move.");
});

// The signed macOS package smoke of 1.4.0 (#1422): on a new profile the card
// showed "Agent terminal", but the draft was saved as a chat, so Run sent the
// task to the chat path and no terminal opened.
test("on a new profile the first task runs in the agent terminal that its card shows", async ({ page }) => {
  await page.goto("/ux-audit.html?state=first-run-new-profile&ghostty=off");
  await page.evaluate(async () => {
    const { ipc } = await import("/src/ipc.ts");
    const w = window as any;
    w.__draftModes = [];
    w.__chatSends = 0;
    w.__terminalPrompts = [];
    const createDraft = ipc.storage.createConversationDraft;
    ipc.storage.createConversationDraft = async (args) => {
      w.__draftModes.push(args.mode);
      return createDraft(args);
    };
    const send = ipc.chat.send;
    ipc.chat.send = async (args) => {
      w.__chatSends += 1;
      return send(args);
    };
    const terminalCreate = ipc.agent.terminalCreate;
    ipc.agent.terminalCreate = async (args) => {
      w.__terminalPrompts.push(args.initialPrompt ?? null);
      return terminalCreate(args);
    };
  });
  await prepareTask(page, "Find a quick win");
  await expect(page.getByText(/Run in .* · change/)).toHaveText(
    "Run in Agent terminal · change",
  );
  await page
    .getByRole("textbox", { name: "Your first task", exact: true })
    .fill("Halv smoke prompt 1422");
  await page.getByRole("button", { name: "Run my first task" }).click();
  await expect(page.locator(".terminal-pane:visible").first()).toBeVisible();
  const calls = await page.evaluate(() => {
    const w = window as any;
    return {
      draftModes: w.__draftModes,
      chatSends: w.__chatSends,
      terminalPrompts: w.__terminalPrompts,
    };
  });
  expect(calls.draftModes).toEqual(["agent"]);
  expect(calls.chatSends).toBe(0);
  expect(calls.terminalPrompts).toEqual(["Halv smoke prompt 1422"]);
});
