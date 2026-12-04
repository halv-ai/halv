// After a webview reload, the renderer does not own the running handoff.
// The native claim decides when Send, Retry and Edit can return: it stays
// set until the handoff reply commits or the turn ends.

export type HandoffReleaseDeps = {
  /** The prompt of the native handoff that holds the conversation, or null. */
  readPending: (conversationId: string) => Promise<string | null | undefined>;
  schedule: (callback: () => void, delayMs: number) => void;
  delayMs?: number;
};

export type HandoffReleaseWatcher = {
  /**
   * Reads the native claim now, and again after a delay while it holds the
   * conversation. Calls `onRelease` once the claim is gone and the marker
   * still names the conversation. A failed read counts as a release: the
   * native checks still reject a turn while the claim holds.
   */
  watch: (conversationId: string, isMarked: () => boolean, onRelease: () => void) => void;
};

export function createHandoffReleaseWatcher({
  readPending,
  schedule,
  delayMs = 500,
}: HandoffReleaseDeps): HandoffReleaseWatcher {
  const scheduled = new Set<string>();
  const watch = (conversationId: string, isMarked: () => boolean, onRelease: () => void) => {
    if (!isMarked()) return;
    void readPending(conversationId)
      .catch(() => null)
      .then((pending) => {
        if (!isMarked()) return;
        if (pending === null || pending === undefined) {
          onRelease();
          return;
        }
        if (scheduled.has(conversationId)) return;
        scheduled.add(conversationId);
        schedule(() => {
          scheduled.delete(conversationId);
          watch(conversationId, isMarked, onRelease);
        }, delayMs);
      });
  };
  return { watch };
}
