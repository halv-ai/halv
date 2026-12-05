// Claude terminal continuations resume the same CLI session in the same pane.
// A Codex pane at its usage limit only shows a notice (Labs flag
// codexTerminalLimit): Halv never stops, resumes, or types in it.
import { stoppedAccountEmail, SYSTEM_ACCOUNT_ID, type TurnStop, type UsageLimitWindow } from "./agentHandoff.ts";
import { usageLimitMemory, type AutoContinuePrefs, type UsageLimitMemory } from "./agentAutoContinue.ts";
import { walletStore, type WalletRestartCheck, type WalletState } from "./accountWallet.ts";
import type { AgentStatusEntry } from "./agentPaneStatus.ts";
import type { AgentSession } from "./agentSessions.ts";

export const LIMIT_PARTIAL_OUTPUT = "Claude produced a partial answer before reaching this limit.";

export const TERMINAL_USAGE_LIMIT_EVENT = "terminal-usage-limit";

/** The CLI of a pane at its usage limit. */
export type TerminalLimitAgent = "claude" | "codex";

/** The payload of `terminal-usage-limit`. */
export type TerminalUsageLimit = {
  agentKind: TerminalLimitAgent;
  sessionId: string;
  cliSessionId: string;
  // The wallet account of the pane launch. Null is System default.
  accountId: string | null;
  window: UsageLimitWindow;
  // Unix milliseconds. Null when the CLI did not report a reset (Codex
  // only): the card says "not reported", and Halv does not guess it.
  resetsAt: number | null;
  // Unix milliseconds of the refusal record, when it had a timestamp.
  refusedAt: number | null;
  // The chain of records reaches the user prompt of the refused turn.
  promptKnown: boolean;
  // A tool call or a tool result is between that prompt and the refusal.
  toolActivity: boolean;
  // Null when the CLI did not write the field.
  failedResponseHadNoToolCall: boolean | null;
  // Claude: the refusal record. Codex: the refused turn id.
  refusalUuid: string;
  // The refused turn has assistant output. Absent in older Claude events.
  partialOutput?: boolean;
  // Codex only: the pane status turn of the refusal. A later turn answers it.
  turnSeq?: number;
  // Codex only: order of proof changes in the native pane.
  proofRevision?: number;
  proofLost?: true;
  restartAttempted?: boolean;
  manualResumeAvailable?: true;
};

const WINDOWS: readonly UsageLimitWindow[] = ["weekly", "session", "unknown"];

/** True when the reset time is known and has passed. */
export function limitExpired(limit: Pick<TerminalUsageLimit, "resetsAt">, now: number) {
  return limit.resetsAt !== null && now >= limit.resetsAt;
}

