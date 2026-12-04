// The continuation of a terminal pane after a subscription usage limit
// (#126). Rust reads the refusal record of Claude Code in the transcript of
// the pane and sends `terminal-usage-limit`. This module decides which
// targets the pane offers, whether Halv may continue by itself, and builds
// the context for a new agent. It has no React and no IPC, except the store
// that listens to the event.
//
// The order of the targets: first another Claude account of the wallet
// (the same session resumes in the same pane), then another agent with a
// subscription login (Codex) in the same pane, with the context as its
// first prompt. Halv never uses a paid API, extra credits or Halv Cloud.
import {
  buildHandoffMessage,
  handoffTargets,
  stoppedAccountEmail,
  SYSTEM_ACCOUNT_ID,
  type TurnStop,
  type UsageLimitWindow,
} from "./agentHandoff.ts";
import { routeKey, type AutoContinuePrefs, type UsageLimitMemory } from "./agentAutoContinue.ts";
import type { WalletState } from "./accountWallet.ts";
import type { AgentKind } from "./agentSessions.ts";
import type { AgentStatusEntry } from "./agentPaneStatus.ts";
import type { StoredMessage } from "./types.ts";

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

/** The reply of `agent_terminal_limit_context`. */
export type TerminalLimitContext = {
  messages: { role: "user" | "assistant"; content: string }[];
  // The agent used a tool after the last user prompt.
  toolActivity: boolean;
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

/**
 * What one CLI adapter can do in a continuation. The next CLIs register an
 * entry here; the target and restart logic stays the same.
 */
export type TerminalLimitAdapter = {
  agentKind: AgentKind;
  // Halv reads a usage limit refusal of this CLI (the pane is a source).
  detectsLimit: boolean;
  // The CLI takes a first prompt as a launch argument (the pane is a target).
  acceptsInitialPrompt: boolean;
  // The wallet can tell that the login of this CLI is a subscription.
  subscriptionLogin: boolean;
  // The same session can resume on another wallet account of this CLI.
  resumesOnOtherAccount: boolean;
};

export const TERMINAL_LIMIT_ADAPTERS: readonly TerminalLimitAdapter[] = Object.freeze([
  {
    agentKind: "claude",
    detectsLimit: true,
    acceptsInitialPrompt: true,
    subscriptionLogin: true,
    resumesOnOtherAccount: true,
  },
  {
    agentKind: "codex",
    detectsLimit: false,
    acceptsInitialPrompt: true,
    subscriptionLogin: true,
    resumesOnOtherAccount: false,
  },
]);

export function terminalLimitAdapter(
  agentKind: AgentKind | null | undefined,
  adapters: readonly TerminalLimitAdapter[] = TERMINAL_LIMIT_ADAPTERS,
) {
  return adapters.find((adapter) => adapter.agentKind === agentKind) ?? null;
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

export type TerminalLimitTarget =
  | {
      kind: "claudeAccount";
      accountId: string;
      email: string;
      plan: string | null;
    }
  | {
      kind: "agent";
      agentKind: AgentKind;
      // The wallet account of the launch: "system" is System default.
      accountId: string;
      email: string | null;
      plan: string | null;
    };

export function terminalTargetRoute(target: TerminalLimitTarget) {
  return target.kind === "claudeAccount"
    ? routeKey("claude", target.accountId)
    : routeKey(target.agentKind === "codex" ? "codex" : "claude", target.accountId);
}

/**
 * The targets of a limit, in order: the other Claude accounts, then Codex.
 * A target that is at its own limit (`memory`), that this pane chain
 * already tried (`attempted`), or that is the source route is left out.
 */
export function terminalLimitTargets({
  limit,
  wallet,
  memory,
  attempted = new Set(),
  codexInstalled,
  adapters = TERMINAL_LIMIT_ADAPTERS,
  now = Date.now(),
}: {
  limit: TerminalUsageLimit;
  wallet: WalletState | null;
  memory: UsageLimitMemory;
  attempted?: ReadonlySet<string>;
  // Undefined when the CLI probe has no result for Codex.
  codexInstalled?: boolean;
  adapters?: readonly TerminalLimitAdapter[];
  now?: number;
}): TerminalLimitTarget[] {
  const source = terminalLimitAdapter("claude", adapters);
  if (!wallet || !source?.detectsLimit) return [];
  const stop = terminalLimitStop(limit);
  const candidates = handoffTargets({
    stop,
    wallet,
    models: [],
    codexInstalled,
    allClaudeAccounts: true,
  });
  if (!candidates) return [];
  const sourceRoute = routeKey("claude", limit.accountId);
  const targets: TerminalLimitTarget[] = [];
  if (source.resumesOnOtherAccount) {
    for (const account of candidates.claudeAccounts) {
      if (memory.isLimited("claude", account.accountId, account.email, now)) continue;
      targets.push({ ...account });
    }
  }
  const codex = terminalLimitAdapter("codex", adapters);
  // The terminal CLI picks its own model, so a missing chat model does not
  // block it. A missing CLI, a missing subscription, or a limit does.
  if (
    codex?.acceptsInitialPrompt &&
    codex.subscriptionLogin &&
    (candidates.codex.blocker === null || candidates.codex.blocker === "codexModelUnavailable") &&
    !memory.isLimited("codex", candidates.codex.accountId, candidates.codex.email, now)
  ) {
    targets.push({
      kind: "agent",
      agentKind: "codex",
      accountId: candidates.codex.accountId,
      email: candidates.codex.email,
      plan: candidates.codex.plan,
    });
  }
  return targets.filter((target) => {
    const route = terminalTargetRoute(target);
    return route !== sourceRoute && !attempted.has(route);
  });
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

// The limit text of Claude Code 2.1.316 to 2.1.336, in the rendered screen.
// The CLI writes it only in English.
const SCREEN_LIMIT_PATTERNS: readonly RegExp[] = [
  /You[’']ve (?:hit|reached) your\b.{0,60}\blimit\b/i,
  /\bout of (?:extra )?usage(?: credits)?\b/i,
];

/** True when the last lines of the pane screen show a usage limit. */
export function screenShowsLimit(lines: readonly string[]) {
  return lines.some((line) => SCREEN_LIMIT_PATTERNS.some((pattern) => pattern.test(line)));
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

/** The first prompt of a new agent: the handoff text of #144. */
export function terminalHandoffMessage(
  context: TerminalLimitContext,
  limit: TerminalUsageLimit,
): string | null {
  const messages = context.messages.map(
    (message, index): StoredMessage => ({
      id: `terminal-${index}`,
      conversationId: "",
      role: message.role,
      content: message.content,
      createdAt: "",
      error: false,
    }),
  );
  let lastUser = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === "user") {
      lastUser = index;
      break;
    }
  }
  const partial = lastUser >= 0 && messages.slice(lastUser + 1).some((message) => message.role === "assistant");
  const progress: TurnStop["progress"] =
    context.toolActivity || limit.toolActivity ? "toolActivity" : partial ? "partialText" : "none";
  return buildHandoffMessage(messages, terminalLimitStop(limit, progress));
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
  phase: TerminalLimitPhase;
  error: string | null;
};

export type TerminalLimitContinuer = {
  owns: (sessionId: string) => boolean;
  continue: (sessionId: string, target: TerminalLimitTarget) => Promise<void>;
};

export type TerminalLimitSnapshot = {
  entries: Readonly<Record<string, TerminalLimitEntry>>;
};

/**
 * The limits of the live panes, by agent session id. A refusal goes in once
 * (`paneKey` + refusal uuid). The store also keeps, for each new session of
 * a continuation, the routes that the pane chain tried, and the dim line
 * that its scrollback starts with.
 */
export function createTerminalLimitStore() {
  let snapshot: TerminalLimitSnapshot = { entries: {} };
  const listeners = new Set<() => void>();
  const seen = new Set<string>();
  const attempted = new Map<string, Set<string>>();
  const notes = new Map<string, string>();
  const screens = new Map<string, () => string[]>();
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
      seen.add(key);
      commit({ ...snapshot.entries, [limit.sessionId]: { limit, phase: "checking", error: null } });
      return true;
    },
    setPhase(sessionId: string, phase: TerminalLimitPhase, error: string | null = null) {
      const entry = snapshot.entries[sessionId];
      if (!entry || (entry.phase === phase && entry.error === error)) return;
      commit({ ...snapshot.entries, [sessionId]: { ...entry, phase, error } });
    },
    dismiss(sessionId: string) {
      if (!(sessionId in snapshot.entries)) return;
      const next = { ...snapshot.entries };
      delete next[sessionId];
      commit(next);
    },
    /** The routes that the pane chain of this session tried. */
    attempted(sessionId: string): ReadonlySet<string> {
      return attempted.get(sessionId) ?? new Set();
    },
    /** Gives the routes of a pane chain to the session that replaces it. */
    carryAttempts(fromSessionId: string, toSessionId: string, routes: readonly string[]) {
      const next = new Set([...(attempted.get(fromSessionId) ?? []), ...routes]);
      attempted.set(toSessionId, next);
    },
    setNote(sessionId: string, text: string) {
      notes.set(sessionId, text);
    },
    noteFor(sessionId: string) {
      return notes.get(sessionId) ?? null;
    },
    /** A pane gives the last lines of its rendered screen. */
    registerScreen(sessionId: string, read: () => string[]) {
      screens.set(sessionId, read);
      return () => {
        if (screens.get(sessionId) === read) screens.delete(sessionId);
      };
    },
    screenLines(sessionId: string): string[] {
      try {
        return screens.get(sessionId)?.() ?? [];
      } catch {
        return [];
      }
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
        if (continuer.owns(sessionId)) {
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

export const terminalLimitStore = createTerminalLimitStore();
