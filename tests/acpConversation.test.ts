import assert from "node:assert/strict";
import test from "node:test";
import { acpComposerModes, afterAcpSave, chatBannerMessage } from "../src/acpConversation.ts";
import type { AgentSession } from "../src/agentSessions.ts";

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

test("the composer shows the modes of the conversation's live ACP agent only", () => {
  const modes = {
    currentModeId: "ask",
    revision: 1,
    availableModes: [{ id: "ask", name: "Ask" }, { id: "code", name: "Code" }],
  };
  const acp: AgentSession = {
    id: "acp-1",
    agentKind: "acp",
    laneKind: "custom",
    mode: "gui",
    conversationId: "conversation-1",
    cwd: "/tmp/project",
    pid: 1,
    status: "running",
    createdAt: "2026-12-21T12:00:00Z",
    lastActiveAt: "2026-12-21T12:00:00Z",
    acpModes: modes,
  };
  assert.deepEqual(acpComposerModes([acp], "conversation-1"), { sessionId: "acp-1", modes });
  assert.equal(acpComposerModes([acp], "conversation-2"), null);
  assert.equal(acpComposerModes([{ ...acp, status: "exited" }], "conversation-1"), null);
  assert.equal(acpComposerModes([{ ...acp, acpModes: undefined }], "conversation-1"), null);
  assert.equal(
    acpComposerModes([{ ...acp, acpModes: { ...modes, availableModes: [] } }], "conversation-1"),
    null,
  );
});
