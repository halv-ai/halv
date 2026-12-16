import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_TERMINAL_APP_STORAGE_KEY,
  agentTerminalMode,
  createAgentTerminalAppStore,
  readAgentTerminalApp,
} from "../src/agentTerminalApp.ts";
import { RETIRED_PRO_MODE_STORAGE_KEY } from "../src/retiredProMode.ts";

function memoryStorage(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

const ready = { found: true, version: "1.3.0", applescriptReady: true };

test("opens Ghostty only when it is the choice and its automation is ready", () => {
  assert.equal(agentTerminalMode("ghostty", ready), "terminal_ghostty");
  assert.equal(
    agentTerminalMode("ghostty", { ...ready, version: "1.2.0", applescriptReady: false }),
    "terminal_embedded",
  );
  assert.equal(agentTerminalMode("ghostty", null), "terminal_embedded");
  assert.equal(agentTerminalMode("built-in", ready), "terminal_embedded");
});

test("starts from the retired toggle, and a choice wins over it", () => {
  assert.equal(readAgentTerminalApp(memoryStorage()), "ghostty");
  assert.equal(
    readAgentTerminalApp(memoryStorage({ [RETIRED_PRO_MODE_STORAGE_KEY]: "true" })),
    "ghostty",
  );
  const off = { [RETIRED_PRO_MODE_STORAGE_KEY]: "false" };
  assert.equal(readAgentTerminalApp(memoryStorage(off)), "built-in");
  assert.equal(
    readAgentTerminalApp(memoryStorage({ ...off, [AGENT_TERMINAL_APP_STORAGE_KEY]: "ghostty" })),
    "ghostty",
  );
  // An unknown value is no choice.
  assert.equal(
    readAgentTerminalApp(memoryStorage({ ...off, [AGENT_TERMINAL_APP_STORAGE_KEY]: "kitty" })),
    "built-in",
  );
});

test("tells each subscriber about a new choice, and saves it", () => {
  const storage = memoryStorage();
  const store = createAgentTerminalAppStore(() => storage);
  const seen: string[] = [];
  const unsubscribe = store.subscribe(() => seen.push(store.getSnapshot()));

  store.set("built-in");
  store.set("built-in");
  unsubscribe();
  store.set("ghostty");

  assert.deepEqual(seen, ["built-in"]);
  assert.equal(store.getSnapshot(), "ghostty");
  assert.equal(storage.values.get(AGENT_TERMINAL_APP_STORAGE_KEY), "ghostty");
});

test("keeps the choice for this run when the storage refuses it", () => {
  const store = createAgentTerminalAppStore(() => ({
    getItem: () => null,
    setItem: () => {
      throw new Error("storage refused");
    },
  }));
  store.set("built-in");
  assert.equal(store.getSnapshot(), "built-in");
});
