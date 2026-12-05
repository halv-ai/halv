import type { AgentBackend, ConversationSummary } from "./types";

type SavedRoute = Pick<
  ConversationSummary,
  "id" | "agentBackend" | "subscriptionAccountId" | "agentSessionModel"
>;

export type ChatSubscriptionRouteExpectation = {
  conversationId: string | null;
  agentBackend?: AgentBackend | null;
  accountId?: string | null;
  /** The model sent to chat_send, not the current composer selection. */
  model: string;
};

function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && /[^\p{White_Space}]/u.test(value);
}

function canonicalSentModel(backend: AgentBackend, sentModel: string): string | null {
  // Match Rust's str::trim. Do not infer the native default for a blank send.
  const model = sentModel.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if (backend === "codex_session") {
    // ConversationAgentBackend::session_model uses bare_model_id for Codex.
    const bare = model.slice(model.lastIndexOf("/") + 1);
    return bare.startsWith("gpt-") ? bare : null;
  }
  if (backend === "claude_session") {
    // claude_conversation_model strips one catalog prefix and keeps aliases.
    const prefix = "claude-cli/";
    const bare = model.startsWith(prefix) ? model.slice(prefix.length) : model;
    return /^(?:fable|opus|sonnet|haiku|claude-[A-Za-z0-9_.\[\]-]+)$/u.test(bare) ? bare : null;
  }
  return null;
}

/** Compare a native summary to the explicit subscription route of a send. */
export function matchesChatSubscriptionRoute(
  saved: SavedRoute | null | undefined,
  { conversationId, agentBackend, accountId, model }: ChatSubscriptionRouteExpectation,
): boolean {
  if (
    !saved ||
    !isNonBlank(conversationId) || saved.id !== conversationId ||
    !agentBackend || saved.agentBackend !== agentBackend ||
    !isNonBlank(accountId) || saved.subscriptionAccountId !== accountId ||
    typeof model !== "string"
  ) return false;

  const canonicalModel = canonicalSentModel(agentBackend, model);
  return canonicalModel !== null && saved.agentSessionModel === canonicalModel;
}

// Store only the hold bit. A renderer reload must not restore an unconfirmed
// account or model as request settings.
const HOLD_PREFIX = "halv.chatSubscriptionRouteHold.v1:";

export function readChatRouteHold(storage: Storage | null, conversationId: string): boolean {
  try {
    return !storage || storage.getItem(HOLD_PREFIX + conversationId) !== null;
  } catch {
    return true;
  }
}

export function writeChatRouteHold(storage: Storage | null, conversationId: string, held: boolean): boolean {
  if (!storage) return false;
  try {
    const key = HOLD_PREFIX + conversationId;
    if (held) storage.setItem(key, "1");
    else storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}
