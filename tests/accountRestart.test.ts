import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  accountRestartSummary,
  createAccountRestartStore,
  endedSessionIds,
  mergeStaleSessions,
  nextRestartablePane,
  paneRestartMessages,
  restartChosen,
  restartPaneOnActiveAccount,
  waitForTerminalExit,
  type AccountRestartEntry,
  type PaneRestartSteps,
} from "../src/accountRestart.ts";
// @ts-expect-error Node's test runner needs the source extension.
import type { WalletStaleSession } from "../src/accountWallet.ts";

function stale(
  sessionId: string,
  provider: "claude" | "codex" = "codex",
  nextAccountId: string | null = "lab",
): WalletStaleSession {
  return { sessionId, provider, previousAccountId: "ops", nextAccountId };
}

function entry(
  sessionId: string,
  phase: AccountRestartEntry["phase"],
  provider: "claude" | "codex" = "codex",
): AccountRestartEntry {
  return { ...stale(sessionId, provider), phase, error: null };
}

test("a pane keeps its answer while the target account stays the same", () => {
  const current = {
    queued: entry("queued", "queued"),
    asked: entry("asked", "ask"),
    restarting: entry("restarting", "restarting"),
    closed: entry("closed", "ask"),
  };
  const merged = mergeStaleSessions(current, [
    stale("queued"),
    stale("asked", "codex", "other"),
    stale("new"),
  ]);
  assert.equal(merged.queued.phase, "queued");
  // Another switch asks again.
  assert.equal(merged.asked.phase, "ask");
  assert.equal(merged.asked.nextAccountId, "other");
  assert.equal(merged.new.phase, "ask");
  // A restart in flight stays until it ends. A closed pane goes.
  assert.equal(merged.restarting.phase, "restarting");
  assert.equal("closed" in merged, false);
});

test("only an answer to this switch counts as a chosen restart", () => {
  const chosen = (phase: AccountRestartEntry["phase"]) =>
    restartChosen(entry("pane", phase), stale("pane"));
  assert.deepEqual([chosen("queued"), chosen("restarting")], [true, true]);
  assert.deepEqual([chosen("ask"), chosen("failed")], [false, false]);
  assert.equal(restartChosen(undefined, stale("pane")), false);
  assert.equal(restartChosen(entry("pane", "queued"), stale("pane", "codex", "other")), false);
});

test("the summary splits the panes that ask from the panes that wait", () => {
  const entries = {
    a: entry("a", "ask"),
    b: entry("b", "failed"),
    c: entry("c", "queued"),
    d: entry("d", "restarting"),
    e: entry("e", "ask", "claude"),
  };
  assert.deepEqual(accountRestartSummary(entries, "codex"), {
    askIds: ["a", "b"],
    pendingCount: 2,
    signedInAgain: false,
  });
  assert.deepEqual(accountRestartSummary(entries, "claude"), {
    askIds: ["e"],
    pendingCount: 0,
    signedInAgain: false,
  });
});

test("the summary says sign-in again only when every pane of the provider runs the same account", () => {
  const again = (sessionId: string, phase: AccountRestartEntry["phase"]): AccountRestartEntry => ({
    sessionId,
    provider: "claude",
    previousAccountId: "legacy-claude",
    nextAccountId: "legacy-claude",
    phase,
    error: null,
  });
  const entries = { a: again("a", "ask"), b: again("b", "queued"), c: entry("c", "ask") };
  assert.deepEqual(accountRestartSummary(entries, "claude"), {
    askIds: ["a"],
    pendingCount: 1,
    signedInAgain: true,
  });
  // A real switch of another provider does not change it.
  assert.equal(accountRestartSummary(entries, "codex").signedInAgain, false);
  // A mix of a sign-in again and a real switch keeps the account copy.
  assert.equal(
    accountRestartSummary({ ...entries, d: entry("d", "ask", "claude") }, "claude").signedInAgain,
    false,
  );
  // No pane, no prompt.
  assert.equal(accountRestartSummary({}, "claude").signedInAgain, false);
});

test("the restart errors of a sign-in again never send the user to another account", () => {
  const t = (key: string) => key;
  const again = paneRestartMessages(t, true);
  const all = [
    again.noCliSession,
    again.resumeFailed,
    again.resumeTranscriptMissing,
    ...Object.values(again.blocked),
  ];
  for (const message of all) {
    assert.doesNotMatch(message, /new account|old account|Switch back/);
  }
  // A refused restart leaves the pane as it is.
  for (const message of Object.values(again.blocked)) {
    assert.match(message, /This session stays as it is, on its old sign-in\./);
  }
  assert.match(again.resumeTranscriptMissing, /Start fresh/);
  // A real switch keeps the account copy.
  const switched = paneRestartMessages(t, false);
  assert.match(switched.resumeTranscriptMissing, /Switch back to the old account/);
  assert.match(switched.blocked.transcriptMissing, /The session stays on the old account\./);
});

