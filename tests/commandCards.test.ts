import assert from "node:assert/strict";
import test from "node:test";
import { commandDuration } from "../src/commandDuration.ts";
import {
  appendToolOutput,
  finishToolCall,
  TOOL_OUTPUT_TAIL_LIMIT,
  upsertToolCall,
} from "../src/conversationTurnStore.ts";
import type { ChatDeltaPayload } from "../src/types.ts";

const conversationId = "conversation-1";
const call = (
  callId: string,
  status: string,
  extra: Partial<ChatDeltaPayload> = {},
): ChatDeltaPayload => ({
  conversationId, kind: "tool_call", toolKind: "shell", callId, status, ...extra,
});

test("an update keeps the place of its card", () => {
  let calls = upsertToolCall([], call("a", "running", { command: "pnpm lint" }), 1);
  calls = upsertToolCall(calls, call("b", "running", { command: "pnpm test" }), 2);
  calls = upsertToolCall(calls, call("a", "running", { warning: "Slow." }), 3);
  assert.deepEqual(calls.map((item) => item.callId), ["a", "b"]);
  assert.equal(calls[0].command, "pnpm lint");
  assert.equal(calls[0].warning, "Slow.");
});

test("the clock starts when the command runs, not when it waits for approval", () => {
  let calls = upsertToolCall([], call("a", "awaiting_approval"), 1_000);
  assert.equal(calls[0].startedAt, undefined);
  calls = upsertToolCall(calls, call("a", "running"), 9_000);
  assert.equal(calls[0].startedAt, 9_000);
  calls = upsertToolCall(calls, call("a", "running"), 12_000);
  assert.equal(calls[0].startedAt, 9_000);
  calls = finishToolCall(calls, {
    conversationId, kind: "tool_result", callId: "a", status: "completed", exitCode: 2, wallTimeMs: 3_100,
  });
  assert.equal(calls[0].exitCode, 2);
  assert.equal(calls[0].wallTimeMs, 3_100);
});

test("a long output keeps its end", () => {
  let calls = upsertToolCall([], call("a", "running"), 1);
  calls = appendToolOutput(calls, {
    conversationId, kind: "tool_output", callId: "a", tail: `${"x".repeat(TOOL_OUTPUT_TAIL_LIMIT)}end`,
  });
  assert.equal(calls[0].tail.length, TOOL_OUTPUT_TAIL_LIMIT);
  assert.ok(calls[0].tail.endsWith("end"));
});

test("the duration reads as seconds, then as minutes and seconds", () => {
  assert.deepEqual(commandDuration(86), { minutes: null, seconds: "0.09" });
  assert.deepEqual(commandDuration(12_900, true), { minutes: null, seconds: "12" });
  assert.deepEqual(commandDuration(59_999), { minutes: 1, seconds: "00" });
  assert.deepEqual(commandDuration(59_999, true), { minutes: null, seconds: "59" });
  assert.deepEqual(commandDuration(125_400), { minutes: 2, seconds: "05" });
  assert.deepEqual(commandDuration(-5, true), { minutes: null, seconds: "0" });
});

test("the output counts only complete lines that leave each card", () => {
  let calls = upsertToolCall([], call("a", "running"), 1);
  calls = upsertToolCall(calls, call("b", "running"), 2);
  const append = (tail: string) => {
    calls = appendToolOutput(calls, { conversationId, kind: "tool_output", callId: "a", tail });
  };
  append("abc\ndef\n".padEnd(TOOL_OUTPUT_TAIL_LIMIT, "x"));
  append("123");
  assert.equal(calls[0].droppedOutputLines, 0);
  append("4");
  assert.equal(calls[0].droppedOutputLines, 1);
  calls = upsertToolCall(calls, call("a", "running"), 3);
  append("5678");
  assert.equal(calls[0].droppedOutputLines, 2);
  assert.equal(calls[1].droppedOutputLines, 0);
});
