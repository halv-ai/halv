// Claude terminal continuations resume the same CLI session in the same pane.
import { stoppedAccountEmail, SYSTEM_ACCOUNT_ID, type TurnStop, type UsageLimitWindow } from "./agentHandoff.ts";
import type { AutoContinuePrefs, UsageLimitMemory } from "./agentAutoContinue.ts";
import type { WalletRestartCheck, WalletState } from "./accountWallet.ts";
import type { AgentStatusEntry } from "./agentPaneStatus.ts";

export const TERMINAL_USAGE_LIMIT_EVENT = "terminal-usage-limit";

/** The payload of `terminal-usage-limit`. */
export type TerminalUsageLimit = {
  sessionId: string;
  cliSessionId: string;
  // The wallet account of the pane launch. Null is System default.
  accountId: string | null;
  window: UsageLimitWindow;
  // Unix milliseconds.
  resetsAt: number;
  // Unix milliseconds of the refusal record, when it had a timestamp.
  refusedAt: number | null;
  // The chain of records reaches the user prompt of the refused turn.
  promptKnown: boolean;
  // A tool call or a tool result is between that prompt and the refusal.
  toolActivity: boolean;
  // Null when the CLI did not write the field.
  failedResponseHadNoToolCall: boolean | null;
  refusalUuid: string;
};

const WINDOWS: readonly UsageLimitWindow[] = ["weekly", "session", "unknown"];

/** Reads the event payload. A malformed value gives null. */
export function parseTerminalUsageLimit(value: unknown): TerminalUsageLimit | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const text = (key: string) =>
    typeof record[key] === "string" && record[key] !== "" ? (record[key] as string) : null;
  const sessionId = text("sessionId");
  const cliSessionId = text("cliSessionId");
  const refusalUuid = text("refusalUuid");
  const resetsAt = record.resetsAt;
  if (
    !sessionId ||
    !cliSessionId ||
    !refusalUuid ||
    typeof resetsAt !== "number" ||
    !Number.isFinite(resetsAt) ||
    typeof record.promptKnown !== "boolean" ||
    typeof record.toolActivity !== "boolean"
  ) {
    return null;
  }
  const accountId = text("accountId");
  return {
    sessionId,
    cliSessionId,
    accountId: accountId === SYSTEM_ACCOUNT_ID ? null : accountId,
    window: WINDOWS.includes(record.window as UsageLimitWindow)
      ? (record.window as UsageLimitWindow)
      : "unknown",
    resetsAt,
    refusedAt:
      typeof record.refusedAt === "number" && Number.isFinite(record.refusedAt)
        ? record.refusedAt
        : null,
    promptKnown: record.promptKnown,
    toolActivity: record.toolActivity,
    failedResponseHadNoToolCall:
      typeof record.failedResponseHadNoToolCall === "boolean"
        ? record.failedResponseHadNoToolCall
        : null,
    refusalUuid,
  };
}

/** The limit as a typed stop, so the handoff helpers of #144 apply. */
export function terminalLimitStop(
  limit: TerminalUsageLimit,
  progress: TurnStop["progress"] = limit.toolActivity ? "toolActivity" : "none",
): TurnStop & { agentKind: "claude" } {
  return {
    reason: "usageLimit",
    window: limit.window,
    resetsAt: limit.resetsAt,
    progress,
    agentKind: "claude",
    laneKind: "claudeSubscription",
    accountId: limit.accountId,
    agentSessionId: limit.sessionId,
  };
}

export type TerminalLimitTarget = { accountId: string; email: string };

/** Wallet metadata finds candidates. Only the restart check confirms them. */
export function terminalLimitTargets({
  limit, wallet, memory, attempted = new Set(), now = Date.now(),
}: {
  limit: TerminalUsageLimit;
  wallet: WalletState | null;
  memory: UsageLimitMemory;
  attempted?: ReadonlySet<string>;
  now?: number;
}): TerminalLimitTarget[] {
  if (!wallet || now >= limit.resetsAt) return [];
  const sourceEmail = limitedAccountEmail(limit, wallet)?.trim().toLowerCase();
  return wallet.claude.accounts.filter((account) =>
    account.id !== (limit.accountId ?? SYSTEM_ACCOUNT_ID) &&
    account.id !== SYSTEM_ACCOUNT_ID &&
    (!sourceEmail || account.email.trim().toLowerCase() !== sourceEmail) &&
    !account.folderMissing && !account.needsSignIn && !attempted.has(account.id) &&
    !memory.isLimited("claude", account.id, account.email, now),
  ).map(({ id, email }) => ({ accountId: id, email }));
}

