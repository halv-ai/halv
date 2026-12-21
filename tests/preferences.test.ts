import assert from "node:assert/strict";
import test from "node:test";

import {
  dotShortcutVisible,
  parseSubagentConcurrencyLimit,
  remoteAttentionKinds,
  saveRemoteAttentionKind,
} from "../src/preferences.ts";

test("treats an empty subagent concurrency preference as Unlimited", () => {
  assert.deepEqual(parseSubagentConcurrencyLimit(""), {
    valid: true,
    limit: null,
  });
  assert.deepEqual(parseSubagentConcurrencyLimit("   "), {
    valid: true,
    limit: null,
  });
});

test("accepts positive integer subagent concurrency limits without a product cap", () => {
  assert.deepEqual(parseSubagentConcurrencyLimit("1"), {
    valid: true,
    limit: 1,
  });
  assert.deepEqual(parseSubagentConcurrencyLimit("1000000"), {
    valid: true,
    limit: 1_000_000,
  });
  assert.deepEqual(
    parseSubagentConcurrencyLimit(String(Number.MAX_SAFE_INTEGER)),
    { valid: true, limit: Number.MAX_SAFE_INTEGER },
  );
});

test("hides the Dot shortcut unless the preference is explicitly true", () => {
  assert.equal(dotShortcutVisible(null), false);
  assert.equal(dotShortcutVisible(undefined), false);
  // A preferences object from an older release has no key.
  assert.equal(dotShortcutVisible({}), false);
  assert.equal(dotShortcutVisible({ showDotShortcut: false }), false);
  assert.equal(dotShortcutVisible({ showDotShortcut: true }), true);
});

test("rejects zero, negative, fractional, exponent, and non-numeric limits", () => {
  for (const value of ["0", "-1", "1.5", "1e3", "agents"]) {
    assert.deepEqual(parseSubagentConcurrencyLimit(value), { valid: false });
  }
});

test("phone notification kinds stay on unless explicitly turned off", () => {
  const allOn = {
    approvalsAndQuestions: true,
    finishedTurns: true,
    failedTurns: true,
  };
  for (const value of [undefined, null, "off", 3, {}]) {
    assert.deepEqual(remoteAttentionKinds(value), allOn);
  }
  assert.deepEqual(
    remoteAttentionKinds({ finishedTurns: false, failedTurns: "no", extra: 1 }),
    { ...allOn, finishedTurns: false },
  );
});

test("saving one phone notification switch keeps the others as saved, not as loaded", async () => {
  // This window loaded everything on; another window then turned failed turns off.
  let saved: unknown = {
    approvalsAndQuestions: true,
    finishedTurns: true,
    failedTurns: false,
  };
  const writes: unknown[] = [];
  const store = {
    get: () => Promise.resolve({ remoteAttentionKinds: saved }),
    set: (kinds: unknown) => {
      writes.push(kinds);
      saved = kinds;
      return Promise.resolve({ remoteAttentionKinds: saved });
    },
  };

  const result = await saveRemoteAttentionKind(store, "finishedTurns", false);

  assert.deepEqual(writes, [
    { approvalsAndQuestions: true, finishedTurns: false, failedTurns: false },
  ]);
  assert.deepEqual(result, {
    approvalsAndQuestions: true,
    finishedTurns: false,
    failedTurns: false,
  });
});

test("saving a phone notification switch over damaged preferences writes only clean values", async () => {
  const writes: unknown[] = [];
  const store = {
    get: () => Promise.resolve({ remoteAttentionKinds: { approvalsAndQuestions: "no" } }),
    set: (kinds: unknown) => {
      writes.push(kinds);
      return Promise.resolve({ remoteAttentionKinds: kinds });
    },
  };

  await saveRemoteAttentionKind(store, "failedTurns", false);

  assert.deepEqual(writes, [
    { approvalsAndQuestions: true, finishedTurns: true, failedTurns: false },
  ]);
});

test("a failed re-read saves nothing", async () => {
  let wrote = false;
  const store = {
    get: () => Promise.reject(new Error("offline")),
    set: (kinds: unknown) => {
      wrote = true;
      return Promise.resolve({ remoteAttentionKinds: kinds });
    },
  };

  await assert.rejects(saveRemoteAttentionKind(store, "approvalsAndQuestions", false), /offline/);
  assert.equal(wrote, false);
});