/** Reads the event payload. A malformed value gives null. */
export function parseTerminalUsageLimit(value: unknown): TerminalUsageLimit | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const text = (key: string) =>
    typeof record[key] === "string" && record[key] !== "" ? (record[key] as string) : null;
  const sessionId = text("sessionId");
  const cliSessionId = text("cliSessionId");
  const refusalUuid = text("refusalUuid");
  // A payload of #152 has no agentKind: it was always a Claude pane.
  const agentKind = record.agentKind === undefined ? "claude" : record.agentKind;
  const resetsAt = record.resetsAt;
  const resetKnown = typeof resetsAt === "number" && Number.isFinite(resetsAt) &&
    (agentKind !== "codex" || (Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt <= 8.64e15));
  const refusedAt = typeof record.refusedAt === "number" && Number.isFinite(record.refusedAt)
    ? record.refusedAt : null;
  if (
    !sessionId ||
    !cliSessionId ||
    !refusalUuid ||
    (agentKind !== "claude" && agentKind !== "codex") ||
    // A Claude refusal always has its reset. Only Codex may omit it.
    !(resetKnown || (agentKind === "codex" && resetsAt === null)) ||
    (agentKind === "codex" && (refusedAt === null || typeof record.partialOutput !== "boolean")) ||
    typeof record.promptKnown !== "boolean" ||
    typeof record.toolActivity !== "boolean"
  ) {
    return null;
  }
  const accountId = text("accountId");
  const { turnSeq, proofRevision } = record;
  return {
    agentKind,
    sessionId,
    cliSessionId,
    accountId: accountId === SYSTEM_ACCOUNT_ID ? null : accountId,
    window: WINDOWS.includes(record.window as UsageLimitWindow)
      ? (record.window as UsageLimitWindow)
      : "unknown",
    resetsAt: resetKnown ? (resetsAt as number) : null,
    refusedAt,
    promptKnown: record.promptKnown,
    toolActivity: record.toolActivity,
    failedResponseHadNoToolCall:
      typeof record.failedResponseHadNoToolCall === "boolean"
        ? record.failedResponseHadNoToolCall
        : null,
    refusalUuid,
    ...(typeof record.partialOutput === "boolean"
      ? { partialOutput: record.partialOutput }
      : {}),
    ...(agentKind === "codex" && typeof turnSeq === "number" && Number.isSafeInteger(turnSeq) && turnSeq >= 0
      ? { turnSeq }
      : {}),
    ...(agentKind === "codex" && typeof proofRevision === "number" && Number.isSafeInteger(proofRevision) && proofRevision > 0
      ? { proofRevision }
      : {}),
    ...(agentKind === "codex" && record.proofLost === true ? { proofLost: true as const } : {}),
    ...(typeof record.restartAttempted === "boolean" ? { restartAttempted: record.restartAttempted } : {}),
    ...(agentKind === "claude" && record.restartAttempted === true && record.partialOutput === true &&
      record.manualResumeAvailable === true ? { manualResumeAvailable: true as const } : {}),
  };
}

