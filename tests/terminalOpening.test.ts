import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  IDLE_TERMINAL_OPENING,
  moveTerminalOpeningState,
  openPlainTerminalSession,
  reduceTerminalOpening,
  settleTerminalOpening,
  TERMINAL_OPENING_DEADLINE_MS,
  terminalOpeningNotice,
  terminalOpeningSessionIsCurrent,
  terminalAnswered,
  terminalLeftMessage,
  terminalTookMessage,
} from "../src/terminalOpening.ts";
import type { TerminalSession } from "../src/types.ts";

test("opens a plain terminal with the shared command parameters", async () => {
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const session = { id: "terminal-1" } as TerminalSession;
  const result = await openPlainTerminalSession(
    async (command, args) => {
      calls.push({ command, args });
      return session;
    },
    {
      projectId: 7,
      workspaceId: "workspace-1",
      conversationId: "conversation-1",
    },
  );

  assert.equal(result, session);
  assert.deepEqual(calls, [
    {
      command: "terminal_open",
      args: {
        projectId: 7,
        workspaceId: "workspace-1",
        conversationId: "conversation-1",
        cols: 100,
        rows: 24,
        executionProfile: "full_access",
      },
    },
  ]);
});

test("a shell tab names itself as the owner of its shell", async () => {
  const calls: Array<Record<string, unknown>> = [];
  await openPlainTerminalSession(
    async (_command, args) => {
      calls.push(args);
      return { id: "terminal-2" } as TerminalSession;
    },
    {
      projectId: 7,
      workspaceId: "primary-7",
      conversationId: null,
      shellTabId: "tab-1",
    },
  );
  assert.equal(calls[0]?.shellTabId, "tab-1");
  assert.equal(calls[0]?.conversationId, null);
});

test("moves terminal opening feedback from pending to attached", () => {
  const opening = reduceTerminalOpening(IDLE_TERMINAL_OPENING, {
    type: "start",
  });
  assert.equal(terminalOpeningNotice(opening), "Opening terminal…");

  const attached = reduceTerminalOpening(opening, { type: "attach" });
  assert.equal(
    terminalOpeningNotice(attached),
    "Continued in terminal — resumed session",
  );
});

test("keeps a terminal opening error visible and ignores stale completion", () => {
  const opening = reduceTerminalOpening(IDLE_TERMINAL_OPENING, {
    type: "start",
  });
  const failed = reduceTerminalOpening(opening, {
    type: "fail",
    message: "Claude login is required.",
  });
  assert.equal(
    terminalOpeningNotice(failed),
    "Terminal failed to open — Claude login is required.",
  );
  assert.deepEqual(
    reduceTerminalOpening(failed, { type: "attach" }),
    failed,
  );
});

const EXITED = "The agent terminal exited while opening.";
const START = Date.parse("2026-12-13T10:00:00.000Z");

test("a start keeps its time so an older session cannot settle it", () => {
  const opening = reduceTerminalOpening(IDLE_TERMINAL_OPENING, {
    type: "start",
    at: START,
  });
  assert.deepEqual(opening, { phase: "opening", since: START });
  assert.equal(
    terminalOpeningSessionIsCurrent(opening, "2026-12-13T09:50:00.000Z"),
    false,
  );
  assert.equal(
    terminalOpeningSessionIsCurrent(opening, "2026-12-13T10:00:00.500Z"),
    true,
  );
  // A start without a time keeps the old shape.
  assert.deepEqual(
    reduceTerminalOpening(IDLE_TERMINAL_OPENING, { type: "start" }),
    { phase: "opening" },
  );
});

test("moving a draft opening keeps a target that already attached (#758)", () => {
  // The pane of the new conversation attached before chat.send answered.
  const moved = moveTerminalOpeningState(
    {
      draft: { phase: "opening", since: START },
      "conversation-1": { phase: "attached" },
    },
    "draft",
    "conversation-1",
  );
  assert.deepEqual(moved, { "conversation-1": { phase: "attached" } });
});

test("moving a draft opening keeps a target that already failed", () => {
  const moved = moveTerminalOpeningState(
    {
      draft: { phase: "opening" },
      "conversation-1": { phase: "error", message: EXITED },
    },
    "draft",
    "conversation-1",
  );
  assert.deepEqual(moved, {
    "conversation-1": { phase: "error", message: EXITED },
  });
});

test("moving a draft opening carries it to an idle target", () => {
  const current = { draft: { phase: "opening" as const, since: START } };
  assert.deepEqual(moveTerminalOpeningState(current, "draft", "conversation-1"), {
    "conversation-1": { phase: "opening", since: START },
  });
  // A move to itself or of nothing changes nothing.
  assert.equal(moveTerminalOpeningState(current, "draft", "draft"), current);
  assert.equal(moveTerminalOpeningState(current, "missing", "draft"), current);
});

test("an agent that exits with 1 before its pane attaches fails the opening", () => {
  const opening = { phase: "opening" as const, since: START };
  const event = settleTerminalOpening(
    opening,
    { status: "exited", exitCode: 1, createdAt: "2026-12-13T10:00:00.200Z" },
    START + 300,
    EXITED,
  );
  assert.deepEqual(event, { type: "fail", message: EXITED });
  const failed = reduceTerminalOpening(opening, event!);
  assert.equal(
    terminalOpeningNotice(failed),
    `Terminal failed to open — ${EXITED}`,
  );
});