export async function confirmTerminalLimitTarget(check: () => Promise<WalletRestartCheck>) {
  try {
    const result = await check();
    return result?.blocker === null && result.fresh === false && result.terminalLimitEligible === true;
  } catch {
    return false;
  }
}

/** How long a StopFailure may be away from the refusal and still agree. */
export const SECOND_SOURCE_WINDOW_MS = 10_000;

/** The StopFailure hook of the pane reports the same usage limit. */
export function stopFailureAgrees(
  limit: Pick<TerminalUsageLimit, "refusedAt">,
  entry: Pick<AgentStatusEntry, "stopFailure"> | undefined,
  windowMs = SECOND_SOURCE_WINDOW_MS,
) {
  const failure = entry?.stopFailure;
  if (!failure || failure.error !== "rate_limit" || limit.refusedAt === null) return false;
  return Math.abs(failure.at - limit.refusedAt) <= windowMs;
}

/**
 * The refusal record alone allows an automatic continuation: Halv knows the
 * refused prompt, and the turn ran no tool.
 */
export function recordAllowsAutomatic(limit: TerminalUsageLimit) {
  return (
    limit.promptKnown &&
    !limit.toolActivity &&
    limit.failedResponseHadNoToolCall !== false
  );
}

export type TerminalLimitMode = "automatic" | "manual";

/**
 * Halv continues by itself only when the record allows it, a second source
 * agrees, and the user turned the setting on. Else the pane shows a card.
 */
export function terminalLimitMode({
  limit,
  prefs,
  secondSource,
}: {
  limit: TerminalUsageLimit;
  prefs: AutoContinuePrefs;
  secondSource: boolean;
}): TerminalLimitMode {
  return prefs.enabled && secondSource && recordAllowsAutomatic(limit) ? "automatic" : "manual";
}

/**
 * The pane rests at its limit. Claude Code shows a menu after a limit; the
 * presence file reports it as a dialog wait. A pane that works, or that
 * asks for an approval or an answer, does not rest.
 */
export function paneRestsAtLimit(entry: Pick<AgentStatusEntry, "status" | "reason"> | undefined) {
  if (!entry) return true;
  if (entry.status === "working" || entry.status === "needsApproval") return false;
  if (entry.status === "needsInput") return entry.reason === "dialog";
  return true;
}

/** The email of the account at its limit, if Halv knows it. */
export function limitedAccountEmail(limit: TerminalUsageLimit, wallet: WalletState | null) {
  return stoppedAccountEmail(terminalLimitStop(limit), wallet);
}

export type TerminalLimitPhase =
  // Halv waits for a second source before an automatic continuation.
  | "checking"
  // The card waits for the user.
  | "card"
  // A continuation runs.
  | "continuing"
  // The last continuation failed. The card shows the error.
  | "failed";

export type TerminalLimitEntry = {
  limit: TerminalUsageLimit;
  paneId: string | null;
  targets: readonly TerminalLimitTarget[];
  phase: TerminalLimitPhase;
  error: string | null;
};

export type TerminalLimitContinuer = {
  paneId: (sessionId: string) => string | undefined;
  continue: (sessionId: string, target: TerminalLimitTarget) => Promise<void>;
};

export type TerminalLimitSnapshot = {
  entries: Readonly<Record<string, TerminalLimitEntry>>;
};

type LedgerRow = {
  paneId: string;
  sessionId: string;
  resetsAt: number;
  attempted: string[];
  hidden: boolean;
};

type LedgerStorage = Pick<Storage, "getItem" | "setItem">;
const LEDGER_KEY = "halv.terminal-limit.v1";
const refusalKey = (paneId: string, limit: TerminalUsageLimit) =>
  JSON.stringify([paneId, limit.cliSessionId, limit.refusalUuid]);