/** The limit as a typed stop, so the handoff helpers of #144 apply. */
export function terminalLimitStop(
  limit: TerminalUsageLimit,
  progress: TurnStop["progress"] = limit.toolActivity ? "toolActivity" : limit.partialOutput ? "partialText" : "none",
): TurnStop & { agentKind: TerminalLimitAgent } {
  return {
    reason: "usageLimit",
    window: limit.window,
    ...(limit.resetsAt === null ? {} : { resetsAt: limit.resetsAt }),
    progress,
    agentKind: limit.agentKind,
    laneKind: limit.agentKind === "codex" ? "codexChatGpt" : "claudeSubscription",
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
  // A Codex pane has no destination in this slice.
  if (!wallet || limit.agentKind !== "claude" || limit.resetsAt === null || now >= limit.resetsAt) return [];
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
 * refused prompt, and the turn ran no tool or produced partial output.
 */
export function recordAllowsAutomatic(limit: TerminalUsageLimit) {
  return (
    // Never a Codex pane: its continuation is manual only, and the Claude
    // setting does not apply to it.
    limit.agentKind === "claude" &&
    limit.resetsAt !== null &&
    limit.promptKnown &&
    !limit.toolActivity &&
    !limit.partialOutput &&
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
  automaticAllowed: boolean;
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
  manualResumeClaimed?: boolean;
  hidden: boolean;
};

type LedgerStorage = Pick<Storage, "getItem" | "setItem">;
const LEDGER_KEY = "halv.terminal-limit.v1";
// How long the ledger keeps a refusal with an unknown reset, such as a
// dismissed Codex notice.
export const UNKNOWN_RESET_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const refusalKey = (paneId: string, limit: TerminalUsageLimit) =>
  JSON.stringify(limit.agentKind === "claude"
    ? [paneId, limit.cliSessionId, limit.refusalUuid]
    : [paneId, limit.agentKind, limit.cliSessionId, limit.refusalUuid]);

/** Persist only refusal and account IDs. Claim the destination before the stop. */
export function createTerminalLimitLedger(storage: () => LedgerStorage, now = Date.now) {
  function read(): Map<string, LedgerRow> {
    const raw = storage().getItem(LEDGER_KEY);
    return new Map((raw ? JSON.parse(raw) as [string, LedgerRow][] : [])
      .filter(([, row]) => row.resetsAt > now()));
  }
  function update(paneId: string, limit: TerminalUsageLimit, change: (row: LedgerRow) => boolean) {
    try {
      if (limit.resetsAt !== null && limit.resetsAt <= now()) return false;
      const rows = read();
      const key = refusalKey(paneId, limit);
      const resetsAt = limit.resetsAt ?? now() + UNKNOWN_RESET_KEEP_MS;
      const row = rows.get(key) ?? { paneId, sessionId: limit.sessionId, resetsAt, attempted: [], hidden: false };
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
        return { hidden: row?.hidden === true, attempted: new Set(row?.attempted), available: true, manualResumeClaimed: row?.manualResumeClaimed === true };
      } catch {
        return { hidden: false, attempted: new Set<string>(), available: false, manualResumeClaimed: false };
      }
    },
    claim(paneId: string, limit: TerminalUsageLimit, accountId: string, automatic = false) {
      // Only a Claude refusal can claim a destination.
      if (limit.agentKind !== "claude") return false;
      return update(paneId, limit, (row) => {
        if (row.hidden || row.manualResumeClaimed ||
            (automatic && (limit.restartAttempted === true || row.attempted.length > 0))) return false;
        if (limit.manualResumeAvailable) row.manualResumeClaimed = true;
        else if (limit.restartAttempted || row.attempted.includes(accountId)) return false;
        row.sessionId = limit.sessionId;
        if (!row.attempted.includes(accountId)) row.attempted.push(accountId);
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

type TerminalLimitSession = Pick<AgentSession,
  "id" | "agentKind" | "mode" | "laneKind" | "status" | "cliSessionId" | "terminalLimitRefusal">;

export function createTerminalLimitStore({
  isHidden,
  recordQuota,
  isTargetLimited,
  now = Date.now,
}: {
  isHidden?: (paneId: string, limit: TerminalUsageLimit) => boolean;
  recordQuota?: (limit: TerminalUsageLimit) => void;
  isTargetLimited?: (target: TerminalLimitTarget) => boolean;
  now?: () => number;
} = {}) {
  let snapshot: TerminalLimitSnapshot = { entries: {} };
  const listeners = new Set<() => void>();
  const seen = new Set<string>();
  // Keep the latest Codex refusal even when its notice is hidden.
  // Only loss of proof permits recovery of a refusal that the store has seen.
  const codexRefusals = new Map<string, { limit: TerminalUsageLimit; awaitingProof: boolean }>();
  const liveRevisions = new Map<string, number>();
  const turnSequences = new Map<string, number>();
  const newerTurnAt = new Map<string, number>();
  const endedSessions = new Set<string>();
  let revision = 0;
  let lastList = 0;
  const notes = new Map<string, string>();
  const continuers = new Set<TerminalLimitContinuer>();
  let listening: Promise<void> | undefined;

  const commit = (entries: Record<string, TerminalLimitEntry>) => {
    snapshot = { entries };
    for (const listener of listeners) listener();
  };

  const withoutLimitedTargets = (targets: readonly TerminalLimitTarget[]) =>
    targets.filter((target) => !isTargetLimited?.(target));
  const recordQuotas = (limits: readonly TerminalUsageLimit[]) => {
    if (!recordQuota) return;
    let recorded = false;
    for (const limit of limits) {
      // A Codex notice does not affect quota or handoff eligibility. Halv does not infer
      // the quota of an account from it.
      if (limit.agentKind === "claude" && limit.resetsAt !== null && limit.resetsAt > now()) {
        recordQuota(limit);
        recorded = true;
      }
    }
    if (!recorded) return;
    let next: Record<string, TerminalLimitEntry> | undefined;
    for (const [id, entry] of Object.entries(snapshot.entries)) {
      const targets = withoutLimitedTargets(entry.targets);
      if (targets.length !== entry.targets.length) {
        (next ??= { ...snapshot.entries })[id] = { ...entry, targets };
      }
    }
    if (next) commit(next);
  };

  const keyFor = (limit: TerminalUsageLimit) => JSON.stringify([limit.agentKind, limit.sessionId, limit.cliSessionId, limit.refusalUuid]);
  const removeEntry = (limit: TerminalUsageLimit) => {
    if (snapshot.entries[limit.sessionId]?.limit !== limit) return;
    const next = { ...snapshot.entries };
    delete next[limit.sessionId];
    commit(next);
  };
  const sameCodexBinding = (a: TerminalUsageLimit, b: TerminalUsageLimit) =>
    a.agentKind === b.agentKind && a.sessionId === b.sessionId &&
    a.cliSessionId === b.cliSessionId && a.accountId === b.accountId;
  const sameCodexRefusal = (a: TerminalUsageLimit, b: TerminalUsageLimit) =>
    sameCodexBinding(a, b) && a.refusalUuid === b.refusalUuid && a.refusedAt === b.refusedAt && a.turnSeq === b.turnSeq;
  const isOlderRefusal = (limit: TerminalUsageLimit, previous: TerminalUsageLimit) =>
    (previous.refusedAt != null && limit.refusedAt != null && previous.refusedAt > limit.refusedAt) ||
    (previous.turnSeq !== undefined && limit.turnSeq !== undefined && previous.turnSeq > limit.turnSeq);
  const applyCodexProof = (limit: TerminalUsageLimit) => {
    const { sessionId, proofRevision, turnSeq } = limit;
    if (proofRevision === undefined || endedSessions.has(sessionId)) return false;
    const latest = codexRefusals.get(sessionId);
    if (latest && (!sameCodexBinding(latest.limit, limit) || isOlderRefusal(limit, latest.limit) ||
        proofRevision <= (latest.limit.proofRevision ?? 0))) return false;
    const current = snapshot.entries[sessionId];
    if (current && !sameCodexBinding(current.limit, limit)) return false;
    const mounted = current && sameCodexRefusal(current.limit, limit);
    const superseded = turnSeq !== undefined && (turnSequences.get(sessionId) ?? turnSeq) > turnSeq;
    // A later status turn blocks old proof, not withdrawal of the same mounted notice.
    if (superseded && !(limit.proofLost && mounted)) return false;

    const same = latest && sameCodexRefusal(latest.limit, limit);
    const key = keyFor(limit);
    const canShow = !superseded && (!seen.has(key) || !!mounted || !!(same && latest.awaitingProof));
    // Fence unversioned absence from lists already in flight. The ticket
    // never orders explicit proof updates, even if they arrive from a list.
    liveRevisions.set(sessionId, ++revision);
    seen.add(key);
    codexRefusals.set(sessionId, { limit, awaitingProof: !!limit.proofLost && canShow });
    const hidden = !canShow || limit.proofLost || limitExpired(limit, now()) || [...continuers].some((continuer) => {
      const paneId = continuer.paneId(sessionId);
      return paneId && isHidden?.(paneId, limit);
    });
    if (hidden) {
      if (current) removeEntry(current.limit);
      return false;
    }
    commit({ ...snapshot.entries, [sessionId]: mounted ? { ...current, limit } : {
      limit, automaticAllowed: false, paneId: null, targets: [], phase: "checking", error: null,
    } });
    return true;
  };
  const suppressAutomatic = (limit: TerminalUsageLimit) => {
    const current = snapshot.entries[limit.sessionId];
    if (limit.agentKind === "claude" && limit.restartAttempted === true && current &&
        keyFor(current.limit) === keyFor(limit) &&
        (current.limit.restartAttempted !== true ||
          (!current.limit.manualResumeAvailable && limit.manualResumeAvailable))) {
      commit({ ...snapshot.entries, [limit.sessionId]: {
        ...current, limit, automaticAllowed: false, targets: [],
        phase: limit.manualResumeAvailable ? "checking" : "card", error: null,
      } });
    }
  };

  const store = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    /** Adds a new limit or restores a Codex notice when its proof returns. */
    note(limit: TerminalUsageLimit, recovered = false) {
      const { sessionId, agentKind } = limit;
      if (agentKind === "codex" && (limit.proofRevision !== undefined || limit.proofLost)) return applyCodexProof(limit);
      const key = keyFor(limit);
      const latest = agentKind === "codex" ? codexRefusals.get(sessionId) : undefined;
      // An unversioned row cannot override native proof.
      if (latest && (latest.limit.proofRevision !== undefined || !sameCodexBinding(latest.limit, limit))) return false;
      const proofReturned = recovered && latest?.awaitingProof && sameCodexRefusal(latest.limit, limit);
      if (!recovered && !seen.has(key)) recordQuotas([limit]);
      if (seen.has(key) && !proofReturned) {
        suppressAutomatic(limit);
        return false;
      }
      const current = snapshot.entries[sessionId];
      if (!recovered && agentKind === "claude") liveRevisions.set(sessionId, ++revision);
      seen.add(key);
      const turnAt = newerTurnAt.get(sessionId);
      const knownTurn = turnSequences.get(sessionId);
      // Claude compares the refusal time with the start of a newer turn.
      // Codex reads the turn start and the refusal from the same rollout,
      // often in one poll, so it compares the status turn numbers.
      const answered = agentKind === "codex"
        ? limit.turnSeq !== undefined && knownTurn !== undefined && knownTurn > limit.turnSeq
        : turnAt !== undefined && (limit.refusedAt === null || limit.refusedAt < turnAt);
      const previous = latest?.limit ?? current?.limit;
      if (endedSessions.has(sessionId) || limitExpired(limit, now()) || answered ||
          (previous?.refusedAt != null && limit.refusedAt != null && previous.refusedAt > limit.refusedAt) ||
          (latest?.limit.turnSeq !== undefined && limit.turnSeq !== undefined && latest.limit.turnSeq > limit.turnSeq)) {
        return false;
      }
      if (agentKind === "codex") {
        // A rejected stale event must not outrank a list in flight.
        if (!recovered) liveRevisions.set(sessionId, ++revision);
        codexRefusals.set(sessionId, { limit, awaitingProof: false });
      }
      for (const continuer of continuers) {
        const paneId = continuer.paneId(sessionId);
        if (paneId && isHidden?.(paneId, limit)) {
          if (agentKind === "codex" && current) removeEntry(current.limit);
          return false;
        }
      }
      commit({ ...snapshot.entries, [sessionId]: {
        limit, automaticAllowed: agentKind === "claude" && !recovered && limit.restartAttempted !== true,
        paneId: null, targets: [], phase: "checking", error: null,
      } });
      return true;
    },
    beginSessionList() {
      const ticket = ++revision;
      return (rows: readonly TerminalLimitSession[]) => {
        const limits = new Map<string, TerminalUsageLimit>();
        const codexProofs = new Map<string, TerminalUsageLimit>();
        for (const row of rows) {
          const lane = row.agentKind === "claude" ? "claudeSubscription" : row.agentKind === "codex" ? "codexChatGpt" : null;
          if (!lane || row.mode !== "terminal_embedded" || row.laneKind !== lane ||
              row.status !== "running") continue;
          const limit = parseTerminalUsageLimit(row.terminalLimitRefusal);
          if (limit?.agentKind === row.agentKind && limit.sessionId === row.id &&
              limit.cliSessionId === row.cliSessionId) {
            if (limit.agentKind === "codex" && limit.proofRevision !== undefined) codexProofs.set(row.id, limit);
            else if (!limit.proofLost && !limitExpired(limit, now())) limits.set(row.id, limit);
          }
        }
        // Record all quotas before any pane can evaluate the recovered cards.
        recordQuotas([...limits.values()].filter((limit) => !seen.has(keyFor(limit))));
        for (const proof of codexProofs.values()) store.note(proof, true);
        if (ticket <= lastList) return;
        lastList = ticket;
        for (const [id, entry] of Object.entries(snapshot.entries)) {
          if (!limits.has(id) && !codexProofs.has(id) && (liveRevisions.get(id) ?? 0) < ticket) {
            if (entry.limit.agentKind === "codex") {
              const latest = codexRefusals.get(id);
              if (latest && sameCodexRefusal(latest.limit, entry.limit)) latest.awaitingProof = true;
            }
            removeEntry(entry.limit);
          }
        }
        for (const [id, limit] of limits) {
          if ((liveRevisions.get(id) ?? 0) < ticket) {
            store.note(limit, true);
          } else {
            suppressAutomatic(limit);
            const current = snapshot.entries[id]?.limit;
            // A later copy of a superseded snapshot row must not revive it.
            if (current && keyFor(current) !== keyFor(limit) &&
                (limit.refusedAt === null || current.refusedAt === null || limit.refusedAt <= current.refusedAt)) {
              seen.add(keyFor(limit));
            }
          }
        }
      };
    },
    invalidate(sessionId: string) {
      liveRevisions.set(sessionId, ++revision);
      const codex = codexRefusals.get(sessionId);
      if (codex) codex.awaitingProof = false;
      const entry = snapshot.entries[sessionId];
      if (entry) store.dismiss(entry.limit);
    },
    endSession(sessionId: string) {
      endedSessions.add(sessionId);
      turnSequences.delete(sessionId);
      newerTurnAt.delete(sessionId);
      store.invalidate(sessionId);
      codexRefusals.delete(sessionId);
    },
    noteAgentStatus({ sessionId, status, turnSeq, updatedAt }: Pick<AgentStatusEntry, "sessionId" | "status" | "turnSeq" | "updatedAt">) {
      if (status === "exited") return store.endSession(sessionId);
      if (endedSessions.has(sessionId)) return;
      const previous = turnSequences.get(sessionId);
      if (previous !== undefined && turnSeq <= previous) return;
      turnSequences.set(sessionId, turnSeq);
      const latest = codexRefusals.get(sessionId);
      const codex = snapshot.entries[sessionId]?.limit ?? (latest?.awaitingProof ? latest.limit : undefined);
      if (codex?.agentKind === "codex") {
        // A turn after the refused one answers the notice.
        if (status === "working" && (codex.turnSeq === undefined || turnSeq > codex.turnSeq)) {
          store.invalidate(sessionId);
        }
        if (previous !== undefined && status === "working") newerTurnAt.set(sessionId, updatedAt);
        return;
      }
      if (previous === undefined || status !== "working") return;
      newerTurnAt.set(sessionId, updatedAt);
      const limit = snapshot.entries[sessionId]?.limit;
      if (!limit || limit.refusedAt === null || limit.refusedAt < updatedAt) store.invalidate(sessionId);
    },
    update(limit: TerminalUsageLimit, patch: Partial<Omit<TerminalLimitEntry, "limit">>) {
      const entry = snapshot.entries[limit.sessionId];
      if (entry?.limit !== limit) return;
      commit({ ...snapshot.entries, [limit.sessionId]: {
        ...entry, ...patch, ...(patch.targets ? { targets: withoutLimitedTargets(patch.targets) } : {}),
      } });
    },
    dismiss(limit: TerminalUsageLimit) {
      if (limit.agentKind === "codex") {
        const latest = codexRefusals.get(limit.sessionId);
        if (latest && sameCodexRefusal(latest.limit, limit)) latest.awaitingProof = false;
        const current = snapshot.entries[limit.sessionId]?.limit;
        if (current && sameCodexRefusal(current, limit)) removeEntry(current);
        return;
      }
      removeEntry(limit);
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
      if (snapshot.entries[sessionId]?.limit.agentKind !== "claude") return false;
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
      listening ??= listen((payload) => {
        const limit = parseTerminalUsageLimit(payload);
        if (limit) store.note(limit);
      }).then(() => undefined, () => { listening = undefined; });
      return listening;
    },
  };
  return store;
}

export type TerminalLimitStore = ReturnType<typeof createTerminalLimitStore>;

export const terminalLimitLedger = createTerminalLimitLedger(() => window.localStorage);
export const terminalLimitStore = createTerminalLimitStore({
  isHidden: (paneId, limit) => terminalLimitLedger.status(paneId, limit).hidden,
  recordQuota: (limit) => {
    if (limit.agentKind !== "claude" || limit.resetsAt === null) return;
    const existing = usageLimitMemory.active().find((entry) => entry.agent === "claude" && entry.id === limit.accountId);
    const stop = terminalLimitStop(limit);
    usageLimitMemory.record({ ...stop, resetsAt: Math.max(limit.resetsAt, existing?.resetsAt ?? 0) }, walletStore.getSnapshot().state);
  },
  isTargetLimited: (target) => usageLimitMemory.isLimited("claude", target.accountId, target.email),
});
