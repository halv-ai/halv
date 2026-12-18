import assert from "node:assert/strict";
import { mock, test } from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  FEATURE_FLAGS_STORAGE_KEY,
  NO_REMOTE_FLAGS,
  REMOTE_FLAGS_STORAGE_KEY,
  createFeatureFlagStore,
  readRemoteFlagState,
} from "../src/featureFlags.ts";
// @ts-expect-error Node's test runner needs the source extension.
import {
  REMOTE_FLAGS_MAX_BYTES,
  REMOTE_FLAGS_POLL_MS,
  REMOTE_FLAGS_SHARED_CHECK_MS,
  createRemoteFlagChecker,
  nextRemoteFlagState,
  parseRemoteManifest,
  scheduleRemoteFlagChecks,
} from "../src/remoteFeatureFlags.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

function manifest(revision: number, flags: Record<string, unknown>) {
  return JSON.stringify({ schema: 1, revision, flags });
}

function fetched(body: string) {
  return () => Promise.resolve({ kind: "fetched" as const, body });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function eventTarget() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, listener: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    count() {
      return [...listeners.values()].reduce((total, set) => total + set.size, 0);
    },
  };
}

test("a valid manifest turns off only the known flags that it sets to false", () => {
  assert.deepEqual(
    parseRemoteManifest(manifest(4, { agentChat: false, projectTree: true, futureFlag: false })),
    { ok: true, revision: 4, off: ["agentChat"] },
  );
  assert.deepEqual(parseRemoteManifest(manifest(1, {})), { ok: true, revision: 1, off: [] });
});

test("the manifest refuses any shape that it does not know", () => {
  const refused = [
    "",
    "not json",
    "null",
    "[]",
    JSON.stringify({ schema: 2, revision: 1, flags: {} }),
    JSON.stringify({ schema: 1, revision: 0, flags: {} }),
    JSON.stringify({ schema: 1, revision: 1.5, flags: {} }),
    JSON.stringify({ schema: 1, revision: "3", flags: {} }),
    JSON.stringify({ schema: 1, revision: 1, flags: [] }),
    JSON.stringify({ schema: 1, revision: 1, flags: { agentChat: "off" } }),
    JSON.stringify({ schema: 1, revision: 1, flags: { agentChat: 0 } }),
    JSON.stringify({ schema: 1, revision: 1, flags: {}, enable: ["agentChat"] }),
    JSON.stringify({ schema: 1, flags: {} }),
  ];
  for (const body of refused) {
    const result = parseRemoteManifest(body);
    assert.equal(result.ok, false, body);
  }
});

test("the manifest refuses a body above the size limit, counted in bytes", () => {
  const padding = "é".repeat(REMOTE_FLAGS_MAX_BYTES / 2);
  const body = JSON.stringify({ schema: 1, revision: 1, flags: { [padding]: true } });
  assert.ok(body.length < REMOTE_FLAGS_MAX_BYTES * 2);
  const result = parseRemoteManifest(body);
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.reason, /larger than 16384 bytes/);
});

test("an older revision never replaces a newer one", () => {
  const current = nextRemoteFlagState(
    NO_REMOTE_FLAGS,
    parseRemoteManifest(manifest(5, { agentChat: false })),
    1_000,
  );
  const stale = nextRemoteFlagState(current, parseRemoteManifest(manifest(4, {})), 2_000);
  assert.equal(stale.revision, 5);
  assert.deepEqual(stale.off, ["agentChat"]);
  assert.equal(stale.checkedAt, 2_000);
  const restored = nextRemoteFlagState(current, parseRemoteManifest(manifest(6, {})), 3_000);
  assert.deepEqual(restored, { revision: 6, off: [], checkedAt: 3_000 });
});

test("the remote off wins over a Labs opt-in, and the opt-in comes back after it", async () => {
  const storage = memoryStorage();
  const store = createFeatureFlagStore(() => storage);
  store.set("agentChat", true);
  assert.equal(store.getSnapshot().agentChat, true);
  let changes = 0;
  store.subscribe(() => {
    changes += 1;
  });
  let body = manifest(1, { agentChat: false });
  const checker = createRemoteFlagChecker({
    fetchManifest: () => Promise.resolve({ kind: "fetched" as const, body }),
    storage: () => storage,
    onChange: store.applyRemote,
    now: () => 10_000,
  });

  await checker.check(true);
  assert.equal(store.getSnapshot().agentChat, false);
  assert.equal(changes, 1);
  assert.match(storage.values.get(FEATURE_FLAGS_STORAGE_KEY) ?? "", /"agentChat":true/);

  // A toggle while the remote off holds keeps the opt-in and changes nothing.
  store.toggle("agentChat");
  assert.equal(store.getSnapshot().agentChat, false);
  assert.match(storage.values.get(FEATURE_FLAGS_STORAGE_KEY) ?? "", /"agentChat":true/);

  body = manifest(2, {});
  await checker.check(true);
  assert.equal(store.getSnapshot().agentChat, true);
  assert.equal(changes, 2);
});

