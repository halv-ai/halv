import assert from "node:assert/strict";
import test from "node:test";
import { nextAutomaticStop, parsePreSubmitRejection } from "../src/agentAutoContinue.ts";
import type { TurnStop } from "../src/agentHandoff.ts";

const source: TurnStop = {
  reason: "usageLimit", agentKind: "claude", laneKind: "claudeSubscription",
  progress: "partialText", accountId: "a", agentSessionId: "source",
};
const rejection = { code: "preSubmitRejected", message: "Account is ineligible" } as const;
const failure = { sent: true, failed: true };

test("only the structured IPC error proves pre-submit rejection", () => {
  assert.deepEqual(parsePreSubmitRejection(rejection), rejection);
  assert.equal(parsePreSubmitRejection(rejection.message), null);
  assert.equal(parsePreSubmitRejection(JSON.stringify(rejection)), null);
  assert.equal(parsePreSubmitRejection({ ...rejection, code: "unavailable" }), null);
  assert.equal(parsePreSubmitRejection({ ...rejection, message: null }), null);
});

test("a pre-submit rejection keeps the same source stop for the next candidate", () => {
  assert.equal(nextAutomaticStop(source, { ...failure, preSubmitRejection: rejection }), source);
});

test("a candidate can replace the source only with a replayable usage limit", () => {
  const stop: TurnStop = { ...source, progress: "none", accountId: "b", agentSessionId: "target" };
  assert.equal(nextAutomaticStop(source, { ...failure, stop }), stop);
  assert.equal(nextAutomaticStop(source, failure), null);
  assert.equal(nextAutomaticStop(source, { ...failure, stop: { ...stop, reason: "unavailable" } }), null);
  assert.equal(nextAutomaticStop(source, { ...failure, stop: { ...stop, progress: "toolActivity" } }), null);
});

test("cancellation, tool activity or a changed stop vetoes pre-submit fallback", () => {
  const proven = { ...failure, preSubmitRejection: rejection };
  assert.equal(nextAutomaticStop(source, { ...proven, cancelled: true }), null);
  assert.equal(nextAutomaticStop(source, { ...proven, stop: { ...source, progress: "toolActivity" } }), null);
  assert.equal(nextAutomaticStop(source, { ...proven, observedProgress: true }), null);
  assert.equal(nextAutomaticStop(source, { ...proven, sent: false }), null);
});
