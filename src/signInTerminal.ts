import { useEffect, useRef, useState } from "react";
import { ipc } from "./ipc";
import { closeOrphanTerminalSession } from "./terminalClose";
import { removeRecordedPanelLogin } from "./signInTerminalOwnership";
import type { TerminalEvent } from "./types";
import {
  createSignInTerminalController,
  type SignInTerminalCallbacks,
} from "./signInTerminalController";

// A login terminal belongs to the panel that opened it (a sign-in). When the
// sign-in ends, Halv stops the terminal and forgets its row. Otherwise the
// ended login stays in the sidebar, and a later panel shows it again.

/** Stops the login terminal of a sign-in and forgets its row. The forget
 *  waits for the exit of the process. Only this one terminal goes. */
export async function dismissSignInTerminal(sessionId: string) {
  await closeOrphanTerminalSession(sessionId, {
    closeTerminal: (id) => ipc.terminal.close({ sessionId: id }),
    forgetTerminal: (id) => ipc.terminal.forget({ sessionId: id }),
  }).then(() => removeRecordedPanelLogin(sessionId)).catch((error) => {
    console.error("Failed to dismiss the sign-in terminal", error);
  });
}

/** Calls `onExit` with the exit code when the login terminal `sessionId`
 *  exits. A login command that ends at once can exit before the listener
 *  exists, and its exit event is then gone. So the watch also reads the
 *  terminal list once. Returns the stop of the watch. */
export function watchSignInTerminalExit(
  sessionId: string,
  onExit: (exitCode: number | null) => void,
): () => void {
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void ipc.events
    .listen<TerminalEvent>("terminal_event", (event) => {
      if (!disposed && event.sessionId === sessionId && event.kind === "exit") {
        onExit(event.exitCode ?? null);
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
          if (exited) onExit(exited.exitCode ?? null);
        })
        .catch(() => undefined);
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** Calls `onExit` with the exit code and the id when the login terminal
 *  `sessionId` exits, while the component shows. */
export function useSignInTerminalExit(
  sessionId: string | null,
  onExit: (exitCode: number | null, sessionId: string) => void,
) {
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;
  useEffect(() => {
    if (!sessionId) return;
    return watchSignInTerminalExit(sessionId, (exitCode) =>
      onExitRef.current(exitCode, sessionId),
    );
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
 *  - When the panel goes away (`active` false, or an unmount), its login
 *    ends, as with the × of the panel. With `onLeave` "detach", the login
 *    runs on, and Halv forgets its row after it exits. Either way, no
 *    ended login stays in the sidebar.
 *  - `onEnd` runs when the login ends, and `onForgotten` after the forget
 *    (for example, to refresh the terminal list of the sidebar). */
export function useSignInTerminal(
  options: SignInTerminalCallbacks & { active?: boolean } = {},
) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [controller] = useState(() =>
    createSignInTerminalController({
      setSessionId,
      dismiss: dismissSignInTerminal,
      watchExit: (id, onExit) => watchSignInTerminalExit(id, () => onExit()),
      callbacks: () => optionsRef.current,
    }),
  );
  const active = options.active ?? true;
  useEffect(() => {
    controller.setActive(active);
    return () => controller.setActive(false);
  }, [active, controller]);
  useSignInTerminalExit(sessionId, (exitCode, id) =>
    controller.exited(id, exitCode),
  );
  return { sessionId, start: controller.start, end: controller.end };
}