test("the remote off can also turn off a shipped flag", async () => {
  const storage = memoryStorage();
  const store = createFeatureFlagStore(() => storage);
  assert.equal(store.getSnapshot().workspaceTabs, true);
  await createRemoteFlagChecker({
    fetchManifest: fetched(manifest(1, { workspaceTabs: false })),
    storage: () => storage,
    onChange: store.applyRemote,
  }).check(true);
  assert.equal(store.getSnapshot().workspaceTabs, false);
});

for (const [failure, make] of [
  ["no storage", () => null],
  [
    "a storage that refuses every write",
    () => {
      const storage = memoryStorage();
      return {
        getItem: (key: string) => storage.getItem(key),
        setItem() {
          throw new Error("QuotaExceededError");
        },
      };
    },
  ],
] as const) {
  test(`with ${failure}, the downloaded remote off still applies and keeps its revision`, async () => {
    const storage = make();
    const store = createFeatureFlagStore(() => storage);
    store.set("agentChat", true);
    assert.equal(store.getSnapshot().workspaceTabs, true);
    let body = manifest(2, { workspaceTabs: false });
    let now = 10_000;
    const checker = createRemoteFlagChecker({
      fetchManifest: () => Promise.resolve({ kind: "fetched" as const, body }),
      storage: () => storage,
      onChange: store.applyRemote,
      now: () => now,
    });

    await checker.check(true);
    assert.equal(store.getSnapshot().workspaceTabs, false);

    // A stale copy from a cache does not bring the flag back.
    body = manifest(1, {});
    now += REMOTE_FLAGS_SHARED_CHECK_MS;
    await checker.check(true);
    assert.equal(store.getSnapshot().workspaceTabs, false);
    // The newest state also counts as the last check, so the window waits.
    let fetches = 0;
    const counted = createRemoteFlagChecker({
      fetchManifest: () => {
        fetches += 1;
        return Promise.resolve({ kind: "fetched" as const, body });
      },
      storage: () => storage,
      onChange: store.applyRemote,
      now: () => now,
    });
    await counted.check(true);
    await counted.check();
    assert.equal(fetches, 1);

    // A newer revision brings the flag back, and the Labs opt-in stayed.
    body = manifest(3, {});
    now += REMOTE_FLAGS_SHARED_CHECK_MS;
    await checker.check(true);
    assert.equal(store.getSnapshot().workspaceTabs, true);
    assert.equal(store.getSnapshot().agentChat, true);
  });
}

test("a newer stored revision replaces the one that the window downloaded", () => {
  const storage = memoryStorage();
  const store = createFeatureFlagStore(() => storage);
  store.applyRemote({ revision: 2, off: ["workspaceTabs"], checkedAt: 1_000 });
  assert.equal(store.getSnapshot().workspaceTabs, false);
  // An older stored revision does not undo it.
  storage.setItem(REMOTE_FLAGS_STORAGE_KEY, JSON.stringify({ revision: 1, off: [], checkedAt: 2_000 }));
  store.refresh();
  assert.equal(store.getSnapshot().workspaceTabs, false);
  // Another window stored revision 3, which brings the flag back.
  storage.setItem(REMOTE_FLAGS_STORAGE_KEY, JSON.stringify({ revision: 3, off: [], checkedAt: 3_000 }));
  store.refresh();
  assert.equal(store.getSnapshot().workspaceTabs, true);
});

