import assert from "node:assert/strict";
import test from "node:test";
import { matchesChatSubscriptionRoute, readChatRouteHold, writeChatRouteHold } from "../src/chatSubscriptionRoute.ts";

test("holds only the selected conversation across new readers, until explicitly cleared", () => {
  const rows = new Map<string, string>();
  const newStorage = () => ({
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => { rows.set(key, value); },
    removeItem: (key: string) => { rows.delete(key); },
  }) as Storage;
  assert.equal(writeChatRouteHold(newStorage(), "fixture-chat", true), true);
  assert.deepEqual([...rows.values()], ["1"]);
  assert.equal(readChatRouteHold(newStorage(), "fixture-chat"), true);
  assert.equal(readChatRouteHold(newStorage(), "other-chat"), false);
  assert.equal(writeChatRouteHold(newStorage(), "fixture-chat", false), true);
  assert.equal(readChatRouteHold(newStorage(), "fixture-chat"), false);
});

test("unavailable local storage cannot prove that there is no hold", () => {
  const storage = {
    getItem: () => { throw new Error("Fixture: storage unavailable"); },
    setItem: () => { throw new Error("Fixture: storage unavailable"); },
  } as unknown as Storage;
  for (const unavailable of [null, storage]) {
    assert.equal(readChatRouteHold(unavailable, "fixture-chat"), true);
    assert.equal(writeChatRouteHold(unavailable, "fixture-chat", true), false);
  }
});

const sent = {
  conversationId: "fixture-chat",
  agentBackend: "codex_session",
  accountId: "fixture-account",
  model: "gpt-fixture",
} as const;

const saved = {
  id: sent.conversationId,
  agentBackend: sent.agentBackend,
  subscriptionAccountId: sent.accountId,
  agentSessionModel: sent.model,
};

test("confirms an exact Codex tuple for bare and catalog send models", () => {
  assert.equal(matchesChatSubscriptionRoute(saved, sent), true);
  assert.equal(matchesChatSubscriptionRoute(saved, { ...sent, model: "codex-cli/gpt-fixture" }), true);
});

test("compares Claude aliases and full IDs as distinct canonical models", () => {
  const claude = { ...sent, agentBackend: "claude_session" as const };
  const row = { ...saved, agentBackend: claude.agentBackend, agentSessionModel: "sonnet" };
  assert.equal(matchesChatSubscriptionRoute(row, { ...claude, model: "sonnet" }), true);
  assert.equal(matchesChatSubscriptionRoute(row, { ...claude, model: "claude-cli/sonnet" }), true);
  const fullModel = { ...claude, model: "claude-cli/claude-sonnet-fixture[1m]" };
  assert.equal(matchesChatSubscriptionRoute(row, fullModel), false);
  assert.equal(matchesChatSubscriptionRoute({ ...row, agentSessionModel: "claude-sonnet-fixture[1m]" }, fullModel), true);
});

test("each field of the saved tuple must match exactly", () => {
  assert.equal(matchesChatSubscriptionRoute({ ...saved, id: "fixture-other-chat" }, sent), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentBackend: "claude_session" }, sent), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, subscriptionAccountId: "Fixture-account" }, sent), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentSessionModel: "gpt-other-fixture" }, sent), false);
});

test("normalizes only the sent model, not the saved tuple", () => {
  const request = { ...sent, model: "\u0085codex-cli/gpt-fixture \n" };
  assert.equal(matchesChatSubscriptionRoute(saved, request), true);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentSessionModel: "codex-cli/gpt-fixture" }, request), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentSessionModel: "gpt-fixture " }, request), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, subscriptionAccountId: "fixture-account " }, request), false);
  assert.equal(matchesChatSubscriptionRoute(saved, { ...sent, model: "\ufeffgpt-fixture" }), false);
});

test("does not confirm a missing or incomplete route", () => {
  const { id, agentBackend, agentSessionModel } = saved;
  assert.equal(matchesChatSubscriptionRoute(undefined, sent), false);
  assert.equal(matchesChatSubscriptionRoute(null, sent), false);
  assert.equal(matchesChatSubscriptionRoute({ id, agentBackend, agentSessionModel }, sent), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, subscriptionAccountId: null }, sent), false);
  const withoutSessionModel = { ...saved, model: sent.model, agentSessionModel: null };
  assert.equal(matchesChatSubscriptionRoute(withoutSessionModel, sent), false);
  assert.equal(matchesChatSubscriptionRoute(saved, { ...sent, conversationId: null }), false);
  assert.equal(matchesChatSubscriptionRoute(saved, { ...sent, accountId: undefined }), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, subscriptionAccountId: " " }, { ...sent, accountId: " " }), false);
});

test("does not infer a subscription model or backend from incomplete send data", () => {
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentSessionModel: "gpt-5.5" }, { ...sent, model: " " }), false);
  assert.equal(matchesChatSubscriptionRoute(saved, { ...sent, agentBackend: null }), false);
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentSessionModel: "sonnet" }, { ...sent, model: "sonnet" }), false);
  const kimi = { ...sent, agentBackend: "kimi_session" as const, model: "kimi-for-coding" };
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentBackend: kimi.agentBackend, agentSessionModel: kimi.model }, kimi), false);
  const claude = { ...sent, agentBackend: "claude_session" as const, model: "gpt-fixture" };
  assert.equal(matchesChatSubscriptionRoute({ ...saved, agentBackend: claude.agentBackend, agentSessionModel: "sonnet" }, claude), false);
});
