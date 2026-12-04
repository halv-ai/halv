// The manual continue of a stopped agent turn (#126). Rust sends a typed
// stop with the `error` chat delta. This module decides which targets the
// stop card offers and builds the short context that the new session gets.
// Nothing here sends a message: the user clicks one action, and the app
// sends one new message in the same Halv conversation.
import type { AgentKind } from "./agentSessions.ts";
import type { WalletAccount, WalletState } from "./accountWallet.ts";
import type { AgentBackend, ChatModel, StoredMessage } from "./types.ts";

export type TurnStopReason = "usageLimit" | "error" | "unavailable";
export type UsageLimitWindow = "weekly" | "session" | "unknown";
export type TurnProgress = "none" | "partialText" | "toolActivity";

/** The typed stop of one GUI agent turn, from the `error` chat delta. */
export type TurnStop = {
  reason: TurnStopReason;
  window?: UsageLimitWindow;
  // Unix milliseconds. Rust sends it only when the provider gave it.
  resetsAt?: number;
  progress: TurnProgress;
  agentKind: AgentKind;
  laneKind: string;
  // The wallet account of the launch. Null is System default. Rust sends
  // null for it; parseTurnStop also maps the wallet id "system" to null.
  accountId: string | null;
  agentSessionId: string;
  turnId?: string;
};

// The wallet id of System default (`wallet::SYSTEM_ACCOUNT_ID` in Rust).
export const SYSTEM_ACCOUNT_ID = "system";

const STOP_REASONS: readonly TurnStopReason[] = ["usageLimit", "error", "unavailable"];
const WINDOWS: readonly UsageLimitWindow[] = ["weekly", "session", "unknown"];
const PROGRESS: readonly TurnProgress[] = ["none", "partialText", "toolActivity"];

/** Reads a stop from an event payload. A malformed value gives null. */
export function parseTurnStop(value: unknown): TurnStop | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const reason = record.reason;
  const progress = record.progress;
  if (
    typeof reason !== "string" ||
    !STOP_REASONS.includes(reason as TurnStopReason) ||
    typeof progress !== "string" ||
    !PROGRESS.includes(progress as TurnProgress) ||
    typeof record.agentKind !== "string" ||
    typeof record.agentSessionId !== "string"
  ) {
    return null;
  }
  const window =
    typeof record.window === "string" && WINDOWS.includes(record.window as UsageLimitWindow)
      ? (record.window as UsageLimitWindow)
      : undefined;
  return {
    reason: reason as TurnStopReason,
    window: reason === "usageLimit" ? (window ?? "unknown") : undefined,
    resetsAt:
      reason === "usageLimit" &&
      typeof record.resetsAt === "number" &&
      Number.isFinite(record.resetsAt)
        ? record.resetsAt
        : undefined,
    progress: progress as TurnProgress,
    agentKind: record.agentKind as AgentKind,
    laneKind: typeof record.laneKind === "string" ? record.laneKind : "",
    accountId:
      typeof record.accountId === "string" && record.accountId !== SYSTEM_ACCOUNT_ID
        ? record.accountId
        : null,
    agentSessionId: record.agentSessionId,
    turnId: typeof record.turnId === "string" ? record.turnId : undefined,
  };
}

export type ClaudeAccountTarget = {
  kind: "claudeAccount";
  accountId: string;
  email: string;
  plan: string | null;
};

/** Why no Claude account of the wallet can take over. */
export type ClaudeTargetsBlocker = "noOtherAccount" | "walletLoading";

export type CodexTarget = {
  kind: "codex";
  // The Codex model of the new session. Null when no Codex model exists.
  model: string | null;
  label: string | null;
  accountId: string;
  // The active Codex login of the wallet, for the card. Null is unknown.
  email: string | null;
  plan: string | null;
  blocker: "codexMissing" | "codexSubscriptionRequired" | "codexModelUnavailable" | "codexLimited" | null;
};

export type HandoffTargets = {
  // Empty when `claudeBlocker` is set.
  claudeAccounts: ClaudeAccountTarget[];
  claudeBlocker: ClaudeTargetsBlocker | null;
  codex: CodexTarget;
};

const MAX_CLAUDE_TARGETS = 3;

function sameEmail(left: string | null | undefined, right: string | null | undefined) {
  return Boolean(left && right && left.trim().toLowerCase() === right.trim().toLowerCase());
}

/** The email of the account that ran the stopped turn, if Halv knows it. */
export function stoppedAccountEmail(stop: TurnStop, wallet: WalletState | null) {
  if (!wallet) return null;
  const provider = stop.agentKind === "codex" ? wallet.codex : wallet.claude;
  if (stop.accountId === null || stop.accountId === SYSTEM_ACCOUNT_ID) {
    return provider.systemDefault.email;
  }
  return provider.accounts.find((account) => account.id === stop.accountId)?.email ?? null;
}

/**
 * The targets of the stop card. Only a usage limit of Claude Code offers
 * targets in this slice. Another Claude account comes from Halv's own
 * wallet only; it never changes the active account. `earlierStops` are the
 * earlier usage limits of the same conversation in this app session: an
 * account that stopped there is not offered again.
 */
