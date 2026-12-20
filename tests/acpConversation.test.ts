import assert from "node:assert/strict";
import test from "node:test";
import { afterAcpSave, chatBannerMessage } from "../src/acpConversation.ts";

test("saving a nonblank ACP command clears only the configuration hint", () => {
  const hint = "Configure ACP";
  assert.equal(afterAcpSave(hint, hint, " agent "), null);
  assert.equal(afterAcpSave(hint, hint, " "), hint);
  assert.equal(afterAcpSave("Other failure", hint, "agent"), "Other failure");
});

test("only an identical failed ACP reply replaces the exit banner", () => {
  const error = "ACP agent exited with status 7.\nlost connection";
  const reply = { role: "assistant" as const, model: "acp", content: error, error: true };
  assert.equal(chatBannerMessage(error, reply), null);
  assert.equal(chatBannerMessage(error, { ...reply, model: "codex" }), error);
  assert.equal(chatBannerMessage(error, { ...reply, content: "Partial reply" }), error);
  assert.equal(chatBannerMessage(error, { ...reply, error: false }), error);
  assert.equal(chatBannerMessage(error, { ...reply, role: "user" }), error);
  assert.equal(chatBannerMessage(error), error);
});
