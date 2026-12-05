// After a webview reload, the renderer does not own the running handoff.
// The native claim decides when Send, Retry and Edit can return: it stays
// set until the handoff reply commits or the turn ends.

export type HandoffReleaseDeps = {
  /** The prompt of the native handoff that holds the conversation, or null. */
  readPending: (conversationId: string) => Promise<string | null>;
  schedule: (callback: () => void, delayMs: number) => void;
  delayMs?: number;
};

export type HandoffReleaseWatcher = {
  /** A null read confirms release. A read or refresh failure keeps the watch. */
  watch: (
    conversationId: string,
    isMarked: () => boolean,
    onRelease: () => void | Promise<boolean>,
    onPending?: (prompt: string) => void,
  ) => void;
};

export function createHandoffReleaseWatcher({
  readPending,
  schedule,
  delayMs = 500,
}: HandoffReleaseDeps): HandoffReleaseWatcher {
  const watching = new Set<string>();
  const watch: HandoffReleaseWatcher["watch"] = (conversationId, isMarked, onRelease, onPending) => {
    if (watching.has(conversationId) || !isMarked()) return;
    watching.add(conversationId);
    async function poll() {
      if (isMarked()) {
        try {
          const pending = await readPending(conversationId);
          if (isMarked()) {
            if (typeof pending === "string") onPending?.(pending);
            else if (pending === null && await onRelease() !== false) {
              watching.delete(conversationId);
              return;
            }
          }
        } catch {
          // Keep the guard if the claim read or the route refresh fails.
        }
      }
      if (isMarked()) schedule(() => void poll(), delayMs);
      else watching.delete(conversationId);
    }
    void poll();
  };
  return { watch };
}
