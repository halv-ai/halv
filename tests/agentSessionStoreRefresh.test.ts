import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  AgentSessionStore,
  type AgentSession,
  type AgentSessionLaneOptions,
} from "../src/agentSessions.ts";
// @ts-expect-error Node's test runner needs the source extension.
import {
  resolveTerminalSplitAgentLane,
  terminalSplitAgentChoice,
} from "../src/terminalSplit.ts";

function session(id: string): AgentSession {
  return {
    id,
    agentKind: "codex",
    laneKind: "codexChatGpt",
    mode: "terminal_embedded",
    cwd: "/tmp/project",
    pid: 1,
    status: "running",
    createdAt: "2026-08-18T12:00:00Z",
    lastActiveAt: "2026-08-18T12:00:00Z",
  };
}

test("a slow saved-totals fetch never clobbers concurrent commits", async () => {
  // Regression guard: refreshSessions once captured the state before an
  // await and committed after it, wiping the resume flow's concurrent
  // upserts. The restore then reopened resumed panes as loose tabs.
  let releaseSavedTotals = () => {};
  const savedTotalsGate = new Promise<never[]>((resolve) => {
    releaseSavedTotals = () => resolve([]);
  });
  const store = new AgentSessionStore({
    probe: async () => ({ found: true }),
    list: async () => [session("existing")],
    laneOptions: async () => [],
    create: async () => session("created-during-refresh"),
    send: async () => undefined,
    kill: async () => session("existing"),
    rename: async () => session("existing"),
    subscribe: async () => () => undefined,
    savedTotals: () => savedTotalsGate,
  });

  const refresh = store.refreshSessions();
  await Promise.resolve();
  // The list commit must already be visible before savedTotals resolves.
  assert.ok(
    store
      .getSnapshot()
      .entries.some((entry) => entry.session.id === "existing"),
  );
  // A concurrent commit lands while savedTotals is still pending.
  await store.create({
    agentKind: "codex",
    lane: { kind: "codexChatGpt", proxied: true },
    cwd: "/tmp/project",
  });
  releaseSavedTotals();
  await refresh;

  const ids = store.getSnapshot().entries.map((entry) => entry.session.id);
  assert.ok(ids.includes("existing"));
  assert.ok(
    ids.includes("created-during-refresh"),
    "the concurrent commit must survive the refresh",
  );
});

function claudeLanes(loggedIn: boolean): AgentSessionLaneOptions {
  return [
    {
      agentKind: "claude",
      lanes: [
        { kind: "claudeSubscription", loggedIn, credentialProfiles: [] },
      ],
    },
  ];
}

function laneStore(laneOptions: () => Promise<AgentSessionLaneOptions>) {
  return new AgentSessionStore({
    probe: async () => ({ found: true }),
    list: async () => [],
    laneOptions,
    create: async () => session("created"),
    send: async () => undefined,
    kill: async () => session("killed"),
    rename: async () => session("renamed"),
    subscribe: async () => () => undefined,
    savedTotals: async () => [],
  });
}

test("pushed lane options make a re-login visible to terminal launches", () => {
  // Regression guard: ConnectGate refreshed its own lane copy after a
  // re-login. The store copy kept loggedIn false, so launches failed.
  const store = laneStore(async () => claudeLanes(false));
  store.applyLaneOptions(claudeLanes(false));
  assert.equal(
    terminalSplitAgentChoice(store.getSnapshot().laneOptions, "claude").ready,
    false,
  );

  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  store.applyLaneOptions(claudeLanes(true));
  assert.equal(notified, 1);
  assert.equal(
    terminalSplitAgentChoice(store.getSnapshot().laneOptions, "claude").ready,
    true,
  );
});

test("refreshLaneOptions commits fresh lanes into the store", async () => {
  const store = laneStore(async () => claudeLanes(true));
  store.applyLaneOptions(claudeLanes(false));
  await store.refreshLaneOptions();
  assert.equal(
    terminalSplitAgentChoice(store.getSnapshot().laneOptions, "claude").ready,
    true,
  );
});

test("a slow terminal lane read neither replaces nor returns stale lanes after a push", async () => {
  let release!: (lanes: AgentSessionLaneOptions) => void;
  const store = laneStore(() => new Promise((resolve) => { release = resolve; }));
  const pending = store.refreshLaneOptions();
  store.applyLaneOptions(claudeLanes(true));
  release(claudeLanes(false));
  assert.deepEqual(await pending, claudeLanes(true));
  assert.deepEqual(store.getSnapshot().laneOptions, claudeLanes(true));
});

