import type { AgentKind } from "./agentSessions.ts";
import { terminalStopping } from "./terminalStopping.ts";

// The terminals that a send replaces, as the restart of a Plan terminal does.
// The send runs outside the panel, and the panel can already show the old
// terminal. Without this link the panel keeps the old pane and opens a second
// pane for the new session. Module state, because the panel must see the link
// before the next render.
type Replacement = { agentKind: AgentKind; conversationId: string };
const pending = new Map<string, Replacement>();
const successors = new Map<string, string>();
const listeners = new Set<(sessionId: string, successorId: string | null) => void>();

function notify(sessionId: string, successorId: string | null) {
  for (const listener of [...listeners]) listener(sessionId, successorId);
}

export const terminalReplacement = {
  /** Call before the stop. The pane then sends nothing to the old terminal. */
  begin(sessionId: string, replacement: Replacement) {
    terminalStopping.add(sessionId);
    pending.set(sessionId, replacement);
  },

  /** The new session is open. The old one keeps its stop mark, because it never comes back. */
  finish(sessionId: string, successorId: string) {
    pending.delete(sessionId);
    successors.set(sessionId, successorId);
    notify(sessionId, successorId);
  },

  /** The old terminal did not stop. Its pane stays as it is. */
  cancel(sessionId: string) {
    pending.delete(sessionId);
    terminalStopping.delete(sessionId);
  },

  /** The old terminal got its stop, but no new session took its place. */
  fail(sessionId: string) {
    terminalReplacement.cancel(sessionId);
    notify(sessionId, null);
  },

  isPending(sessionId: string) {
    return pending.has(sessionId);
  },

  /**
   * The old sessions that this row can replace. The terminal is in the list
   * before the send knows its id, so only the conversation and the agent
   * tell which one it is.
   */
  pendingFor(row: { id: string; agentKind?: string | null; conversationId?: string | null }) {
    if (pending.has(row.id)) return [];
    return [...pending].flatMap(([sessionId, { agentKind, conversationId }]) =>
      agentKind === row.agentKind && conversationId === row.conversationId ? [sessionId] : []);
  },

  /** The last session that took the place of this one. */
  successorOf(sessionId: string) {
    let successor: string | null = null;
    for (let next = successors.get(sessionId); next; next = successors.get(next)) successor = next;
    return successor;
  },

  subscribe(listener: (sessionId: string, successorId: string | null) => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
};