/** Persist only refusal and account IDs. Claim the destination before the stop. */
export function createTerminalLimitLedger(storage: () => LedgerStorage, now = Date.now) {
  function read(): Map<string, LedgerRow> {
    const raw = storage().getItem(LEDGER_KEY);
    return new Map((raw ? JSON.parse(raw) as [string, LedgerRow][] : [])
      .filter(([, row]) => row.resetsAt > now()));
  }
  function update(paneId: string, limit: TerminalUsageLimit, change: (row: LedgerRow) => boolean) {
    try {
      if (limit.resetsAt <= now()) return false;
      const rows = read();
      const key = refusalKey(paneId, limit);
      const row = rows.get(key) ?? { paneId, sessionId: limit.sessionId, resetsAt: limit.resetsAt, attempted: [], hidden: false };
      if (!change(row)) return false;
      rows.set(key, row);
      storage().setItem(LEDGER_KEY, JSON.stringify([...rows]));
      return true;
    } catch {
      // Without a durable claim, a reload could repeat this attempt.
      return false;
    }
  }
  return {
    status(paneId: string, limit: TerminalUsageLimit) {
      try {
        const row = read().get(refusalKey(paneId, limit));
        return { hidden: row?.hidden === true, attempted: new Set(row?.attempted), available: true };
      } catch {
        return { hidden: false, attempted: new Set<string>(), available: false };
      }
    },
    claim(paneId: string, limit: TerminalUsageLimit, accountId: string) {
      return update(paneId, limit, (row) => {
        if (row.hidden || row.attempted.includes(accountId)) return false;
        row.sessionId = limit.sessionId;
        row.attempted.push(accountId);
        return true;
      });
    },
    hide(paneId: string, limit: TerminalUsageLimit) {
      return update(paneId, limit, (row) => (row.hidden = true));
    },
    needsRecovery(paneId: string, sessionId: string) {
      try {
        return [...read().values()].some((row) =>
          row.paneId === paneId && row.sessionId === sessionId && row.attempted.length > 0);
      } catch {
        return false;
      }
    },
  };
}

export function createTerminalLimitStore(isHidden?: (paneId: string, limit: TerminalUsageLimit) => boolean) {
  let snapshot: TerminalLimitSnapshot = { entries: {} };
  const listeners = new Set<() => void>();
  const seen = new Set<string>();
  const notes = new Map<string, string>();
  const continuers = new Set<TerminalLimitContinuer>();
  let stopListening: (() => void) | null = null;

  const commit = (entries: Record<string, TerminalLimitEntry>) => {
    snapshot = { entries };
    for (const listener of listeners) listener();
  };

  const store = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    /** Adds a new limit. Returns false for a refusal that the store had. */
    note(limit: TerminalUsageLimit) {
      const key = `${limit.sessionId}\n${limit.refusalUuid}`;
      if (seen.has(key)) return false;
      for (const continuer of continuers) {
        const paneId = continuer.paneId(limit.sessionId);
        if (paneId && isHidden?.(paneId, limit)) return false;
      }
      seen.add(key);
      commit({ ...snapshot.entries, [limit.sessionId]: { limit, paneId: null, targets: [], phase: "checking", error: null } });
      return true;
    },
    update(limit: TerminalUsageLimit, patch: Partial<Omit<TerminalLimitEntry, "limit">>) {
      const entry = snapshot.entries[limit.sessionId];
      if (entry?.limit !== limit) return;
      commit({ ...snapshot.entries, [limit.sessionId]: { ...entry, ...patch } });
    },
    dismiss(limit: TerminalUsageLimit) {
      if (snapshot.entries[limit.sessionId]?.limit !== limit) return;
      const next = { ...snapshot.entries };
      delete next[limit.sessionId];
      commit(next);
    },
    setNote(sessionId: string, text: string) {
      notes.set(sessionId, text);
    },
    noteFor(sessionId: string) {
      return notes.get(sessionId) ?? null;
    },
    /** A terminal panel runs the continuations of the panes it shows. */
    registerContinuer(continuer: TerminalLimitContinuer) {
      continuers.add(continuer);
      return () => {
        continuers.delete(continuer);
      };
    },
    /** The card asks the panel of the pane to continue on a target. */
    requestContinue(sessionId: string, target: TerminalLimitTarget) {
      for (const continuer of continuers) {
        if (continuer.paneId(sessionId)) {
          void continuer.continue(sessionId, target);
          return true;
        }
      }
      return false;
    },
    /** Starts to listen once. A bad payload is ignored. */
    ensureStarted(
      listen: (handler: (payload: unknown) => void) => Promise<() => void>,
    ) {
      if (stopListening) return;
      stopListening = () => undefined;
      void listen((payload) => {
        const limit = parseTerminalUsageLimit(payload);
        if (limit) store.note(limit);
      })
        .then((stop) => {
          stopListening = stop;
        })
        .catch(() => {
          stopListening = null;
        });
    },
  };
  return store;
}

export type TerminalLimitStore = ReturnType<typeof createTerminalLimitStore>;

export const terminalLimitLedger = createTerminalLimitLedger(() => window.localStorage);
export const terminalLimitStore = createTerminalLimitStore(
  (paneId, limit) => terminalLimitLedger.status(paneId, limit).hidden,
);
