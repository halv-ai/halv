import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  createTerminalExitMemory,
  TERMINAL_EXIT_MEMORY_MS,
  terminalExitFromSnapshot,
} from "../src/terminalExits.ts";
import type { TerminalSession } from "../src/types.ts";

function row(
  id: string,
  overrides: Partial<TerminalSession> = {},
): TerminalSession {
  return {
    id,
    projectId: 1,
    cwd: "/tmp/project",
    shell: "/bin/zsh",
    pid: 10,
    executionProfile: "full_access",
    agentKind: "codex",
    status: "running",
    cols: 100,
    rows: 24,
    startedAt: "2026-12-13T10:00:00.000Z",
    ...overrides,
  } as TerminalSession;
}

const EXIT_1 = {
  status: "exited" as const,
  exitCode: 1,
  exitedAt: "2026-12-13T10:00:00.400Z",
};

test("a row listed after its exit event takes the exit (#758)", () => {
  const memory = createTerminalExitMemory(() => Date.parse(EXIT_1.exitedAt));
  // Codex exits with 1 before the panel lists its row.
  memory.record("codex-1", EXIT_1);
  const listed = [row("codex-1"), row("shell-1", { agentKind: null })];
  const applied = memory.apply(listed);
  assert.equal(applied[0]?.status, "exited");
  assert.equal(applied[0]?.exitCode, 1);
  assert.equal(applied[0]?.exitedAt, EXIT_1.exitedAt);
  assert.equal(applied[1], listed[1]);
});

test("rows without a remembered exit keep their array", () => {
  const memory = createTerminalExitMemory();
  const listed = [row("codex-1")];
  assert.equal(memory.apply(listed), listed);
  memory.record("other", EXIT_1);
  assert.equal(memory.apply(listed), listed);
});

test("a row that already ended keeps its own result", () => {
  const memory = createTerminalExitMemory(() => Date.parse(EXIT_1.exitedAt));
  memory.record("codex-1", EXIT_1);
  const listed = [row("codex-1", { status: "failed", exitCode: 2 })];
  assert.equal(memory.apply(listed), listed);
});

test("a run that started after the exit stays live", () => {
  const memory = createTerminalExitMemory(() => Date.parse(EXIT_1.exitedAt));
  memory.record("codex-1", EXIT_1);
  const resumed = [row("codex-1", { startedAt: "2026-12-13T10:00:05.000Z" })];
  assert.equal(memory.apply(resumed), resumed);
  assert.equal(memory.has("codex-1"), false);
});

test("old exits are forgotten", () => {
  let now = Date.parse(EXIT_1.exitedAt);
  const memory = createTerminalExitMemory(() => now);
  memory.record("codex-1", EXIT_1);
  now += TERMINAL_EXIT_MEMORY_MS + 1;
  const listed = [row("codex-1")];
  assert.equal(memory.apply(listed), listed);
  assert.equal(memory.has("codex-1"), false);
});

test("an attach snapshot reports the exit of a process that ended first", () => {
  assert.equal(terminalExitFromSnapshot(row("codex-1")), null);
  assert.deepEqual(
    terminalExitFromSnapshot(
      row("codex-1", { status: "exited", exitCode: 1, exitedAt: EXIT_1.exitedAt }),
    ),
    { status: "exited", exitCode: 1, signal: undefined, exitedAt: EXIT_1.exitedAt },
  );
  const now = Date.parse("2026-12-13T10:00:01.000Z");
  assert.equal(
    terminalExitFromSnapshot(row("codex-1", { status: "failed" }), () => now)
      ?.exitedAt,
    new Date(now).toISOString(),
  );
});