test("a write that lands between another window's read and write heals on the next check", async () => {
  const shared = memoryStorage();
  // Window A read the stored state before window B wrote revision 3, and
  // writes its revision 2 after it.
  let frozen: string | null | undefined;
  const viewA = {
    getItem(key: string) {
      return frozen !== undefined && key === REMOTE_FLAGS_STORAGE_KEY ? frozen : shared.getItem(key);
    },
    setItem(key: string, value: string) {
      frozen = undefined;
      shared.setItem(key, value);
    },
  };
  const storeA = createFeatureFlagStore(() => viewA);
  const storeB = createFeatureFlagStore(() => shared);
  const slow = deferred<{ kind: "fetched"; body: string }>();
  const windowA = createRemoteFlagChecker({
    fetchManifest: () => slow.promise,
    storage: () => viewA,
    onChange: storeA.applyRemote,
  });
  let bodyB = manifest(3, {});
  const windowB = createRemoteFlagChecker({
    fetchManifest: () => Promise.resolve({ kind: "fetched" as const, body: bodyB }),
    storage: () => shared,
    onChange: storeB.applyRemote,
  });
  // Revision 1 turned the tabs off everywhere.
  shared.setItem(REMOTE_FLAGS_STORAGE_KEY, JSON.stringify({ revision: 1, off: ["workspaceTabs"], checkedAt: 0 }));
  assert.equal(storeB.getSnapshot().workspaceTabs, false);

  const pending = windowA.check(true);
  frozen = shared.getItem(REMOTE_FLAGS_STORAGE_KEY);
  await windowB.check(true);
  assert.equal(readRemoteFlagState(shared).revision, 3);
  assert.equal(storeB.getSnapshot().workspaceTabs, true);
  slow.resolve({ kind: "fetched", body: manifest(2, { workspaceTabs: false }) });
  await pending;

  // The race left revision 2 in the storage, but window B keeps revision 3.
  assert.equal(readRemoteFlagState(shared).revision, 2);
  storeB.refresh();
  assert.equal(storeB.getSnapshot().workspaceTabs, true);

  // Its next check writes revision 3 back, even from a stale copy.
  bodyB = manifest(2, { workspaceTabs: false });
  await windowB.check(true);
  assert.equal(readRemoteFlagState(shared).revision, 3);
  assert.deepEqual(readRemoteFlagState(shared).off, []);
  storeA.refresh();
  assert.equal(storeA.getSnapshot().workspaceTabs, true);
});

test("offline, an invalid manifest or a failed fetch keeps the last valid state", async () => {
  const storage = memoryStorage();
  const warn = mock.method(console, "warn", () => {});
  try {
    let fetch: () => Promise<{ kind: "fetched"; body: string } | { kind: "unavailable"; reason: string }> =
      fetched(manifest(3, { agentChat: false }));
    let now = 1_000;
    const checker = createRemoteFlagChecker({
      fetchManifest: () => fetch(),
      storage: () => storage,
      onChange: () => {},
      now: () => now,
    });
    await checker.check(true);
    const saved = readRemoteFlagState(storage);
    assert.deepEqual(saved.off, ["agentChat"]);

    for (const next of [
      () => Promise.resolve({ kind: "unavailable" as const, reason: "offline" }),
      () => Promise.reject(new Error("network down")),
      fetched("{\"schema\":1,\"revision\":9,\"flags\":{\"agentChat\":\"no\"}}"),
      fetched("<html>rate limited</html>"),
    ]) {
      fetch = next;
      now += REMOTE_FLAGS_SHARED_CHECK_MS;
      await checker.check(true);
      assert.deepEqual(readRemoteFlagState(storage), saved);
    }
    assert.equal(warn.mock.callCount(), 2);

    // A new app start reads the saved state before any network.
    assert.equal(createFeatureFlagStore(() => storage).getSnapshot().agentChat, false);
  } finally {
    warn.mock.restore();
  }
});

test("a corrupt stored state means no remote off", () => {
  for (const value of ["{", "null", "[]", "{\"revision\":-1,\"off\":[],\"checkedAt\":0}",
    "{\"revision\":1,\"off\":\"agentChat\",\"checkedAt\":0}"]) {
    assert.deepEqual(readRemoteFlagState(memoryStorage({ [REMOTE_FLAGS_STORAGE_KEY]: value })), NO_REMOTE_FLAGS);
  }
  const unknown = memoryStorage({
    [REMOTE_FLAGS_STORAGE_KEY]: JSON.stringify({ revision: 2, off: ["gone", "agentChat"], checkedAt: 5 }),
  });
  assert.deepEqual(readRemoteFlagState(unknown).off, ["agentChat"]);
});

test("only one check runs at a time in a window", async () => {
  const storage = memoryStorage();
  const gate = deferred<{ kind: "fetched"; body: string }>();
  let fetches = 0;
  const checker = createRemoteFlagChecker({
    fetchManifest: () => {
      fetches += 1;
      return gate.promise;
    },
    storage: () => storage,
    onChange: () => {},
  });
  const first = checker.check(true);
  const second = checker.check(true);
  assert.equal(first, second);
  gate.resolve({ kind: "fetched", body: manifest(1, { agentChat: false }) });
  await Promise.all([first, second]);
  assert.equal(fetches, 1);
});

test("a slow window cannot replace the newer revision of a faster window", async () => {
  const storage = memoryStorage();
  const slow = deferred<{ kind: "fetched"; body: string }>();
  const windowA = createRemoteFlagChecker({
    fetchManifest: () => slow.promise,
    storage: () => storage,
    onChange: () => {},
  });
  const windowB = createRemoteFlagChecker({
    fetchManifest: fetched(manifest(8, { agentChat: false })),
    storage: () => storage,
    onChange: () => {},
  });
  const pending = windowA.check(true);
  await windowB.check(true);
  slow.resolve({ kind: "fetched", body: manifest(7, {}) });
  await pending;
  const state = readRemoteFlagState(storage);
  assert.equal(state.revision, 8);
  assert.deepEqual(state.off, ["agentChat"]);
});

