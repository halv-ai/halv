import assert from "node:assert/strict";
import test from "node:test";

import type { AgentSession, AgentSessionTitleState } from "../src/agentSessions.ts";
import { applyHarnessTitleState } from "../src/harness/mock-ipc.ts";

// Rust `apply_title_state` trims every layer and drops an AI Vault title that
// has no session id or no text. The harness has to give the same session.

function session(): AgentSession {
  return {
    defaultTitle: "Claude 1",
    generatedTitle: "old",
    customTitle: "old",
    aiVaultTitle: { sessionId: "old", title: "old" },
    generation: 0,
  } as AgentSession;
}

function state(overrides: Partial<AgentSessionTitleState>): AgentSessionTitleState {
  return { defaultTitle: "Gemini 1", generation: 3, ...overrides };
}

test("a resumed session takes every saved title layer, trimmed", () => {
  const target = session();
  applyHarnessTitleState(
    target,
    state({
      generatedTitle: "  Fix the parser  ",
      customTitle: "  Mine  ",
      aiVaultTitle: { sessionId: "  vault-1 ", title: "  Vault title " },
    }),
  );
  assert.equal(target.defaultTitle, "Gemini 1");
  assert.equal(target.generatedTitle, "Fix the parser");
  assert.equal(target.customTitle, "Mine");
  assert.deepEqual(target.aiVaultTitle, { sessionId: "vault-1", title: "Vault title" });
  assert.equal(target.generation, 3);
});

test("a blank AI Vault session id or title is dropped like Rust drops it", () => {
  for (const aiVaultTitle of [
    { sessionId: "   ", title: "Vault title" },
    { sessionId: "vault-1", title: "   " },
  ]) {
    const target = session();
    applyHarnessTitleState(target, state({ aiVaultTitle }));
    assert.equal(target.aiVaultTitle, null);
  }
});

test("a blank default title keeps the one the session has, and blank layers clear", () => {
  const target = session();
  applyHarnessTitleState(target, state({ defaultTitle: "  ", generatedTitle: " ", customTitle: "" }));
  assert.equal(target.defaultTitle, "Claude 1");
  assert.equal(target.generatedTitle, null);
  assert.equal(target.customTitle, null);
});

test("no saved title state leaves the session as launched", () => {
  const target = session();
  applyHarnessTitleState(target, undefined);
  assert.deepEqual(target, session());
});
