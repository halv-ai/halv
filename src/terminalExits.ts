import type { TerminalSession } from "./types.ts";

/** The end of a terminal process, as its exit event or its attach snapshot
 *  reported it. */
export type TerminalExit = {
  status: "exited" | "failed";
  exitCode?: number;
  signal?: string;
  exitedAt: string;
};

/** Exits are kept this long for a row that the panel does not list yet. */
export const TERMINAL_EXIT_MEMORY_MS = 5 * 60_000;

/**
 * Remembers terminal exits for rows that the panel has not listed yet. A
 * session can exit before the list that names it arrives: a new tab whose
 * agent fails at once, or a refresh read before the exit. The exit event
 * comes only once, so a row that arrives later as "running" must take it,
 * or its pane shows a live process that already ended (#758).
 */
export function createTerminalExitMemory(now: () => number = Date.now) {
  const exits = new Map<string, TerminalExit & { recordedAt: number }>();

  function forgetOld() {
    const cutoff = now() - TERMINAL_EXIT_MEMORY_MS;
    for (const [sessionId, exit] of exits) {
      if (exit.recordedAt < cutoff) exits.delete(sessionId);
    }
  }

  return {
    record(sessionId: string, exit: TerminalExit) {
      forgetOld();
      exits.set(sessionId, { ...exit, recordedAt: now() });
    },
    /** Applies the remembered exits to rows still listed as running. It
     *  returns the same array when no row changes. */
    apply(rows: TerminalSession[]): TerminalSession[] {
      if (exits.size === 0) return rows;
      forgetOld();
      let changed = false;
      const next = rows.map((row) => {
        const exit = exits.get(row.id);
        if (!exit || row.status !== "running") return row;
        // A row that started after the exit is a new run of the session.
        const started = Date.parse(row.startedAt);
        if (Number.isFinite(started) && started > Date.parse(exit.exitedAt)) {
          exits.delete(row.id);
          return row;
        }
        changed = true;
        return {
          ...row,
          status: exit.status,
          exitCode: exit.exitCode,
          signal: exit.signal,
          exitedAt: exit.exitedAt,
        };
      });
      return changed ? next : rows;
    },
    has(sessionId: string) {
      return exits.has(sessionId);
    },
  };
}

/** The exit that an attach snapshot reports, when the session ended. */
export function terminalExitFromSnapshot(
  session: Pick<TerminalSession, "status" | "exitCode" | "signal" | "exitedAt">,
  now: () => number = Date.now,
): TerminalExit | null {
  if (session.status === "running") return null;
  return {
    status: session.status,
    exitCode: session.exitCode,
    signal: session.signal,
    exitedAt: session.exitedAt ?? new Date(now()).toISOString(),
  };
}