test("another window gets the remote off from the storage event", async () => {
  const storage = memoryStorage();
  const listeners = new Set<(event: { key: string | null }) => void>();
  const fakeWindow = {
    addEventListener(_type: string, listener: (event: { key: string | null }) => void) {
      listeners.add(listener);
    },
    removeEventListener(_type: string, listener: (event: { key: string | null }) => void) {
      listeners.delete(listener);
    },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = fakeWindow;
  try {
    const other = createFeatureFlagStore(() => storage);
    other.set("agentChat", true);
    let changes = 0;
    const unsubscribe = other.subscribe(() => {
      changes += 1;
    });
    await createRemoteFlagChecker({
      fetchManifest: fetched(manifest(1, { agentChat: false })),
      storage: () => storage,
      onChange: () => {},
    }).check(true);
    for (const listener of listeners) listener({ key: "unrelated" });
    assert.equal(changes, 0);
    for (const listener of listeners) listener({ key: REMOTE_FLAGS_STORAGE_KEY });
    assert.equal(other.getSnapshot().agentChat, false);
    assert.equal(changes, 1);
    unsubscribe();
    assert.equal(listeners.size, 0);
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
});

test("a window skips the check that another window made less than a minute ago", async () => {
  const storage = memoryStorage();
  let now = 100_000;
  let fetches = 0;
  const make = () =>
    createRemoteFlagChecker({
      fetchManifest: () => {
        fetches += 1;
        return Promise.resolve({ kind: "fetched" as const, body: manifest(1, {}) });
      },
      storage: () => storage,
      onChange: () => {},
      now: () => now,
    });
  await make().check(true);
  await make().check();
  assert.equal(fetches, 1);
  await make().check(true);
  assert.equal(fetches, 2);
  now += REMOTE_FLAGS_SHARED_CHECK_MS;
  await make().check();
  assert.equal(fetches, 3);
  // A clock that went back does not stop the checks.
  now -= 10 * REMOTE_FLAGS_SHARED_CHECK_MS;
  await make().check();
  assert.equal(fetches, 4);
});

test("the schedule checks at start, on resume and every two minutes, and stops", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const calls: boolean[] = [];
    const windowTarget = eventTarget();
    const documentTarget = eventTarget();
    let visible: DocumentVisibilityState = "visible";
    const stop = scheduleRemoteFlagChecks({
      check: (force = false) => {
        calls.push(force);
        return Promise.resolve();
      },
      random: () => 0,
      windowTarget,
      documentTarget,
      visibility: () => visible,
    });
    assert.deepEqual(calls, [true]);
    windowTarget.dispatch("focus");
    windowTarget.dispatch("online");
    documentTarget.dispatch("visibilitychange");
    assert.deepEqual(calls, [true, false, false, false]);
    visible = "hidden";
    documentTarget.dispatch("visibilitychange");
    assert.equal(calls.length, 4);
    mock.timers.tick(REMOTE_FLAGS_POLL_MS);
    assert.deepEqual(calls.slice(4), [false]);
    stop();
    assert.equal(windowTarget.count() + documentTarget.count(), 0);
    mock.timers.tick(10 * REMOTE_FLAGS_POLL_MS);
    assert.equal(calls.length, 5);
  } finally {
    mock.timers.reset();
  }
});

test("a remote off reaches an open window in less than 300 seconds", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    const storage = memoryStorage();
    const store = createFeatureFlagStore(() => storage);
    store.set("agentChat", true);
    let published = manifest(1, {});
    const checker = createRemoteFlagChecker({
      fetchManifest: () => Promise.resolve({ kind: "fetched" as const, body: published }),
      storage: () => storage,
      onChange: store.applyRemote,
    });
    // The longest wait: the last check ran just before the change, and the
    // jitter made the next timer as long as it can be.
    const stop = scheduleRemoteFlagChecks({
      check: checker.check,
      random: () => 0,
      windowTarget: eventTarget(),
      documentTarget: eventTarget(),
      visibility: () => "visible",
    });
    await checker.check(true);
    assert.equal(store.getSnapshot().agentChat, true);

    published = manifest(2, { agentChat: false });
    const changedAt = Date.now();
    let seconds = 0;
    while (store.getSnapshot().agentChat && seconds < 300) {
      mock.timers.tick(1_000);
      seconds += 1;
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    }
    stop();
    assert.equal(store.getSnapshot().agentChat, false);
    const elapsed = (Date.now() - changedAt) / 1_000;
    assert.ok(elapsed <= REMOTE_FLAGS_POLL_MS / 1_000, `took ${elapsed} s`);
  } finally {
    mock.timers.reset();
  }
});