export function handoffTargets({
  stop,
  wallet,
  models,
  codexInstalled,
  earlierStops = [],
  includeCodexStops = false,
  allClaudeAccounts = false,
}: {
  stop: TurnStop;
  wallet: WalletState | null;
  models: readonly Pick<ChatModel, "id" | "label" | "agentBackend" | "agentSessionModel">[];
  // Undefined when the CLI probe has no result for Codex.
  codexInstalled?: boolean;
  earlierStops?: readonly TurnStop[];
  includeCodexStops?: boolean;
  allClaudeAccounts?: boolean;
}): HandoffTargets | null {
  if (stop.reason !== "usageLimit" || !(stop.agentKind === "claude" || (includeCodexStops && stop.agentKind === "codex"))) return null;
  const codexModel = models.find((model) => model.agentBackend === "codex_session") ?? null;
  const codexAccount = wallet?.codex.activeId
    ? wallet.codex.accounts.find((account) => account.id === wallet.codex.activeId)
    : null;
  const codexEligible = wallet?.codex.handoffEligible === true;
  // The catalog can omit Codex while signed out. Use the probe to explain
  // a blocked handoff without changing which targets are eligible.
  let codexBlocker: CodexTarget["blocker"] = null;
  if (!codexModel || !codexEligible) {
    if (codexInstalled === false) codexBlocker = "codexMissing";
    else if (!codexEligible) codexBlocker = "codexSubscriptionRequired";
    else codexBlocker = "codexModelUnavailable";
  }
  const codex: CodexTarget = {
    kind: "codex",
    model: codexModel ? (codexModel.agentSessionModel ?? codexModel.id) : null,
    label: codexModel?.label ?? null,
    accountId: wallet?.codex.activeId ?? SYSTEM_ACCOUNT_ID,
    email: wallet?.codex.activeId ? (codexAccount?.email ?? null) : (wallet?.codex.systemDefault.email ?? null),
    plan: wallet?.codex.activeId ? (codexAccount?.plan ?? null) : (wallet?.codex.systemDefault.plan ?? null),
    blocker: codexBlocker,
  };
  if (!wallet) {
    return { claudeAccounts: [], claudeBlocker: "walletLoading", codex };
  }
  const stops = [
    ...(stop.agentKind === "claude" ? [stop] : []),
    ...earlierStops.filter(
      (earlier) => earlier.reason === "usageLimit" && earlier.agentKind === "claude",
    ),
  ];
  const stoppedIds = new Set(stops.map((item) => item.accountId ?? SYSTEM_ACCOUNT_ID));
  const stoppedEmails = stops.map((item) => stoppedAccountEmail(item, wallet));
  // `needsSignIn` is also set for a legacy entry with a linked home: it
  // takes over only after the user signs in again through Halv.
  const eligible = wallet.claude.accounts.filter(
    (account: WalletAccount) =>
      !stoppedIds.has(account.id) &&
      !account.folderMissing &&
      account.needsSignIn !== true &&
      !stoppedEmails.some((email) => sameEmail(account.email, email)),
  );
  if (eligible.length === 0) {
    return { claudeAccounts: [], claudeBlocker: "noOtherAccount", codex };
  }
  const claudeAccounts = eligible
    .map<ClaudeAccountTarget>((account) => ({
      kind: "claudeAccount",
      accountId: account.id,
      email: account.email,
      plan: account.plan,
    }))
    .slice(0, allClaudeAccounts ? undefined : MAX_CLAUDE_TARGETS);
  return { claudeAccounts, claudeBlocker: null, codex };
}

/** The send of one manual continue. */
export type HandoffLaunch = {
  agentBackend: AgentBackend;
  model: string;
  // A wallet account for this conversation only.
  accountId?: string;
  // Always a new native session: Halv never reuses the id of the stopped one.
  freshSession: true;
};

export function handoffLaunch(
  target: ClaudeAccountTarget | CodexTarget,
  claudeModel: string,
): HandoffLaunch | null {
  if (target.kind === "claudeAccount") {
    return {
      agentBackend: "claude_session",
      model: claudeModel,
      accountId: target.accountId,
      freshSession: true,
    };
  }
  if (target.blocker !== null || !target.model) return null;
  return { agentBackend: "codex_session", model: target.model, accountId: target.accountId, freshSession: true };
}

/**
 * The wallet account that a continue chose for a conversation, kept per
 * agent session backend. A Claude launch reads only the Claude choice and a
 * Codex launch only the Codex choice, so the id of one provider never goes
 * to the other provider.
 */
export type ConversationAccountOverrides = Map<string, Map<AgentBackend, string>>;

export function conversationAccountOverride(
  overrides: ConversationAccountOverrides,
  conversationId: string | null | undefined,
  agentBackend: AgentBackend | null | undefined,
): string | undefined {
  if (!conversationId || !agentBackend) return undefined;
  return overrides.get(conversationId)?.get(agentBackend);
}

