// Sessions that Halv stops now to replace them in the same pane, as an
// account restart or a send to a Plan terminal does. The supervisor drops the
// PTY at the close, but the pane shows the old session until the new one takes
// its place, and no exit event comes in between. A resize or an input for such
// a session only fails with "terminal session `<id>` was not found", so the
// pane sends none.
//
// The set is plain module state, not React state: the pane must see the
// mark before the close runs, not after the next render.
const stopping = new Set<string>();

export const terminalStopping = {
  add(sessionId: string) {
    stopping.add(sessionId);
  },
  delete(sessionId: string) {
    stopping.delete(sessionId);
  },
  has(sessionId: string) {
    return stopping.has(sessionId);
  },
};

/** The process got the signal, but it was still open at the limit of the stop. */
export function isTerminalExitTimeout(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /timed out waiting for exit/i.test(message);
}
