import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  addNoticeSession,
  AGENT_RESUME_ID_IGNORED_EVENT,
  AGENT_RESUME_UNCAPTURED_EVENT,
  noticeSessionsInView,
  subscribeSessionNotice,
  syncNoticeSessions,
} from "../src/agentResumeNotices.ts";

type Handler = (payload: unknown) => void;

// A fake event bus. Each listen resolves when the test calls `resolve`, so a
// test can run the cleanup before or after the subscription is ready.
function fakeBus() {
  const handlers = new Map<string, Set<Handler>>();
  const pending: Array<() => void> = [];
  let unlistened = 0;
  const listen = (event: string, handler: Handler) =>
    new Promise<() => void>((resolveListen) => {
      pending.push(() => {
        const set = handlers.get(event) ?? new Set<Handler>();
        set.add(handler);
        handlers.set(event, set);
        resolveListen(() => {
          unlistened += 1;
          set.delete(handler);
        });
      });
    });
  return {
    listen,
    async resolve() {
      for (const ready of pending.splice(0)) ready();
      await new Promise((done) => setImmediate(done));
    },
    emit(event: string, payload: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
    listeners(event: string) {
      return handlers.get(event)?.size ?? 0;
    },
    get unlistened() {
      return unlistened;
    },
  };
}

// The Rust launcher emits these exact names (agent_sessions/mod.rs).
test("the notice event names match the backend", () => {
  assert.equal(AGENT_RESUME_ID_IGNORED_EVENT, "agent-resume-id-ignored");
  assert.equal(AGENT_RESUME_UNCAPTURED_EVENT, "agent-resume-uncaptured");
});

test("a session notice reaches the handler with the session id", async () => {
  const bus = fakeBus();
  const seen: string[] = [];
  subscribeSessionNotice(bus.listen, AGENT_RESUME_UNCAPTURED_EVENT, (id) => seen.push(id), assert.fail);
  await bus.resolve();
  bus.emit(AGENT_RESUME_UNCAPTURED_EVENT, { sessionId: "pane-1" });
  bus.emit("agent-resume-id-ignored", { sessionId: "pane-2" });
  assert.deepEqual(seen, ["pane-1"]);
});

test("the cleanup removes the listener", async () => {
  const bus = fakeBus();
  const seen: string[] = [];
  const cleanup = subscribeSessionNotice(bus.listen, AGENT_RESUME_UNCAPTURED_EVENT, (id) => seen.push(id), assert.fail);
  await bus.resolve();
  assert.equal(bus.listeners(AGENT_RESUME_UNCAPTURED_EVENT), 1);
  cleanup();
  assert.equal(bus.unlistened, 1);
  assert.equal(bus.listeners(AGENT_RESUME_UNCAPTURED_EVENT), 0);
  bus.emit(AGENT_RESUME_UNCAPTURED_EVENT, { sessionId: "pane-1" });
  assert.deepEqual(seen, []);
});

test("a cleanup before the subscription resolves still removes the listener", async () => {
  const bus = fakeBus();
  const seen: string[] = [];
  const cleanup = subscribeSessionNotice(bus.listen, AGENT_RESUME_UNCAPTURED_EVENT, (id) => seen.push(id), assert.fail);
  cleanup();
  await bus.resolve();
  assert.equal(bus.unlistened, 1);
  assert.equal(bus.listeners(AGENT_RESUME_UNCAPTURED_EVENT), 0);
  bus.emit(AGENT_RESUME_UNCAPTURED_EVENT, { sessionId: "pane-1" });
  assert.deepEqual(seen, []);
});

test("a failed subscription goes to the error handler", async () => {
  const errors: unknown[] = [];
  const failure = new Error("no bridge");
  subscribeSessionNotice(() => Promise.reject(failure), AGENT_RESUME_UNCAPTURED_EVENT, assert.fail, (error) => errors.push(error));
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(errors, [failure]);
});

test("a session is noticed once", () => {
  const once = addNoticeSession([], "pane-1");
  assert.deepEqual(once, [{ sessionId: "pane-1", listed: false }]);
  assert.equal(addNoticeSession(once, "pane-1"), once);
  assert.deepEqual(addNoticeSession(once, "pane-2").map((notice) => notice.sessionId), ["pane-1", "pane-2"]);
});

test("a notice without a session id is ignored", () => {
  const none: ReturnType<typeof addNoticeSession> = [];
  assert.equal(addNoticeSession(none, ""), none);
});

test("a closed pane takes its notice with it", () => {
  const listed = new Set(["pane-1"]);
  const isListed = (id: string) => listed.has(id);
  const noticed = addNoticeSession([], "pane-1");
  const synced = syncNoticeSessions(noticed, isListed);
  assert.deepEqual(synced, [{ sessionId: "pane-1", listed: true }]);
  assert.equal(syncNoticeSessions(synced, isListed), synced, "no change keeps the same list");
  // The pane closes, or its conversation is deleted: Halv forgets the session.
  listed.clear();
  assert.deepEqual(syncNoticeSessions(synced, isListed), []);
});

test("a notice that comes before the pane list stays until the pane is listed and closed", () => {
  const listed = new Set<string>();
  const isListed = (id: string) => listed.has(id);
  const early = addNoticeSession([], "pane-1");
  assert.equal(syncNoticeSessions(early, isListed), early);
  listed.add("pane-1");
  const synced = syncNoticeSessions(early, isListed);
  listed.delete("pane-1");
  assert.deepEqual(syncNoticeSessions(synced, isListed), []);
});

test("the notice shows only in the conversation of the noticed pane", () => {
  const owner = new Map<string, string | null>([
    ["pane-a", "conv-a"],
    ["pane-b", "conv-b"],
    ["shell", null],
  ]);
  const conversationOf = (id: string) => owner.get(id);
  assert.deepEqual(noticeSessionsInView(["pane-a", "pane-b"], conversationOf, "conv-a"), ["pane-a"]);
  assert.deepEqual(noticeSessionsInView(["pane-a"], conversationOf, "conv-b"), []);
  assert.deepEqual(noticeSessionsInView(["pane-a"], conversationOf, null), []);
  // A pane without a known conversation keeps the warning visible.
  assert.deepEqual(noticeSessionsInView(["shell", "unknown"], conversationOf, "conv-b"), ["shell", "unknown"]);
});

// A component or launcher test would need the whole App or a Tauri runtime,
// so these tests read the source and check each wire.
function source(path: string) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

test("App subscribes to both launch notices through the helper and returns its cleanup", () => {
  const app = source("../src/App.tsx");
  for (const event of ["AGENT_RESUME_ID_IGNORED_EVENT", "AGENT_RESUME_UNCAPTURED_EVENT"]) {
    assert.match(
      app,
      new RegExp(`useEffect\\(\\(\\) => subscribeSessionNotice\\(\\s*\\(event, handler\\) => ipc\\.events\\.listen\\(event, handler\\),\\s*${event},`),
      `App subscribes to ${event} and returns the cleanup`,
    );
  }
  assert.doesNotMatch(app, /listen<[^>]*>\("agent-resume-/, "App has no hand-written notice listener");
  // The notice shows only for the panes of the conversation on screen.
  assert.match(app, /\{resumeUncapturedInView\.length > 0 \? \(/);
  // A closed pane drops its notice, in the state and in the render.
  assert.match(app, /setResumeUncapturedSessions\(\(current\) => syncNoticeSessions\(current, isNoticeSessionListed\)\)/);
  assert.match(app, /noticeSessionsInView\(\s*syncNoticeSessions\(resumeUncapturedSessions, isNoticeSessionListed\)/);
});

test("the launcher emits both launch notices after a successful spawn", () => {
  const rust = source("../src-tauri/src/agent_sessions/mod.rs");
  const code = rust.slice(0, rust.indexOf("#[cfg(test)]\nmod tests {"));
  const computed = code.indexOf("let uncaptured_notice = resume_uncaptured_notice(");
  const spawned = code.indexOf("let spawned_surface = match surface_mode", computed);
  assert.ok(computed !== -1 && spawned > computed, "the launcher computes the notice before the spawn");
  for (const notice of ["resume_id_notice", "uncaptured_notice"]) {
    const emit = new RegExp(
      `if let Some\\(notice\\) = ${notice} \\{\\s*let _ = self\\.app\\.emit\\(notice\\.event, notice\\.payload\\);\\s*\\}`,
    );
    const at = code.slice(spawned).search(emit);
    assert.notEqual(at, -1, `the launcher emits ${notice} after the spawn`);
  }
});
