import assert from "node:assert/strict";
import test from "node:test";
import { mergeStaleSessions, restartChosen, type AccountRestartEntries } from "../src/accountRestart.ts";
import type { WalletRestartCheck, WalletStaleSession } from "../src/accountWallet.ts";
import type { AgentSession, AgentSessionCreateInput } from "../src/agentSessions.ts";
import { cliSessionResume } from "../src/cliSessionResume.ts";
import { terminalReplacement } from "../src/terminalReplacement.ts";
import { terminalStopping } from "../src/terminalStopping.ts";
import {
  conversationTerminalForSend,
  restartPlanTerminal,
  type UnfinishedPlanRestarts,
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

const none: UnfinishedPlanRestarts = new Map();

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

const ready: WalletRestartCheck = { blocker: null, fresh: false };

const accountSwitch = (nextAccountId: string): WalletStaleSession => ({
  sessionId: "plan-pane", provider: "claude", previousAccountId: "old", nextAccountId,
});

/** `checks` has the answer for each target. The key of the active account is "active". */
function steps(
  busy: boolean,
  checks: Record<string, WalletRestartCheck | Error> = { active: ready },
  notices: AccountRestartEntries = {},
  pin?: string,
) {
  const calls: string[] = [];
  let launch: AgentSessionCreateInput | null = null;
  return {
    calls,
    launch: () => launch,
    steps: {
      busy: () => busy,
      busyMessage: () => "still planning",
      cannotResumeMessage: () => "cannot resume",
      permissionChangedMessage: () => "the permission changed",
      check: (id: string, accountId = "active") => {
        calls.push(`check ${id} ${accountId}`);
        const answer = checks[accountId];
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      pinnedAccount: () => Promise.resolve(pin),
      restartChosen: (stale: WalletStaleSession) => restartChosen(notices[stale.sessionId], stale),
      chooseAccountMessage: () => "choose an account",
      blockedMessage: (blocker: string) => `blocked: ${blocker}`,
      stop: (id: string) => Promise.resolve(calls.push(`stop ${id}`)),
      waitForExit: (id: string) => Promise.resolve(calls.push(`exit ${id}`)),
      create: (input: AgentSessionCreateInput) => {
        calls.push("create");
        launch = input;
        return Promise.resolve(session({ id: "writable", planReadOnly: undefined }));
      },
      forget: (id: string) => Promise.resolve(calls.push(`forget ${id}`)),
      unfinished: new Map() as UnfinishedPlanRestarts,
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
  assert.deepEqual(run.calls, [
    "check plan-pane active", "stop plan-pane", "exit plan-pane", "create", "forget plan-pane",
  ]);
  assert.equal(run.launch()?.permissionMode, "skip_all");
  assert.equal(run.launch()?.resumeMissing, "fail");
  assert.equal(run.launch()?.accountId, undefined);
  assert.equal(run.launch()?.resumeCliSessionId, "cli-1");
  assert.equal(run.launch()?.previousSessionId, "plan-pane");
  assert.equal(run.launch()?.titleState?.customTitle, "My plan");
});

test("a read-only turn that still runs refuses the send and keeps its terminal", async () => {
  const run = steps(true);
  await assert.rejects(restartPlanTerminal(session(), launch, run.steps), /still planning/);
  assert.deepEqual(run.calls, []);
});

const refusals: [string, Record<string, WalletRestartCheck | Error>, RegExp][] = [
  ...(["signedOut", "accountFolderMissing", "transcriptMissing"] as const).map(
    (blocker): [string, Record<string, WalletRestartCheck>, RegExp] => [
      `the active account has ${blocker}`,
      { active: { blocker, fresh: false } },
      new RegExp(`blocked: ${blocker}`),
    ],
  ),
  [
    "the kept account is signed out",
    { active: { ...ready, keptAccountId: "old" }, old: { blocker: "signedOut", fresh: false } },
    /blocked: signedOut/,
  ],
  [
    "the user did not answer an account switch",
    { active: { ...ready, unansweredSwitch: accountSwitch("new") } },
    /choose an account/,
  ],
  ...(["signedOut", "accountFolderMissing", "transcriptMissing"] as const).map(
    (blocker): [string, Record<string, WalletRestartCheck>, RegExp] => [
      `an account switch has no answer and the active account has ${blocker}`,
      { active: { blocker, fresh: false, unansweredSwitch: accountSwitch("new") } },
      /choose an account/,
    ],
  ),
  ["the check fails", { active: new Error("no answer") }, /no answer/],
];
for (const [name, checks, message] of refusals) {
  test(`a send is refused and the terminal stays open when ${name}`, async () => {
    const run = steps(false, checks);
    await assert.rejects(restartPlanTerminal(session(), launch, run.steps), message);
    assert.equal(run.calls.every((call) => call.startsWith("check ")), true);
    assert.equal(run.steps.unfinished.size, 0);
    assert.equal(cliSessionResume.running("claude", "cli-1"), null);
  });
}

test("a turn that starts during the check refuses the send and keeps the terminal", async () => {
  const run = steps(false);
  let busy = false;
  await assert.rejects(
    restartPlanTerminal(session(), launch, {
      ...run.steps,
      busy: () => busy,
      check: () => {
        busy = true;
        return Promise.resolve(ready);
      },
    }),
    /still planning/,
  );
  assert.deepEqual(run.calls, []);
});

test("a terminal that ran no turn starts again, also on the send after a failed one", async () => {
  const run = steps(false, { active: { blocker: null, fresh: true } });
  await assert.rejects(
    restartPlanTerminal(session(), launch, {
      ...run.steps, create: () => Promise.reject(new Error("not now")),
    }),
    /not now/,
  );
  await restartPlanTerminal(session({ status: "exited" }), launch, run.steps);
  assert.equal(run.launch()?.resumeMissing, "startFresh");
});

test("a terminal that the user kept on its account stays on that account", async () => {
  const run = steps(false, {
    active: { blocker: "transcriptMissing", fresh: false, keptAccountId: "old" },
    old: ready,
  });
  await restartPlanTerminal(session(), launch, run.steps);
  assert.deepEqual(run.calls.slice(0, 3), [
    "check plan-pane active", "check plan-pane old", "stop plan-pane",
  ]);
  assert.equal(run.launch()?.accountId, "old");
  assert.equal(run.launch()?.resumeMissing, "fail");
});

const queued: AccountRestartEntries = {
  "plan-pane": { ...accountSwitch("new"), phase: "queued", error: null },
};

test("a send uses the active account after the user selected Restart", async () => {
  const checks = { active: { ...ready, unansweredSwitch: accountSwitch("new") } };
  const run = steps(false, checks, queued);
  await restartPlanTerminal(session(), launch, run.steps);
  assert.equal(run.calls.includes("stop plan-pane"), true);
  assert.equal(run.launch()?.accountId, undefined);

  const blocked = steps(false, { active: { ...checks.active, blocker: "signedOut" } }, queued);
  await assert.rejects(restartPlanTerminal(session(), launch, blocked.steps), /blocked: signedOut/);
  assert.deepEqual(blocked.calls, ["check plan-pane active"]);
});

test("another account switch refuses the send again after Keep or Restart", async () => {
  // Rust no longer names the kept account after another switch.
  const checks: Record<string, WalletRestartCheck> = {
    active: { ...ready, keptAccountId: "old" }, old: ready,
  };
  const kept = steps(false, checks);
  await restartPlanTerminal(session(), launch, kept.steps);
  assert.equal(kept.launch()?.accountId, "old");

  checks.active = { ...ready, unansweredSwitch: accountSwitch("third") };
  // The list of the panel can still have the answer to the earlier switch.
  for (const notices of [{}, queued, mergeStaleSessions(queued, [accountSwitch("third")])]) {
    const run = steps(false, checks, notices);
    await assert.rejects(restartPlanTerminal(session(), launch, run.steps), /choose an account/);
    assert.deepEqual(run.calls, ["check plan-pane active"]);
  }
});

test("a new sign-in of the same account does not refuse the send", async () => {
  // Rust reports no switch, and the notice of the panel still has no answer.
  const again = { ...accountSwitch("old"), phase: "ask", error: null } as const;
  const run = steps(false, { active: ready }, { "plan-pane": again });
  await restartPlanTerminal(session(), launch, run.steps);
  assert.equal(run.launch()?.accountId, undefined);
});

const onlyRustKnowsPin = new Error("claude_pane_has_pinned_account");

test("a send is refused and a pinned terminal stays open when its account cannot resume it", async () => {
  const answers: [WalletRestartCheck | Error, RegExp][] = [
    [{ blocker: "signedOut", fresh: false }, /blocked: signedOut/],
    [{ blocker: "accountFolderMissing", fresh: false }, /blocked: accountFolderMissing/],
    [{ blocker: "transcriptMissing", fresh: false }, /blocked: transcriptMissing/],
    // Rust never starts a pinned terminal without its transcript.
    [{ blocker: null, fresh: true }, /blocked: transcriptMissing/],
    [new Error("the account is gone"), /the account is gone/],
  ];
  for (const [answer, message] of answers) {
    const known = steps(false, { active: ready, old: answer });
    await assert.rejects(
      restartPlanTerminal(session({ pinnedAccountId: "old" }), launch, known.steps),
      message,
    );
    assert.deepEqual(known.calls, ["check plan-pane old"]);

    const late = steps(false, { active: onlyRustKnowsPin, old: answer }, {}, "old");
    await assert.rejects(restartPlanTerminal(session(), launch, late.steps), message);
    assert.deepEqual(late.calls, ["check plan-pane active", "check plan-pane old"]);
  }
});

/** The two ways to a pinned terminal: the session has the pin, or only Rust knows it. */
function pinnedRuns(pinnedPermissionMode: string) {
  const old = { ...ready, pinnedPermissionMode };
  return [
    { pane: session({ pinnedAccountId: "old" }), run: steps(false, { old }), checks: ["check plan-pane old"] },
    {
      pane: session(),
      run: steps(false, { active: onlyRustKnowsPin, old }, {}, "old"),
      checks: ["check plan-pane active", "check plan-pane old"],
    },
  ];
}

for (const [pinned, requested] of [
  ["ask", "skip_all"], ["skip_all", "ask"], ["skip_all", "default"], ["read_only", "on_request"],
] as const) {
  test(`a terminal pinned with ${pinned} refuses a send with ${requested} and stays open`, async () => {
    for (const { pane, run, checks } of pinnedRuns(pinned)) {
      await assert.rejects(
        restartPlanTerminal(pane, { ...launch, permissionMode: requested }, run.steps),
        /the permission changed/,
      );
      assert.deepEqual(run.calls, checks);
      assert.equal(run.steps.unfinished.size, 0);
      assert.equal(cliSessionResume.running("claude", "cli-1"), null);
    }
  });
}

for (const [pinned, requested] of [
  ["skip_all", "skip_all"], ["ask", "ask"], ["ask", "default"], ["default", "ask"],
  ["on_failure", "on-failure"], ["read_only", "read_only"], ["skip_all", "read_only"],
] as const) {
  test(`a terminal pinned with ${pinned} restarts for a send with ${requested}`, async () => {
    for (const { pane, run, checks } of pinnedRuns(pinned)) {
      await restartPlanTerminal(pane, { ...launch, permissionMode: requested }, run.steps);
      assert.deepEqual(run.calls, [
        ...checks, "stop plan-pane", "exit plan-pane", "create", "forget plan-pane",
      ]);
      assert.equal(run.launch()?.permissionMode, requested);
    }
  });
}

test("a permission that changes after a failed restart refuses the next send", async () => {
  for (const { pane, run } of pinnedRuns("skip_all")) {
    await assert.rejects(
      restartPlanTerminal(pane, launch, { ...run.steps, create: () => Promise.reject(new Error("not now")) }),
      /not now/,
    );
    const stopped = { ...pane, status: "exited" as const };
    run.calls.length = 0;
    const sendAsk = () => restartPlanTerminal(stopped, { ...launch, permissionMode: "ask" }, run.steps);
    await assert.rejects(sendAsk(), /the permission changed/);

    // The panel also resumes with the new permission, so its terminal is read-only.
    const resumed = cliSessionResume.run("claude", "cli-1", () =>
      Promise.resolve(session({ id: "panel", planReadOnly: undefined })));
    await assert.rejects(sendAsk(), /the permission changed/);
    await resumed;
    assert.deepEqual(run.calls, []);

    // The user sets the permission back.
    await restartPlanTerminal(stopped, launch, run.steps);
    assert.deepEqual(run.calls, ["exit plan-pane", "create", "forget plan-pane"]);
  }
});

test("a send is refused when Halv cannot find the pinned account", async () => {
  const run = steps(false, { active: onlyRustKnowsPin });
  await assert.rejects(restartPlanTerminal(session(), launch, run.steps), /cannot resume/);
  assert.deepEqual(run.calls, ["check plan-pane active"]);
});

test("a pinned Claude terminal and a lane without a wallet account still restart", async () => {
  const pinned = steps(false, { old: ready });
  await restartPlanTerminal(session({ pinnedAccountId: "old" }), launch, pinned.steps);
  const late = steps(false, { active: onlyRustKnowsPin, old: ready }, {}, "old");
  await restartPlanTerminal(session(), launch, late.steps);
  const apiKey = steps(false, {});
  await restartPlanTerminal(
    session({ laneKind: "claudeApiKey" }),
    { ...launch, lane: { kind: "claudeApiKey", credentialProfileId: "fixture" } },
    apiKey.steps,
  );
  for (const run of [pinned, late, apiKey]) {
    assert.deepEqual(run.calls.slice(-4), ["stop plan-pane", "exit plan-pane", "create", "forget plan-pane"]);
    assert.equal(run.launch()?.resumeMissing, undefined);
    assert.equal(run.launch()?.accountId, undefined);
  }
  assert.deepEqual(pinned.calls.slice(0, -4), ["check plan-pane old"]);
  assert.deepEqual(late.calls.slice(0, -4), ["check plan-pane active", "check plan-pane old"]);
  assert.deepEqual(apiKey.calls.slice(0, -4), []);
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

const closeTimeout = () => Promise.reject(new Error("failed to close terminal: timed out waiting for exit"));

/** The replacements that a panel hears about while `run` runs. */
async function heard(run: () => Promise<unknown>) {
  const events: [string, string | null][] = [];
  const unsubscribe = terminalReplacement.subscribe((...event) => events.push(event));
  try {
    await run();
  } finally {
    unsubscribe();
  }
  return events;
}

test("three sends to a CLI that ends after the limit of the stop share one new terminal", async () => {
  const run = steps(false);
  const exit = deferred<undefined>();
  const old = session({ id: "slow-pane" });
  const slow = { ...run.steps, stop: closeTimeout, waitForExit: () => exit.promise };
  const events = await heard(async () => {
    const sends = [1, 2, 3].map(() => restartPlanTerminal(old, launch, slow));
    await new Promise((resolve) => setTimeout(resolve));
    assert.equal(terminalReplacement.isPending("slow-pane"), true);
    assert.equal(terminalStopping.has("slow-pane"), true);
    assert.deepEqual(
      terminalReplacement.pendingFor({ id: "new", agentKind: "claude", conversationId: "chat" }),
      ["slow-pane"],
    );
    assert.deepEqual(terminalReplacement.pendingFor({ id: "new", agentKind: "codex", conversationId: "chat" }), []);
    exit.resolve(undefined);
    assert.deepEqual((await Promise.all(sends)).map(({ id }) => id), ["writable", "writable", "writable"]);
  });
  assert.deepEqual(events, [["slow-pane", "writable"]]);
  assert.equal(run.calls.filter((call) => call === "create").length, 1);
  assert.equal(terminalReplacement.isPending("slow-pane"), false);
  assert.equal(terminalReplacement.successorOf("slow-pane"), "writable");
  // The old terminal never comes back, so its pane still sends nothing.
  assert.equal(terminalStopping.has("slow-pane"), true);
});

test("sends that share one new terminal continue in their order", async () => {
  const run = steps(false);
  let forgets = 0;
  // Only the first forget has work to do. A later one ends sooner.
  const forget = () => new Promise<void>((resolve) => setTimeout(resolve, forgets++ === 0 ? 20 : 0));
  const old = session({ id: "ordered-pane" });
  const order: number[] = [];
  await Promise.all([1, 2, 3].map(async (send) => {
    await restartPlanTerminal(old, launch, { ...run.steps, forget });
    order.push(send);
  }));
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(forgets, 1);
});

test("a CLI that does not end fails the send, and the next send can replace it", async () => {
  const run = steps(false);
  const old = session({ id: "stuck-pane" });
  const events = await heard(() => assert.rejects(
    restartPlanTerminal(old, launch, {
      ...run.steps,
      stop: closeTimeout,
      waitForExit: () => Promise.reject(new Error("did not stop in time")),
    }),
    /did not stop in time/,
  ));
  assert.deepEqual(events, [["stuck-pane", null]]);
  assert.equal(run.calls.includes("create"), false);
  assert.equal(terminalReplacement.isPending("stuck-pane"), false);
  assert.equal(terminalStopping.has("stuck-pane"), false);
  assert.equal(run.steps.unfinished.has("stuck-pane"), true);
  assert.equal((await restartPlanTerminal(old, launch, run.steps)).id, "writable");
});

test("a stop that Halv cannot send leaves the terminal as it was", async () => {
  const run = steps(false);
  const events = await heard(() => assert.rejects(
    restartPlanTerminal(session({ id: "kept-pane" }), launch, {
      ...run.steps,
      stop: () => Promise.reject(new Error("no supervisor")),
    }),
    /no supervisor/,
  ));
  assert.deepEqual(events, []);
  assert.equal(run.calls.some((call) => call.startsWith("exit ")), false);
  assert.equal(terminalReplacement.isPending("kept-pane"), false);
  assert.equal(terminalStopping.has("kept-pane"), false);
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
  run.steps.unfinished.set("plan-pane", {});
  const sent = restartPlanTerminal(session({ status: "exited" }), launch, run.steps);
  await resumed;
  assert.equal((await sent).id, "writable");
  assert.deepEqual(run.calls, [
    "check panel active", "stop panel", "exit panel", "create", "forget panel", "forget plan-pane",
  ]);
  assert.equal(run.steps.unfinished.size, 0);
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