test("only a queued pane of this panel restarts, and never during a turn", () => {
  const entries = {
    working: entry("working", "queued"),
    resting: entry("resting", "queued"),
    elsewhere: entry("elsewhere", "queued"),
    asking: entry("asking", "ask"),
  };
  const owned = new Set(["working", "resting", "asking"]);
  const busy = (id: string) => id === "working";
  assert.equal(nextRestartablePane(entries, owned, busy), "resting");
  assert.equal(
    nextRestartablePane(entries, new Set(["working", "asking"]), busy),
    null,
  );
});

test("panes whose agent ended leave the prompt", () => {
  assert.deepEqual(
    endedSessionIds(
      ["live", "exited", "gone"],
      [
        { session: { id: "live", status: "running" } },
        { session: { id: "exited", status: "exited" } },
      ],
    ),
    ["exited", "gone"],
  );
});

test("the store asks, queues, claims, and keeps panes", async () => {
  const kept: string[][] = [];
  let reported = [stale("a"), stale("b"), stale("c", "claude")];
  const store = createAccountRestartStore({
    list: async () => reported,
    keep: async (ids) => {
      kept.push(ids);
    },
  });
  await store.refresh();
  assert.deepEqual(Object.keys(store.getSnapshot().entries).sort(), ["a", "b", "c"]);

  store.queue(["a", "b"]);
  assert.equal(store.getSnapshot().entries.a.phase, "queued");
  assert.equal(store.begin("a"), true);
  // A second panel cannot claim the same pane.
  assert.equal(store.begin("a"), false);
  store.requeue("a");
  assert.equal(store.getSnapshot().entries.a.phase, "queued");
  assert.equal(store.begin("a"), true);
  store.finish("a");
  assert.equal("a" in store.getSnapshot().entries, false);

  assert.equal(store.begin("b"), true);
  store.fail("b", "Halv could not restart this session.");
  assert.equal(store.getSnapshot().entries.b.phase, "failed");
  assert.equal(store.getSnapshot().entries.b.error, "Halv could not restart this session.");

  store.keep(["c"]);
  assert.equal("c" in store.getSnapshot().entries, false);
  assert.deepEqual(kept, [["c"]]);

  // A switch result is newer than a refresh in flight.
  let release: (value: WalletStaleSession[]) => void = () => undefined;
  reported = [];
  const slow = createAccountRestartStore({
    list: () => new Promise((resolve) => (release = resolve)),
    keep: async () => undefined,
  });
  const refresh = slow.refresh();
  slow.apply([stale("x")]);
  release([]);
  await refresh;
  assert.deepEqual(Object.keys(slow.getSnapshot().entries), ["x"]);
});

type Row = { id: string };
type Saved = { paneId: string };

function steps(overrides: Partial<PaneRestartSteps<Row, Saved>> = {}) {
  const calls: string[] = [];
  let bound = "old";
  const base: PaneRestartSteps<Row, Saved> = {
    find: () => ({
      paneId: "pane-1",
      row: { id: "old" },
      saved: { paneId: "pane-1" },
      cliSessionId: "cli-1",
    }),
    resumeBusy: () => false,
    check: async () => {
      calls.push("check");
      return { blocker: null, fresh: false };
    },
    stop: async () => {
      calls.push("stop");
    },
    waitForExit: async () => {
      calls.push("wait");
    },
    resume: async (_row, _saved, resumeMissing) => {
      calls.push(`resume:${resumeMissing}`);
      bound = "new";
      return undefined;
    },
    boundSessionId: () => bound,
    keepForRetry: () => {
      calls.push("keep");
    },
    forgetOld: async () => {
      calls.push("forget");
    },
    messages: {
      noCliSession: "no cli session",
      resumeFailed: "resume failed",
      resumeTranscriptMissing: "transcript gone after the stop",
      blocked: {
        accountFolderMissing: "folder missing",
        signedOut: "signed out",
        transcriptMissing: "transcript missing",
      },
    },
  };
  return { steps: { ...base, ...overrides }, calls };
}

test("a restart stops the old process, then resumes the CLI session in the pane", async () => {
  const { steps: done, calls } = steps();
  assert.equal(await restartPaneOnActiveAccount("old", done), "done");
  // The check runs before the stop. A strict resume never starts fresh.
  assert.deepEqual(calls, ["check", "stop", "wait", "resume:fail", "forget"]);
});

for (const unavailable of [false, true]) {
  test(`the queued global restart never stops a pinned pane (${unavailable ? "unavailable" : "healthy"})`, async () => {
    const fixture = steps();
    const find = fixture.steps.find;
    fixture.steps.find = () => ({ ...find()!, pinnedAccountId: "pinned-b" });
    fixture.steps.resume = async () => {
      fixture.calls.push("resume:pinned-b");
      return unavailable ? "pinned_claude_account_unavailable" : undefined;
    };
    assert.equal(await restartPaneOnActiveAccount("old", fixture.steps), "gone");
    assert.deepEqual(fixture.calls, []);
  });
}