test("a failed agent session fails the opening too", () => {
  assert.deepEqual(
    settleTerminalOpening(
      { phase: "opening", since: START },
      { status: "failed", createdAt: "2026-12-13T10:00:01.000Z" },
      START + 1_000,
      EXITED,
    ),
    { type: "fail", message: EXITED },
  );
});

test("an ended session of an earlier opening does not settle a new one", () => {
  assert.equal(
    settleTerminalOpening(
      { phase: "opening", since: START },
      { status: "exited", exitCode: 1, createdAt: "2026-12-13T09:00:00.000Z" },
      START + 500,
      EXITED,
    ),
    null,
  );
});

test("a live session leaves the opening to its watcher until the deadline", () => {
  const opening = { phase: "opening" as const, since: START };
  const live = { status: "running", createdAt: "2026-12-13T10:00:00.100Z" };
  assert.equal(settleTerminalOpening(opening, live, START + 5_000, EXITED), null);
  assert.deepEqual(
    settleTerminalOpening(
      opening,
      live,
      START + TERMINAL_OPENING_DEADLINE_MS,
      EXITED,
    ),
    { type: "attach" },
  );
});

test("an opening without a session waits for the request that creates it", () => {
  assert.equal(
    settleTerminalOpening(
      { phase: "opening", since: START },
      null,
      START + TERMINAL_OPENING_DEADLINE_MS * 2,
      EXITED,
    ),
    null,
  );
});

test("settled openings stay as they are", () => {
  for (const state of [
    IDLE_TERMINAL_OPENING,
    { phase: "attached" as const },
    { phase: "error" as const, message: "x" },
  ]) {
    assert.equal(
      settleTerminalOpening(state, { status: "exited" }, START, EXITED),
      null,
    );
  }
});

test("an undelivered message fails an opening that its pane already attached", () => {
  const undelivered = { type: "undelivered" as const, message: EXITED };
  for (const state of [{ phase: "opening" as const }, { phase: "attached" as const }]) {
    assert.deepEqual(reduceTerminalOpening(state, undelivered), { phase: "error", message: EXITED });
  }
  assert.equal(reduceTerminalOpening(IDLE_TERMINAL_OPENING, undelivered), IDLE_TERMINAL_OPENING);
  const failed = { phase: "error" as const, message: "first" };
  assert.equal(reduceTerminalOpening(failed, undelivered), failed);
});

test("a returned message keeps the composer until the next opening starts", () => {
  const returned = { type: "returned" as const };
  const kept = reduceTerminalOpening(IDLE_TERMINAL_OPENING, returned);
  assert.deepEqual(kept, { phase: "returned" });
  assert.equal(terminalLeftMessage(kept), true);
  assert.equal(terminalOpeningNotice(kept), null, "the terminal can work again");
  assert.equal(reduceTerminalOpening(kept, { type: "attach" }), kept);
  assert.equal(terminalLeftMessage(reduceTerminalOpening(kept, { type: "start" })), false);
  for (const state of [{ phase: "opening" as const }, { phase: "error" as const, message: EXITED }]) {
    assert.equal(reduceTerminalOpening(state, returned), state);
  }
  assert.equal(terminalLeftMessage(undefined), false);
  assert.equal(terminalLeftMessage({ phase: "attached" }), false);
});

test("an agent that ended took its message only with output and a clean exit", () => {
  const took = (status: "running" | "exited" | "failed", exitCode: number | undefined, sequence: number, scrollback = "") =>
    terminalTookMessage({ session: { status, exitCode }, sequence, scrollback });
  assert.equal(took("running", undefined, 0), null);
  assert.equal(took("running", undefined, 1), true);
  assert.equal(took("running", undefined, 0, "$ "), true);
  assert.equal(took("exited", 0, 2, "Done"), true);
  assert.equal(took("exited", 0, 0), false);
  assert.equal(took("exited", 0, 1), false, "the exit event alone raises the sequence");
  assert.equal(took("exited", 1, 2, "Not logged in"), false);
  assert.equal(took("exited", undefined, 2, "Done"), false);
  assert.equal(took("failed", undefined, 0), false);
});

test("control sequences are not output of the agent", () => {
  // Read from ConPTY on Windows Server 2025, with a program that writes nothing.
  const request = "\x1b[6n";
  const start = `${request}\x1b[?9001h\x1b[?1004h\x1b[m\x1b]0;D:\\a\\halv\\halv\\silent.exe\x07\x1b[?25h`;
  const end = `${start}\x1b[?9001l\x1b[?1004l`;
  const ended = (exitCode: number, scrollback: string) =>
    terminalTookMessage({ session: { status: "exited", exitCode }, sequence: 5, scrollback });
  const live = (scrollback: string) =>
    terminalTookMessage({ session: { status: "running" }, sequence: 3, scrollback });
  for (const scrollback of [request, start]) {
    assert.equal(terminalAnswered({ sequence: 1, scrollback }), false);
    assert.equal(live(scrollback), null);
  }
  assert.equal(ended(0, end), false);
  assert.equal(ended(1, end), false);
  assert.equal(live(`${start}visible\r\n`), true);
  assert.equal(ended(0, `${end}visible\r\n`), true);
  assert.equal(ended(1, `${end}visible\r\n`), false);
});
