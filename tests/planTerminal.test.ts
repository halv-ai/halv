import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSession, AgentSessionCreateInput } from "../src/agentSessions.ts";
import { cliSessionResume } from "../src/cliSessionResume.ts";
import {
  conversationTerminalForSend,
  restartPlanTerminal,
} from "../src/planTerminal.ts";

function session(over: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "plan-pane",
    agentKind: "claude",
    laneKind: "claudeSubscription",
    mode: "terminal_embedded",
    projectId: 7,
    conversationId: "chat",
    cwd: "/fixture",
    pid: 1,
    status: "running",
    cliSessionId: "cli-1",
    customTitle: "My plan",
    createdAt: "2026-12-28T12:00:00Z",
    lastActiveAt: "2026-12-28T12:00:00Z",
    planReadOnly: true,
    ...over,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const none = new Set<string>();

const entries = (...sessions: AgentSession[]) =>
  sessions.map((item) => ({ session: item }));

test("a send outside Plan mode does not reuse a read-only Plan terminal", () => {
  const target = conversationTerminalForSend(entries(session()), "chat", "claude", none);
  assert.equal(target?.entry.session.id, "plan-pane");
  assert.equal(target?.restart, true);
});

test("a send uses the live terminal that has the saved permission", () => {
  const writable = session({ id: "writable", planReadOnly: undefined });
  const target = conversationTerminalForSend(entries(session(), writable), "chat", "claude", none);
  assert.equal(target?.entry.session.id, "writable");
  assert.equal(target?.restart, false);
});

test("a send skips ended, GUI, and unrelated sessions", () => {
  assert.equal(
    conversationTerminalForSend(
      entries(
        session({ status: "exited" }),
        session({ mode: "gui" }),
        session({ conversationId: "other" }),
      ),
      "chat",
      "claude",
      none,
    ),
    null,
  );
});

test("a send restarts only a read-only terminal of the conversation's agent", () => {
  const split = session({ id: "gemini-split", agentKind: "gemini", laneKind: "custom" });
  assert.equal(conversationTerminalForSend(entries(split), "chat", "claude", none), null);
  const target = conversationTerminalForSend(entries(split, session()), "chat", "claude", none);
  assert.equal(target?.entry.session.id, "plan-pane");
  assert.equal(target?.restart, true);
});

function steps(busy: boolean) {
  const calls: string[] = [];
  let launch: AgentSessionCreateInput | null = null;
  return {
    calls,
    launch: () => launch,
    steps: {
      busy: () => busy,
      busyMessage: () => "still planning",
      cannotResumeMessage: () => "cannot resume",
      stop: (id: string) => Promise.resolve(calls.push(`stop ${id}`)),
      waitForExit: (id: string) => Promise.resolve(calls.push(`exit ${id}`)),
      create: (input: AgentSessionCreateInput) => {
        calls.push("create");
        launch = input;
        return Promise.resolve(session({ id: "writable", planReadOnly: undefined }));
      },
      forget: (id: string) => Promise.resolve(calls.push(`forget ${id}`)),
      unfinished: new Set<string>(),
    },
  };
}

const launch = {
  lane: { kind: "claudeSubscription" as const },
  model: "opus",
  permissionMode: "skip_all",
  conversationId: "chat",
  conversationTitle: "Chat",
  fallbackTitle: "Claude Code",
};

test("the restart ends the read-only process, then resumes with the saved permission", async () => {
  const run = steps(false);
  const created = await restartPlanTerminal(session(), launch, run.steps);
  assert.equal(created.id, "writable");
  assert.deepEqual(run.calls, ["stop plan-pane", "exit plan-pane", "create", "forget plan-pane"]);
  assert.equal(run.launch()?.permissionMode, "skip_all");
  assert.equal(run.launch()?.resumeCliSessionId, "cli-1");
  assert.equal(run.launch()?.previousSessionId, "plan-pane");
  assert.equal(run.launch()?.titleState?.customTitle, "My plan");
});

test("a read-only turn that still runs refuses the send and keeps its terminal", async () => {
  const run = steps(true);
  await assert.rejects(restartPlanTerminal(session(), launch, run.steps), /still planning/);
  assert.deepEqual(run.calls, []);
});

const kimi = { agentKind: "kimi", laneKind: "kimiSubscription" } as const;
for (const [name, pane, lane] of [
  ["without a CLI session id", session({ ...kimi, cliSessionId: null }), { kind: "kimiSubscription" }],
  ["on another lane", session({ laneKind: "claudeApiKey" }), launch.lane],
] as const) {
  test(`a read-only terminal ${name} refuses the send and stays open`, async () => {
    const run = steps(false);
    await assert.rejects(restartPlanTerminal(pane, { ...launch, lane }, run.steps), /cannot resume/);
    assert.deepEqual(run.calls, []);
  });
}

for (const step of ["waitForExit", "create"] as const) {
  test(`the next send resumes the history when ${step} fails after the stop`, async () => {
    const run = steps(false);
    const failing = { ...run.steps, [step]: () => Promise.reject(new Error("not now")) };
    await assert.rejects(restartPlanTerminal(session(), launch, failing), /not now/);
    assert.equal(run.calls.includes("forget plan-pane"), false);

    const stopped = session({ status: "exited" });
    const geminiSplit = session({ id: "gemini", agentKind: "gemini", planReadOnly: undefined });
    const target = conversationTerminalForSend(
      entries(geminiSplit, stopped), "chat", "claude", run.steps.unfinished,
    );
    assert.equal(target?.entry.session.id, "plan-pane");
    assert.equal(target?.restart, true);

    run.calls.length = 0;
    await restartPlanTerminal(stopped, launch, run.steps);
    assert.deepEqual(run.calls, ["exit plan-pane", "create", "forget plan-pane"]);
    assert.equal(run.launch()?.resumeCliSessionId, "cli-1");
    assert.equal(run.steps.unfinished.size, 0);
  });
}

test("a row that Halv cannot forget does not fail the send", async () => {
  const run = steps(false);
  const created = await restartPlanTerminal(session(), launch, {
    ...run.steps,
    forget: () => Promise.reject(new Error("locked")),
  });
  assert.equal(created.id, "writable");
});

for (const agent of [
  { agentKind: "claude", laneKind: "claudeSubscription" },
  { agentKind: "codex", laneKind: "codexChatGpt" },
] as const) {
  const plan = session(agent);
  const agentLaunch = { ...launch, lane: { kind: agent.laneKind } };

  test(`a ${agent.agentKind} panel that mounts during the restart joins it`, async () => {
    const run = steps(false);
    const exit = deferred<undefined>();
    const sent = restartPlanTerminal(plan, agentLaunch, {
      ...run.steps,
      waitForExit: () => exit.promise,
    });
    const mounted = cliSessionResume.run(agent.agentKind, "cli-1", () =>
      Promise.reject(new Error("a second resume")));
    exit.resolve(undefined);
    assert.equal((await mounted).id, "writable");
    assert.equal((await sent).id, "writable");
    assert.equal(run.calls.filter((call) => call === "create").length, 1);
    assert.equal(cliSessionResume.running(agent.agentKind, "cli-1"), null);
  });

  test(`a ${agent.agentKind} send joins the resume of a panel`, async () => {
    const run = steps(false);
    const panel = deferred<AgentSession>();
    const resumed = cliSessionResume.run(agent.agentKind, "cli-1", () => panel.promise);
    const sent = restartPlanTerminal({ ...plan, status: "exited" }, agentLaunch, run.steps);
    panel.resolve(session({ ...agent, id: "panel", planReadOnly: undefined }));
    assert.equal((await sent).id, "panel");
    await resumed;
    assert.deepEqual(run.calls, ["forget plan-pane"]);
  });
}

test("a send restarts the session that a panel resumed read-only", async () => {
  const run = steps(false);
  const resumed = cliSessionResume.run("claude", "cli-1", () =>
    Promise.resolve(session({ id: "panel" })));
  const sent = restartPlanTerminal(session({ status: "exited" }), launch, run.steps);
  await resumed;
  assert.equal((await sent).id, "writable");
  assert.deepEqual(run.calls, ["stop panel", "exit panel", "create", "forget panel"]);
});

test("a panel and a send get the same error, and the next resume starts again", async () => {
  const run = steps(false);
  const panel = deferred<AgentSession>();
  const resumed = cliSessionResume.run("claude", "cli-1", () => panel.promise);
  const sent = restartPlanTerminal(session({ status: "exited" }), launch, run.steps);
  panel.reject(new Error("not now"));
  await assert.rejects(resumed, /not now/);
  await assert.rejects(sent, /not now/);
  assert.deepEqual(run.calls, []);
  assert.equal((await restartPlanTerminal(session({ status: "exited" }), launch, run.steps)).id, "writable");
});
