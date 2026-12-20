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
