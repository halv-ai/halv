import assert from "node:assert/strict";
import test from "node:test";

import { createAgentSession } from "../src/agentSessions.ts";
import { setIpcTransport, tauriTransport, type Transport } from "../src/ipc.ts";

type Call = { name: string; args: Record<string, unknown> | undefined };

function recordCalls(): Call[] {
  const calls: Call[] = [];
  const transport: Transport = {
    invoke: (async (name: string, args?: Record<string, unknown>) => {
      calls.push({ name, args });
      return { id: "session" };
    }) as Transport["invoke"],
    listen: async () => () => undefined,
  };
  setIpcTransport(transport);
  return calls;
}

const base = {
  agentKind: "claude" as const,
  lane: { kind: "claudeSubscription" as const },
  cwd: "/tmp/project",
};

test("each launch command gets the account that the launcher chose", async () => {
  const calls = recordCalls();
  try {
    await createAgentSession({ ...base, mode: "gui", accountId: "a1b2c3d4e5f6" });
    await createAgentSession({
      ...base,
      mode: "terminal_embedded",
      cols: 80,
      rows: 24,
      accountId: "system",
    });
  } finally {
    setIpcTransport(tauriTransport);
  }
  assert.deepEqual(
    calls.map((call) => [call.name, call.args?.accountId]),
    [
      ["agent_session_create", "a1b2c3d4e5f6"],
      ["agent_terminal_create", "system"],
    ],
  );
});

test("Ghostty não inicia com uma conta diferente da solicitada", async () => {
  const calls = recordCalls();
  try {
    await assert.rejects(
      createAgentSession({ ...base, mode: "terminal_ghostty", accountId: "system" }),
      /Ghostty/,
    );
    assert.deepEqual(calls, []);
  } finally {
    setIpcTransport(tauriTransport);
  }
});

test("a launch without an account sends none, so it uses the active account", async () => {
  const calls = recordCalls();
  try {
    await createAgentSession({ ...base, mode: "gui" });
    await createAgentSession({ ...base, mode: "terminal_embedded", cols: 80, rows: 24 });
    await createAgentSession({ ...base, mode: "terminal_ghostty" });
  } finally {
    setIpcTransport(tauriTransport);
  }
  assert.equal(calls.length, 3);
  for (const call of calls) {
    // O JSON omite `undefined`; o backend não recebe `accountId`.
    assert.equal(JSON.parse(JSON.stringify(call.args)).accountId, undefined, call.name);
  }
});
