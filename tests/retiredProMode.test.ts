import assert from "node:assert/strict";
import test from "node:test";
import {
  newConversationTools,
  readRetiredProMode,
  RETIRED_PRO_MODE_APPLIED_STORAGE_KEY,
  RETIRED_PRO_MODE_STORAGE_KEY,
  settleNewConversationTools,
} from "../src/retiredProMode.ts";

function memoryStorage(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const refusingStorage = {
  getItem: (): string | null => {
    throw new Error("storage refused");
  },
  setItem: () => {
    throw new Error("storage refused");
  },
};

test("reads the saved value of the retired toggle", () => {
  assert.equal(RETIRED_PRO_MODE_STORAGE_KEY, "halv.agent-session-pro-mode");
  assert.equal(readRetiredProMode(memoryStorage()), null);
  assert.equal(readRetiredProMode(memoryStorage({ [RETIRED_PRO_MODE_STORAGE_KEY]: "true" })), true);
  assert.equal(readRetiredProMode(memoryStorage({ [RETIRED_PRO_MODE_STORAGE_KEY]: "false" })), false);
  assert.equal(readRetiredProMode(refusingStorage), null);
});

test("the retired value decides the tools until the first save of the defaults", () => {
  const off = memoryStorage({ [RETIRED_PRO_MODE_STORAGE_KEY]: "false" });
  // The toggle was off, so new text conversations had no tools, also when
  // the saved preference said so.
  assert.equal(newConversationTools(true, off), false);
  assert.equal(newConversationTools(null, off), false);
  // Never touched or on: with tools.
  assert.equal(newConversationTools(false, memoryStorage()), true);
  assert.equal(
    newConversationTools(false, memoryStorage({ [RETIRED_PRO_MODE_STORAGE_KEY]: "true" })),
    true,
  );
});

test("after the first save only the saved preference counts", () => {
  const storage = memoryStorage({ [RETIRED_PRO_MODE_STORAGE_KEY]: "false" });
  settleNewConversationTools(storage);
  assert.equal(storage.values.get(RETIRED_PRO_MODE_APPLIED_STORAGE_KEY), "true");
  assert.equal(newConversationTools(true, storage), true);
  assert.equal(newConversationTools(false, storage), false);
  assert.equal(newConversationTools(undefined, storage), true);
  // An older version still finds its value.
  assert.equal(storage.values.get(RETIRED_PRO_MODE_STORAGE_KEY), "false");
});

test("a storage that refuses access keeps the saved preference", () => {
  assert.equal(newConversationTools(false, refusingStorage), false);
  assert.equal(newConversationTools(null, refusingStorage), true);
  assert.doesNotThrow(() => settleNewConversationTools(refusingStorage));
});
