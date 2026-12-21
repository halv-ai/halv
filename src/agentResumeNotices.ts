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

/**
 * A session with a launch notice. `listed` is true once Halv listed the
 * pane of the session, so a later absence means that the pane closed.
 */
export type NoticeSession = {
  readonly sessionId: string;
  readonly listed: boolean;
};

/** Adds a session once. A notice without a session id has no pane to show. */
export function addNoticeSession(
  current: readonly NoticeSession[],
  sessionId: string,
): readonly NoticeSession[] {
  if (!sessionId || current.some((notice) => notice.sessionId === sessionId)) return current;
  return [...current, { sessionId, listed: false }];
}

/**
 * Keeps the noticed sessions in step with the panes that Halv lists. A
 * listed session is marked. A marked session that is no longer listed had
 * its pane closed or its conversation deleted, so its notice goes. A session
 * that was never listed stays, because its notice can come before the list.
 * Returns `current` when nothing changed.
 */
export function syncNoticeSessions(
  current: readonly NoticeSession[],
  isListed: (sessionId: string) => boolean,
): readonly NoticeSession[] {
  let changed = false;
  const next: NoticeSession[] = [];
  for (const notice of current) {
    if (isListed(notice.sessionId)) {
      if (notice.listed) next.push(notice);
      else {
        changed = true;
        next.push({ ...notice, listed: true });
      }
    } else if (notice.listed) {
      changed = true;
    } else {
      next.push(notice);
    }
  }
  return changed ? next : current;
}

/**
 * The noticed sessions that belong to the conversation on screen. A session
 * of another conversation stays hidden until the user opens that
 * conversation. A session whose conversation is not known yet shows
 * everywhere, so the warning never gets lost.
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
