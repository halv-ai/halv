import type { AgentSession } from "./agentSessions.ts";
import type { StoredMessage } from "./types.ts";

export function afterAcpSave(message: string | null, hint: string, command?: string) {
  return command?.trim() && message === hint ? null : message;
}

export function chatBannerMessage(message: string | null, reply?: Pick<StoredMessage, "role" | "model" | "content" | "error">) {
  return reply?.role === "assistant" && reply.model === "acp" && reply.error &&
    reply.content === message ? null : message;
}

export function liveAcpSessions(sessions: AgentSession[], conversationId: string) {
  return sessions.filter((session) =>
    session.conversationId === conversationId && session.mode === "gui" &&
    session.agentKind === "acp" && session.status !== "failed" && session.status !== "exited",
  );
}

/**
 * The live ACP agent of a conversation and the modes it announced, or null
 * when it announced none (the composer then shows no mode selector).
 */
export function acpComposerModes(sessions: AgentSession[], conversationId: string) {
  const session = liveAcpSessions(sessions, conversationId)[0];
  const modes = session?.acpModes;
  return session && modes && modes.availableModes.length > 0
    ? { sessionId: session.id, modes }
    : null;
}