/** Sets the choice of one backend. Undefined removes it. */
export function setConversationAccountOverride(
  overrides: ConversationAccountOverrides,
  conversationId: string,
  agentBackend: AgentBackend,
  accountId: string | undefined,
) {
  const choices = overrides.get(conversationId) ?? new Map<AgentBackend, string>();
  if (accountId) {
    choices.set(agentBackend, accountId);
  } else {
    choices.delete(agentBackend);
  }
  if (choices.size > 0) {
    overrides.set(conversationId, choices);
  } else {
    overrides.delete(conversationId);
  }
}

export const HANDOFF_LIMITS = Object.freeze({
  earlierRequests: 3,
  earlierRequestChars: 400,
  partialChars: 1200,
  requestChars: 2000,
  totalChars: 4000,
});

function clip(text: string, max: number) {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

const HANDOFF_HEAD = "Halv continues this task in a new session.";
const HANDOFF_REQUEST = "\n\nContinue this request:\n";

// A request that was itself a continue message gives its own request back,
// so that chained continues do not nest the context.
function originalRequest(content: string) {
  if (!content.startsWith(HANDOFF_HEAD)) return content;
  const start = content.indexOf(HANDOFF_REQUEST);
  return start < 0 ? content : content.slice(start + HANDOFF_REQUEST.length);
}

/** An explicit return sends only recent, successful chat text after the handoff anchor. */
export function buildReturnMessage(messages: readonly StoredMessage[], anchor: string, from: "claude" | "codex") {
  const index = messages.findIndex((message) => message.id === anchor);
  if (index < 0) return null;
  const intervening = messages.slice(index + 1)
    .filter((message) => !message.error && (message.role === "assistant" || (message.role === "user" && !message.content.startsWith(HANDOFF_HEAD))))
    .slice(-4)
    .map((message) => `${message.role}: ${clip(message.content, 650)}`)
    .join("\n\n");
  if (!intervening) return null;
  const agent = from === "codex" ? "Codex" : "Claude Code";
  return `${HANDOFF_HEAD} ${agent} stopped before it finished.\n\nRecent messages from the intervening session (shortened, for context only):\n${intervening}${HANDOFF_REQUEST}Acknowledge this context for the next turn. Do not do work, run tools, or repeat any earlier action.`;
}

const AGENT_NAMES: Partial<Record<AgentKind, string>> = {
  claude: "Claude Code",
  codex: "Codex",
};

/**
 * The message that starts the new session. It holds a short, explicit
 * context from this Halv conversation: up to three earlier requests, the
 * partial answer, a note about tool activity, and the request that stopped.
 * It holds no account names, no session ids and no credentials. The new
 * session gets this text only, never the native transcript of the old one.
 */
export function buildHandoffMessage(
  messages: readonly StoredMessage[],
  stop: TurnStop,
): string | null {
  let stoppedIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      stoppedIndex = index;
      break;
    }
  }
  if (stoppedIndex < 0) return null;
  const request = originalRequest(messages[stoppedIndex].content);
  if (!request.trim()) return null;
  const earlierRequests = messages
    .slice(0, stoppedIndex)
    .filter((message) => message.role === "user")
    .map((message) => originalRequest(message.content))
    // A continue repeats the request before it: show that request once.
    .filter((content, index, all) => content.trim() && all[index + 1] !== content)
    .filter((content) => content !== request)
    .slice(-HANDOFF_LIMITS.earlierRequests)
    .map((content) => `- ${clip(content, HANDOFF_LIMITS.earlierRequestChars)}`);
  const partial =
    stop.progress === "none"
      ? ""
      : messages
          .slice(stoppedIndex + 1)
          .filter((message) => message.role === "assistant")
          .map((message) => message.content)
          .join("\n")
          .trim();
  const agent = AGENT_NAMES[stop.agentKind] ?? "The previous agent";
  const why = stop.reason === "usageLimit" ? "at a usage limit" : "before it finished";
  const head = `${HANDOFF_HEAD} ${agent} stopped ${why}.`;
  const tail: string[] = [];
  if (partial) {
    tail.push(
      `Partial answer before the stop (shortened):\n"""\n${clip(partial, HANDOFF_LIMITS.partialChars)}\n"""`,
    );
  }
  if (stop.progress === "toolActivity") {
    tail.push(
      "The previous agent used tools before it stopped. Files in this folder can have changed. Check the current state, for example with git status and git diff, before you change anything. Do not repeat an action without checking its result first.",
    );
  }
  tail.push(`${HANDOFF_REQUEST.trimStart()}${clip(request, HANDOFF_LIMITS.requestChars)}`);
  const compose = (earlier: readonly string[]) =>
    [
      head,
      ...(earlier.length > 0
        ? [`Earlier requests in this conversation (shortened):\n${earlier.join("\n")}`]
        : []),
      ...tail,
    ].join("\n\n");
  // The request that stopped always fits. The oldest earlier requests go
  // first when the text is too long.
  let earlier = earlierRequests;
  while (earlier.length > 0 && compose(earlier).length > HANDOFF_LIMITS.totalChars) {
    earlier = earlier.slice(1);
  }
  return compose(earlier);
}
