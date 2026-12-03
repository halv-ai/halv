// The state of the login terminal of a panel that opens a CLI login. It has
// no React and no IPC, so a unit test can drive it. `useSignInTerminal`
// (signInTerminal.ts) gives it the IPC and the React state.

/** What happens to a running login when its panel goes away.
 *  - "end": Halv stops the login and forgets its row, as the × of the panel.
 *  - "detach": the login runs on. When it exits, Halv forgets its row. */
export type SignInTerminalLeave = "end" | "detach";

export type SignInTerminalCallbacks = {
  /** The login ended. The connection state can have changed. */
  onEnd?: () => void;
  /** The row of the login is gone from the terminal list. */
  onForgotten?: () => void;
  /** Selects what happens to the login `sessionId` when the panel goes
   *  away. Without this callback, the login ends. */
  onLeave?: (sessionId: string) => SignInTerminalLeave;
};

export type SignInTerminalDependencies = {
  setSessionId: (sessionId: string | null) => void;
  /** Stops the login terminal and forgets its row. */
  dismiss: (sessionId: string) => Promise<void>;
  /** Calls `onExit` when the terminal exits. Returns the stop of the watch. */
  watchExit: (sessionId: string, onExit: () => void) => () => void;
  /** The current callbacks of the panel. */
  callbacks: () => SignInTerminalCallbacks;
};

export type SignInTerminalController = {
  /** Shows a new login. A login that it replaces ends. */
  start: (sessionId: string) => void;
  /** Ends the login that shows. */
  end: () => void;
  /** The terminal `sessionId` exited. Only a login that shows and exits
   *  with code 0 ends. An exit of an older login does not end a newer one. */
  exited: (sessionId: string, exitCode: number | null) => void;
  /** The panel shows (true) or went away (false). When it goes away, its
   *  login ends or runs on, as `onLeave` selects. A login that starts while
   *  the panel is away does the same at once. */
  setActive: (active: boolean) => void;
};

export function createSignInTerminalController(
  dependencies: SignInTerminalDependencies,
): SignInTerminalController {
  let current: string | null = null;
  let active = true;

  function dismiss(sessionId: string) {
    void dependencies
      .dismiss(sessionId)
      .catch(() => undefined)
      .finally(() => dependencies.callbacks().onForgotten?.());
  }

  function end() {
    const sessionId = current;
    if (!sessionId) return;
    current = null;
    dependencies.setSessionId(null);
    dismiss(sessionId);
    dependencies.callbacks().onEnd?.();
  }

  // The panel is gone, so the login has no pane. Only this login goes.
  function leave(sessionId: string) {
    if (dependencies.callbacks().onLeave?.(sessionId) !== "detach") {
      dismiss(sessionId);
      dependencies.callbacks().onEnd?.();
      return;
    }
    let exited = false;
    let stop: (() => void) | null = null;
    stop = dependencies.watchExit(sessionId, () => {
      if (exited) return;
      exited = true;
      stop?.();
      dismiss(sessionId);
      dependencies.callbacks().onEnd?.();
    });
    if (exited) stop();
  }

  return {
    start(sessionId) {
      if (!active) {
        leave(sessionId);
        return;
      }
      const previous = current;
      current = sessionId;
      dependencies.setSessionId(sessionId);
      if (previous && previous !== sessionId) dismiss(previous);
    },
    end,
    exited(sessionId, exitCode) {
      if (exitCode === 0 && current === sessionId) end();
    },
    setActive(next) {
      if (active === next) return;
      active = next;
      const sessionId = current;
      if (next || !sessionId) return;
      current = null;
      dependencies.setSessionId(null);
      leave(sessionId);
    },
  };
}
