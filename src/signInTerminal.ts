import { useCallback, useEffect, useRef, useState } from "react";
import { ipc } from "./ipc";
import { closeOrphanTerminalSession } from "./terminalClose";
import type { TerminalEvent } from "./types";

// A login terminal belongs to the panel that opened it (a sign-in). When the
// sign-in ends, Halv stops the terminal and forgets its row. Otherwise the
// ended login stays in the sidebar, and a later panel shows it again.

/** Stops the login terminal of a sign-in and forgets its row. The forget
 *  waits for the exit of the process. Only this one terminal goes. */
export async function dismissSignInTerminal(sessionId: string) {
  await closeOrphanTerminalSession(sessionId, {
    closeTerminal: (id) => ipc.terminal.close({ sessionId: id }),
    forgetTerminal: (id) => ipc.terminal.forget({ sessionId: id }),
  }).catch(() => undefined);
}

/** Calls `onExit` with the exit code when the login terminal `sessionId`
 *  exits. A login command that ends at once can exit before the listener
 *  exists, and its exit event is then gone. So the hook also reads the
 *  terminal list once. */
export function useSignInTerminalExit(
  sessionId: string | null,
  onExit: (exitCode: number | null) => void,
) {
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  useEffect(() => {
    if (!sessionId) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void ipc.events
      .listen<TerminalEvent>("terminal_event", (event) => {
        if (!disposed && event.sessionId === sessionId && event.kind === "exit") {
          onExitRef.current(event.exitCode ?? null);
        }
      })
      .then((listener) => {
        if (disposed) {
          listener();
          return;
        }
        unlisten = listener;
        void ipc.terminal
          .list()
          .then((sessions) => {
            if (disposed) return;
            const exited = sessions.find(
              (session) =>
                session.id === sessionId && session.status === "exited",
            );
            if (exited) onExitRef.current(exited.exitCode ?? null);
          })
          .catch(() => undefined);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [sessionId]);
}

/** The login terminal of a panel that opens a CLI login (the connection
 *  screen, Agent sessions, Settings › Connect). Pass `sessionId` to a
 *  `TerminalPanel` as `signInSessionId`, and `end` as its `onClose`.
 *  - `start` shows a new login. A login that it replaces ends.
 *  - `end` ends the login: the panel closes, and Halv stops the terminal and
 *    forgets its row. A login that exits with code 0 ends too. A login that
 *    fails stays in its pane with its output, so the user can read why. The
 *    close of that pane (or of the panel) then ends it.
 *  - `onEnd` runs when the login ends, and `onForgotten` after the forget
 *    (for example, to refresh the terminal list of the sidebar). */
export function useSignInTerminal(callbacks: {
  onEnd?: () => void;
  onForgotten?: () => void;
} = {}) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const dismiss = useCallback((id: string) => {
    void dismissSignInTerminal(id).finally(() =>
      callbacksRef.current.onForgotten?.(),
    );
  }, []);
  const end = useCallback(() => {
    const id = sessionIdRef.current;
    if (!id) return;
    sessionIdRef.current = null;
    setSessionId(null);
    dismiss(id);
    callbacksRef.current.onEnd?.();
  }, [dismiss]);
  const start = useCallback(
    (id: string) => {
      const previous = sessionIdRef.current;
      sessionIdRef.current = id;
      setSessionId(id);
      if (previous && previous !== id) dismiss(previous);
    },
    [dismiss],
  );
  useSignInTerminalExit(sessionId, (exitCode) => {
    if (exitCode === 0) end();
  });
  return { sessionId, start, end };
}
