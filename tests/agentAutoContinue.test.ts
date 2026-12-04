import assert from "node:assert/strict";
import test from "node:test";
import type { WalletState } from "../src/accountWallet.ts";
import type { TurnStop } from "../src/agentHandoff.ts";
import { createAutoContinueSetting, UsageLimitMemory, automaticTargets, mayOffer, mayReplay } from "../src/agentAutoContinue.ts";

const a = (id: string, extra = {}) => ({ id, email: `${id}@example.test`, plan: "pro", organizationName: null, createdAt: "", managed: true, folderMissing: false, ...extra });
const wallet: WalletState = {
  claude: { activeId: "a", systemDefault: { email: "a@example.test", plan: "pro" }, accounts: [a("a"), a("b"), a("old", { needsSignIn: true }), a("c")] },
  codex: { activeId: null, systemDefault: { email: "codex@example.test", plan: "plus" }, accounts: [], handoffEligible: true }, recovered: false,
};
const stop: TurnStop = { reason: "usageLimit", agentKind: "claude", laneKind: "claudeSubscription", progress: "none", accountId: "a", agentSessionId: "fixture", resetsAt: 200 };
const models = [{ id: "codex-model", label: "Codex", agentBackend: "codex_session" }] as const;

test("defaults off, claims the offer once before a response, and persists refusal", () => {
  const values = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } });
  const s = createAutoContinueSetting(storage);
  assert.deepEqual(s.getSnapshot(), { enabled: false, offered: false });
  assert.equal(mayOffer(stop, s.getSnapshot(), []), false);
  assert.equal(mayOffer(stop, s.getSnapshot(), [a("b")]), true);
  assert.equal(s.claimOffer(), true);
  s.setEnabled(false);
  assert.deepEqual(createAutoContinueSetting(storage).getSnapshot(), { enabled: false, offered: true });
  assert.equal(s.claimOffer(), false);
  s.setEnabled(true);
  assert.equal(createAutoContinueSetting(storage).getSnapshot().enabled, true);
});

test("orders connected wallet accounts, then subscription Codex; excludes limited accounts and attempted destinations", () => {
  const memory = new UsageLimitMemory();
  memory.record(stop, wallet, 100);
  const ids = (attempted = new Set<string>()) => automaticTargets(stop, wallet, models, memory, attempted, 101).map((target) => target.accountId);
  assert.deepEqual(ids(), ["b", "c", "system"]);
  assert.deepEqual(ids(new Set(["claude:b"])), ["c", "system"]);
  memory.record({ ...stop, accountId: "b", resetsAt: undefined }, wallet, 100);
  assert.deepEqual(ids(), ["c", "system"]);
  assert.deepEqual(automaticTargets(stop, { ...wallet, codex: { ...wallet.codex, handoffEligible: false } }, models, memory, new Set(), 101).map(({accountId}) => accountId), ["c"]);
});

test("remembers a limit across chats, including aliases, and releases it on reset or unknown-reset retry", () => {
  const memory = new UsageLimitMemory();
  memory.record(stop, wallet, 100);
  assert.equal(memory.isLimited("claude", null, "A@example.test", 199), true);
  memory.retry(stop, wallet, 199);
  assert.equal(memory.isLimited("claude", "a", null, 199), true);
  assert.equal(memory.isLimited("claude", "a", null, 200), false);
  const unknown = { ...stop, accountId: "b", resetsAt: undefined };
  memory.record(unknown, wallet, 200);
  assert.equal(memory.isLimited("claude", "b", null, 999_999), true);
  memory.retry(unknown, wallet, 999_999);
  assert.equal(memory.isLimited("claude", "b", null, 999_999), false);
});

test("only known reset times survive restart, without account email in storage", () => {
  const values = new Map<string, string>();
  const storage = () => ({ getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } });
  const memory = new UsageLimitMemory(storage, 100);
  memory.record(stop, wallet, 100);
  memory.record({ ...stop, accountId: "b", resetsAt: undefined }, wallet, 100);
  assert.deepEqual(new UsageLimitMemory(storage, 101).active(101), [{ agent: "claude", id: "a", email: null, resetsAt: 200 }]);
  assert.deepEqual(new UsageLimitMemory(storage, 201).active(201), []);
  assert.ok([...values.values()].every((value) => !value.includes("example.test")));
});

test("only a recognized subscription usage limit without tool activity can replay", () => {
  assert.equal(mayReplay(stop), true);
  assert.equal(mayReplay({ ...stop, progress: "partialText" }), true);
  assert.equal(mayReplay({ ...stop, progress: "toolActivity" }), false);
  assert.equal(mayReplay({ ...stop, reason: "error" }), false);
  assert.equal(mayReplay({ ...stop, reason: "unavailable" }), false);
  assert.equal(mayReplay({ ...stop, laneKind: "claudeApiKey" }), false);
});