test("the global restart rechecks the pane after awaiting preflight", async () => {
  const fixture = steps();
  let pinned = false;
  const find = fixture.steps.find;
  const check = fixture.steps.check;
  fixture.steps.find = () => ({ ...find()!, ...(pinned ? { pinnedAccountId: "pinned-b" } : {}) });
  fixture.steps.check = async () => {
    const result = await check();
    pinned = true;
    return result;
  };
  assert.equal(await restartPaneOnActiveAccount("old", fixture.steps), "gone");
  assert.deepEqual(fixture.calls, ["check"]);
});

test("the native preflight can clear a queued restart with a stale unpinned snapshot", async () => {
  const fixture = steps({ check: async () => { throw "claude_pane_has_pinned_account"; } });
  assert.equal(await restartPaneOnActiveAccount("old", fixture.steps), "gone");
  assert.deepEqual(fixture.calls, []);
});

for (const [blocker, message] of [
  ["accountFolderMissing", /folder missing/],
  ["signedOut", /signed out/],
  ["transcriptMissing", /transcript missing/],
] as const) {
  test(`a failed check (${blocker}) keeps the pane on the old account`, async () => {
    const { steps: blocked, calls } = steps({
      check: async () => {
        calls.push("check");
        return { blocker, fresh: false };
      },
    });
    await assert.rejects(restartPaneOnActiveAccount("old", blocked), message);
    // Nothing stopped, so the pane still runs.
    assert.deepEqual(calls, ["check"]);
  });
}

test("a session that ran no turn restarts fresh under the same id", async () => {
  const { steps: fresh, calls } = steps({
    check: async () => {
      calls.push("check");
      return { blocker: null, fresh: true };
    },
  });
  assert.equal(await restartPaneOnActiveAccount("old", fresh), "done");
  assert.deepEqual(calls, ["check", "stop", "wait", "resume:startFresh", "forget"]);
});

test("a check that fails to run keeps the pane on the old account", async () => {
  const { steps: broken, calls } = steps({
    check: async () => {
      throw new Error("The agent session is gone.");
    },
  });
  await assert.rejects(restartPaneOnActiveAccount("old", broken), /session is gone/);
  assert.deepEqual(calls, []);
});

test("the panel can change while the check runs", async () => {
  // The pane closes during the check.
  const closing = steps();
  const find = closing.steps.find;
  let checked = false;
  closing.steps.check = async () => {
    checked = true;
    return { blocker: null, fresh: false };
  };
  closing.steps.find = () => (checked ? null : find());
  assert.equal(await restartPaneOnActiveAccount("old", closing.steps), "gone");
  assert.deepEqual(closing.calls, []);

  // Another resume starts during the check.
  const racing = steps();
  let raced = false;
  racing.steps.check = async () => {
    raced = true;
    return { blocker: null, fresh: false };
  };
  racing.steps.resumeBusy = () => raced;
  assert.equal(await restartPaneOnActiveAccount("old", racing.steps), "later");
  assert.deepEqual(racing.calls, []);
});

test("a strict resume without a transcript names the reason", async () => {
  const { steps: strict, calls } = steps({
    resume: async () =>
      new Error(
        "resume-transcript-missing: the account of this launch has no transcript of the CLI session",
      ),
  });
  await assert.rejects(restartPaneOnActiveAccount("old", strict), /transcript gone after the stop/);
  assert.deepEqual(calls, ["check", "stop", "wait", "keep"]);
});

test("a restart waits while another resume runs, and touches nothing", async () => {
  const { steps: busy, calls } = steps({ resumeBusy: () => true });
  assert.equal(await restartPaneOnActiveAccount("old", busy), "later");
  assert.deepEqual(calls, []);
  const { steps: gone } = steps({ find: () => null });
  assert.equal(await restartPaneOnActiveAccount("old", gone), "gone");
});

test("a pane without a CLI session id never stops", async () => {
  const { steps: missing, calls } = steps({
    find: () => ({
      paneId: "pane-1",
      row: { id: "old" },
      saved: { paneId: "pane-1" },
      cliSessionId: null,
    }),
  });
  await assert.rejects(restartPaneOnActiveAccount("old", missing), /no cli session/);
  assert.deepEqual(calls, []);
});

test("a failed resume keeps the saved pane for a manual resume", async () => {
  const { steps: failing, calls } = steps({
    resume: async () => undefined,
  });
  await assert.rejects(restartPaneOnActiveAccount("old", failing), /resume failed/);
  assert.deepEqual(calls, ["check", "stop", "wait", "keep"]);
});

test("the restart waits until the old terminal stops", async () => {
  let polls = 0;
  await waitForTerminalExit(
    "old",
    async () => {
      polls += 1;
      return polls < 3 ? [{ id: "old", status: "running" }] : [{ id: "old", status: "exited" }];
    },
    { sleep: async () => undefined },
  );
  assert.equal(polls, 3);
  await assert.rejects(
    waitForTerminalExit("old", async () => [{ id: "old", status: "running" }], {
      timeoutMs: 300,
      pollMs: 150,
      sleep: async () => undefined,
    }),
    /did not stop in time/,
  );
});