// The launch read ends while a newer read has not ended. The store keeps
// its older lanes, but the launch gets the lanes of its own read: that
// read is the newest that ended.
test("a launch gets its own signed-in read while a newer lane read is pending", async () => {
  const releases: ((lanes: AgentSessionLaneOptions) => void)[] = [];
  const store = laneStore(() => new Promise((resolve) => { releases.push(resolve); }));
  store.applyLaneOptions(claudeLanes(false));
  const launch = resolveTerminalSplitAgentLane(
    store.getSnapshot().laneOptions,
    "claude",
    () => store.refreshLaneOptions(),
  );
  const newer = store.refreshLaneOptions();
  assert.equal(releases.length, 2);
  releases[0](claudeLanes(true));
  assert.deepEqual(await launch, { kind: "claudeSubscription" });
  // Only the newest read writes the store.
  assert.deepEqual(store.getSnapshot().laneOptions, claudeLanes(false));
  releases[1](claudeLanes(true));
  assert.deepEqual(await newer, claudeLanes(true));
  assert.deepEqual(store.getSnapshot().laneOptions, claudeLanes(true));
});

test("a failed lane read does not give older lanes while a newer read is pending", async () => {
  const reads: { resolve: (lanes: AgentSessionLaneOptions) => void; reject: (error: Error) => void }[] = [];
  const store = laneStore(() => new Promise((resolve, reject) => { reads.push({ resolve, reject }); }));
  store.applyLaneOptions(claudeLanes(false));
  const older = store.refreshLaneOptions();
  const newer = store.refreshLaneOptions();
  reads[0].reject(new Error("lane read failed"));
  await assert.rejects(older, /lane read failed/);
  // The superseded failure does not show as a store error.
  assert.equal(store.getSnapshot().error, null);
  reads[1].resolve(claudeLanes(true));
  assert.deepEqual(await newer, claudeLanes(true));
});

test("a launch re-reads stale logged-out lanes before it refuses", async () => {
  const store = laneStore(async () => claudeLanes(true));
  store.applyLaneOptions(claudeLanes(false));
  const lane = await resolveTerminalSplitAgentLane(
    store.getSnapshot().laneOptions,
    "claude",
    () => store.refreshLaneOptions(),
  );
  assert.deepEqual(lane, { kind: "claudeSubscription" });
  assert.equal(
    terminalSplitAgentChoice(store.getSnapshot().laneOptions, "claude").ready,
    true,
  );
});

test("a launch skips the refresh when the cached lane is ready", async () => {
  let refreshes = 0;
  const lane = await resolveTerminalSplitAgentLane(
    claudeLanes(true),
    "claude",
    async () => {
      refreshes += 1;
      return claudeLanes(true);
    },
  );
  assert.deepEqual(lane, { kind: "claudeSubscription" });
  assert.equal(refreshes, 0);
});

test("a launch still refuses when the fresh lanes stay logged out", async () => {
  await assert.rejects(
    resolveTerminalSplitAgentLane(claudeLanes(false), "claude", async () =>
      claudeLanes(false),
    ),
    /signed-in subscription or saved credential profile/,
  );
  await assert.rejects(
    resolveTerminalSplitAgentLane(claudeLanes(false), "claude", async () => {
      throw new Error("ipc down");
    }),
    /signed-in subscription or saved credential profile/,
  );
});

test("ACP modes of a session the window does not know yet fetch the session list", async () => {
  let emit: (payload: { sessionId: string; event: unknown }) => void = () => {};
  let lists = 0;
  let started = false;
  const acp = { ...session("acp-chat"), agentKind: "acp" as const, mode: "gui" as const };
  const store = new AgentSessionStore({
    probe: () => Promise.resolve({ found: true }),
    list: () => {
      lists += 1;
      return Promise.resolve(started ? [acp] : []);
    },
    laneOptions: () => Promise.resolve([]),
    create: () => Promise.resolve(acp),
    send: () => Promise.resolve(undefined),
    kill: () => Promise.resolve(acp),
    rename: () => Promise.resolve(acp),
    subscribe: (listener) => {
      emit = listener as typeof emit;
      return Promise.resolve(() => undefined);
    },
    savedTotals: () => Promise.resolve([]),
  });
  await store.connect();
  assert.equal(store.getSnapshot().entries.length, 0);
  const before = lists;
  started = true;
  const modes = {
    currentModeId: "ask",
    revision: 1,
    availableModes: [{ id: "ask", name: "Ask" }],
  };
  emit({ sessionId: "acp-chat", event: { type: "acpModesChanged", modes } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lists, before + 1);
  assert.deepEqual(store.getSnapshot().entries[0]?.session.acpModes, modes);

  // Known sessions take the event as it is, without another fetch.
  emit({
    sessionId: "acp-chat",
    event: { type: "acpModesChanged", modes: { ...modes, revision: 2 } },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lists, before + 1);
  assert.equal(store.getSnapshot().entries[0]?.session.acpModes?.revision, 2);
});
