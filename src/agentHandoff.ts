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
  // The wallet account of the launch. Null is System default.
  accountId: string | null;
  agentSessionId: string;
  turnId?: string;
};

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
    accountId: typeof record.accountId === "string" ? record.accountId : null,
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
  // The active Codex login of the wallet, for the card. Null is unknown.
  email: string | null;
  plan: string | null;
  blocker: "codexMissing" | null;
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
  if (stop.accountId === null) return provider.systemDefault.email;
  return provider.accounts.find((account) => account.id === stop.accountId)?.email ?? null;
}

/**
 * The targets of the stop card. Only a usage limit of Claude Code offers
 * targets in this slice. Another Claude account comes from Halv's own
 * wallet only; it never changes the active account.
 */
export function handoffTargets({
  stop,
  wallet,
  models,
}: {
  stop: TurnStop;
  wallet: WalletState | null;
  models: readonly ChatModel[];
}): HandoffTargets | null {
  if (stop.reason !== "usageLimit" || stop.agentKind !== "claude") return null;
  const codexModel = models.find((model) => model.agentBackend === "codex_session") ?? null;
  const codexAccount = wallet?.codex.activeId
    ? wallet.codex.accounts.find((account) => account.id === wallet.codex.activeId)
    : null;
  const codex: CodexTarget = {
    kind: "codex",
    model: codexModel ? (codexModel.agentSessionModel ?? codexModel.id) : null,
    label: codexModel?.label ?? null,
    email: codexAccount?.email ?? wallet?.codex.systemDefault.email ?? null,
    plan: codexAccount?.plan ?? wallet?.codex.systemDefault.plan ?? null,
    blocker: codexModel ? null : "codexMissing",
  };
  if (!wallet) {
    return { claudeAccounts: [], claudeBlocker: "walletLoading", codex };
  }
  const stoppedEmail = stoppedAccountEmail(stop, wallet);
  // `needsSignIn` is also set for a legacy entry with a linked home: it
  // takes over only after the user signs in again through Halv.
  const eligible = wallet.claude.accounts.filter(
    (account: WalletAccount) =>
      account.id !== stop.accountId &&
      !account.folderMissing &&
      account.needsSignIn !== true &&
      !sameEmail(account.email, stoppedEmail),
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
    .slice(0, MAX_CLAUDE_TARGETS);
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
  return { agentBackend: "codex_session", model: target.model, freshSession: true };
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
  const request = messages[stoppedIndex].content;
  if (!request.trim()) return null;
  const earlierRequests = messages
    .slice(0, stoppedIndex)
    .filter((message) => message.role === "user" && message.content.trim())
    .slice(-HANDOFF_LIMITS.earlierRequests)
    .map((message) => `- ${clip(message.content, HANDOFF_LIMITS.earlierRequestChars)}`);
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
  const head = `Halv continues this task in a new session. ${agent} stopped ${why}.`;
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
  tail.push(`Continue this request:\n${clip(request, HANDOFF_LIMITS.requestChars)}`);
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
