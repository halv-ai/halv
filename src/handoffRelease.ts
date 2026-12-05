import type { PendingHandoff } from "./ipc";

type HandoffStopDeps = {
  requestId: string;
  conversationId: () => string | null;
  isCurrent: () => boolean;
  readPending: (conversationId: string) => Promise<PendingHandoff | null>;
  cancel: (conversationId: string, attemptId: string) => Promise<void>;
  schedule: (callback: () => void, delayMs: number) => void;
};

// One controller per send. Stop can arrive before IPC, during delivery,
// or after the native claim is visible.
export function createHandoffStop({ requestId, conversationId, isCurrent, readPending, cancel, schedule }: HandoffStopDeps) {
  let stopped = false;
  let phase: "preparing" | "sending" | "settled" = "preparing";
  let attemptId: string | undefined;
  const isSending = () => phase === "sending" && isCurrent();

  async function poll() {
    if (!isSending()) return;
    try {
      const id = conversationId();
      if (id !== null) {
        const pending = await readPending(id);
        if (!isSending()) return;
        if (id === conversationId() && pending?.requestId === requestId &&
            (attemptId === undefined || attemptId === pending.attemptId)) {
          attemptId = pending.attemptId;
          await cancel(id, attemptId);
          return;
        }
      }
    } catch {
      // Retry transient IPC failures only while this send is in flight.
    }
    if (isSending()) schedule(() => void poll(), 100);
  }

  return {
    requestId,
    get stopped() { return stopped; },
    get settled() { return phase === "settled"; },
    stop() {
      if (stopped || phase === "settled") return;
      stopped = true;
      if (isSending()) void poll();
    },
    async dispatch<T>(send: () => Promise<T>) {
      phase = "sending";
      try {
        return await send();
      } finally {
        phase = "settled";
      }
    },
  };
}

// After a webview reload, the renderer does not own the running handoff.
// The native claim decides when Send, Retry and Edit can return: it stays
// set until the handoff reply commits or the turn ends.

export type HandoffReleaseDeps = {
  readPending: HandoffStopDeps["readPending"];
  schedule: (callback: () => void, delayMs: number) => void;
  delayMs?: number;
};

export type HandoffReleaseWatcher = {
  /** A null read confirms release. A read or refresh failure keeps the watch. */
  watch: (
    conversationId: string,
    isMarked: () => boolean,
    onRelease: (confirmRelease: (isCurrent: () => boolean) => Promise<boolean>) => void | Promise<boolean>,
    onPending?: (pending: PendingHandoff) => void,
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
    // Storage refresh can overlap a new claim, even with identical text.
    async function confirmRelease(isCurrent: () => boolean) {
      if (!isCurrent()) return false;
      const pending = await readPending(conversationId);
      if (!isCurrent()) return false;
      if (pending) onPending?.(pending);
      return pending === null;
    }
    async function poll() {
      if (isMarked()) {
        try {
          const pending = await readPending(conversationId);
          if (isMarked()) {
            if (pending) onPending?.(pending);
            else if (await onRelease(confirmRelease) !== false) {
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
