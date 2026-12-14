import assert from "node:assert/strict";
import test from "node:test";
import type { ImportableSession } from "../src/ipc.ts";
import {
  filterImportableSessions,
  importSessionsWorthOffering,
  markProjectOffered,
  projectOffered,
  readOfferedProjects,
  resumeAccountId,
  type OfferedStorage,
} from "../src/sessionImport.ts";

function session(overrides: Partial<ImportableSession>): ImportableSession {
  return {
    agentKind: "claude",
    cliSessionId: "00000001-0000-4000-8000-000000000000",
    cwd: "/work/halv",
    startedAt: "2026-11-02T10:00:00.000Z",
    updatedAt: "2026-11-02T11:00:00+00:00",
    title: "Fix the flaky login test",
    accountId: null,
    openConversationId: null,
    ...overrides,
  };
}

function memoryStorage(): OfferedStorage & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
  };
}

test("filters the import list by agent and by every search word", () => {
  const sessions = [
    session({ cliSessionId: "a", title: "Fix the flaky login test" }),
    session({ cliSessionId: "b", agentKind: "codex", title: "Speed up the build" }),
    session({ cliSessionId: "c", title: null }),
  ];
  assert.deepEqual(filterImportableSessions(sessions, "all", "").map((item) => item.cliSessionId), ["a", "b", "c"]);
  assert.deepEqual(filterImportableSessions(sessions, "codex", "").map((item) => item.cliSessionId), ["b"]);
  assert.deepEqual(filterImportableSessions(sessions, "all", "LOGIN  flaky").map((item) => item.cliSessionId), ["a"]);
  assert.deepEqual(filterImportableSessions(sessions, "claude", "build"), []);
  // The id finds a session with no prompt.
  assert.deepEqual(filterImportableSessions(sessions, "all", "c").map((item) => item.cliSessionId), ["c"]);
});

test("offers the list on a first visit only when a session is not in Halv yet", () => {
  assert.equal(importSessionsWorthOffering({ sessions: [] }), false);
  assert.equal(importSessionsWorthOffering({ sessions: [session({ openConversationId: "c1" })] }), false);
  assert.equal(
    importSessionsWorthOffering({ sessions: [session({ openConversationId: "c1" }), session({})] }),
    true,
  );
});

test("a session of the CLI folder resumes with the system account on a subscription lane only", () => {
  const system = session({ accountId: "system" });
  assert.equal(resumeAccountId(system, { kind: "claudeSubscription" }), "system");
  assert.equal(resumeAccountId(system, { kind: "codexChatGpt" }), "system");
  assert.equal(resumeAccountId(system, { kind: "claudeApiKey" }), undefined);
  assert.equal(resumeAccountId(session({}), { kind: "claudeSubscription" }), undefined);
});

test("records the first-visit offer once per project", () => {
  const storage = memoryStorage();
  assert.equal(markProjectOffered(storage, 7), true);
  assert.equal(markProjectOffered(storage, 7), false);
  assert.equal(markProjectOffered(storage, 8), true);
  assert.deepEqual([...readOfferedProjects(storage)], [7, 8]);
  assert.equal(projectOffered(storage, 7), true);
  assert.equal(projectOffered(storage, 9), false);
  storage.values.set("halv.importSessions.offered.v1", "{broken");
  assert.deepEqual([...readOfferedProjects(storage)], []);
  assert.deepEqual([...readOfferedProjects(null)], []);
});
