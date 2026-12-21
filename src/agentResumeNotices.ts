export const AGENT_RESUME_ID_IGNORED_EVENT = "agent-resume-id-ignored";
export const AGENT_RESUME_UNCAPTURED_EVENT = "agent-resume-uncaptured";

type Listen = (event: string, handler: (payload: unknown) => void) => Promise<() => void>;

/**
 * Subscribes to a launch notice that names an agent session. The returned
 * cleanup removes the listener, also when it runs before the subscription
 * resolves, and the handler ignores events that arrive after the cleanup.
 */
export function subscribeSessionNotice(
  listen: Listen,
  event: string,
  onSession: (sessionId: string) => void,
  onError: (error: unknown) => void,
): () => void {
  let disposed = false;
  let unlisten: (() => void) | undefined;
  void listen(event, (payload) => {
    if (disposed) return;
    const sessionId = (payload as { sessionId?: unknown } | null)?.sessionId;
    onSession(typeof sessionId === "string" ? sessionId : "");
  }).then((cleanup) => {
    if (disposed) cleanup();
    else unlisten = cleanup;
  }).catch(onError);
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export function addNoticeSession(
  current: readonly string[],
  sessionId: string,
): readonly string[] {
  return current.includes(sessionId) ? current : [...current, sessionId];
}

/**
 * The noticed sessions that belong to the conversation on screen. A session
 * of another conversation stays hidden until the user opens that
 * conversation. A session whose conversation is not known shows everywhere,
 * so the warning never gets lost.
 */
export function noticeSessionsInView(
  sessionIds: readonly string[],
  conversationOf: (sessionId: string) => string | null | undefined,
  currentConversationId: string | null,
): string[] {
  return sessionIds.filter((sessionId) => {
    const conversationId = conversationOf(sessionId);
    return !conversationId || conversationId === currentConversationId;
  });
}
