import assert from "node:assert/strict";
import test from "node:test";
import {
  groupTurnToolCalls,
  toolCallsForTurn,
  withoutToolCallsOfMessage,
} from "../src/turnToolCalls.ts";
import type { ToolCallUi, TurnToolCall } from "../src/types.ts";

function live(callId: string, patch: Partial<ToolCallUi> = {}): ToolCallUi {
  return {
    callId,
    toolKind: "shell",
    command: `run ${callId}`,
    cwd: "/repo",
    status: "completed",
    tail: "",
    ...patch,
  };
}

function saved(
  callId: string,
  anchorMessageId: string,
  patch: Partial<TurnToolCall> = {},
): TurnToolCall {
  return {
    ...live(callId),
    turnId: anchorMessageId,
    anchorMessageId,
    createdAt: "2026-12-16T08:00:00Z",
    ...patch,
  };
}

test("saved calls stay with the user message of their turn", () => {
  // A retry records its calls under another turn ID.
  const groups = groupTurnToolCalls([
    saved("a", "user-1"),
    saved("b", "user-2", { turnId: "reply-2" }),
    saved("c", "user-1"),
  ]);
  assert.deepEqual(groups.get("user-1")?.map((call) => call.callId), ["a", "c"]);
  assert.deepEqual(groups.get("user-2")?.map((call) => call.callId), ["b"]);
});

test("a live call takes the place of its saved row", () => {
  const calls = toolCallsForTurn(
    [saved("a", "user"), saved("b", "user", { tail: "end" })],
    [live("b", { tail: "start to end" }), live("c", { status: "running" })],
    true,
  );
  assert.deepEqual(
    calls.map((call) => [call.callId, call.tail]),
    [["a", ""], ["b", "start to end"], ["c", ""]],
  );
});

test("a saved call with no result is interrupted after its turn", () => {
  const rows = [
    saved("a", "user", { status: "running" }),
    saved("b", "user", { status: "awaiting_approval" }),
    saved("c", "user", { status: "failed" }),
  ];
  const statuses = (running: boolean) =>
    toolCallsForTurn(rows, [], running).map((call) => call.status);
  assert.deepEqual(statuses(false), ["interrupted", "interrupted", "failed"]);
  assert.deepEqual(statuses(true), ["running", "awaiting_approval", "failed"]);
});

test("a live call with no result is interrupted after its turn", () => {
  const statuses = (running: boolean) =>
    toolCallsForTurn(
      [saved("a", "user", { status: "running" })],
      [live("a", { status: "running" }), live("b", { status: "running" })],
      running,
    ).map((call) => call.status);
  assert.deepEqual(statuses(false), ["interrupted", "interrupted"]);
  assert.deepEqual(statuses(true), ["running", "running"]);
});

test("the activity of a subagent is not a call of the turn", () => {
  const calls = toolCallsForTurn(
    [],
    [live("agent", { toolKind: "subagent", command: "/root/review" }), live("shell")],
    true,
  );
  assert.deepEqual(calls.map((call) => call.callId), ["shell"]);
});

test("a retry removes only the calls of its user message", () => {
  const rows = [saved("a", "user-1"), saved("b", "user-2")];
  assert.deepEqual(
    withoutToolCallsOfMessage(rows, "user-2").map((call) => call.callId),
    ["a"],
  );
});
