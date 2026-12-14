/**
 * The steps of a terminal pane attach. Each step has its own deadline, so a
 * timeout names the step that did not finish, not only "the attach".
 *
 * - `listener`: the pane subscribes to the live output of the session.
 * - `snapshot`: the app reads the session state and its saved output.
 * - `replay`: the pane draws the saved output before the live output.
 */
export type TerminalAttachStage = "listener" | "snapshot" | "replay";

export const TERMINAL_ATTACH_TIMEOUT_MS = 10_000;

export class TerminalAttachTimeout extends Error {
  readonly stage: TerminalAttachStage;
  readonly timeoutMs: number;

  constructor(stage: TerminalAttachStage, timeoutMs: number) {
    super(`Terminal attach timed out at the ${stage} step after ${timeoutMs} ms`);
    this.name = "TerminalAttachTimeout";
    this.stage = stage;
    this.timeoutMs = timeoutMs;
  }
}

type AttachTimers = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const defaultTimers: AttachTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/**
 * Waits for one attach step. It rejects with a `TerminalAttachTimeout` that
 * names the step when the step does not finish before its deadline, and with
 * a plain error when the attach is cancelled.
 */
export async function awaitTerminalAttachStage<T>(
  request: Promise<T>,
  stage: TerminalAttachStage,
  signal: AbortSignal,
  timeoutMs = TERMINAL_ATTACH_TIMEOUT_MS,
  timers: AttachTimers = defaultTimers,
): Promise<T> {
  let timer: unknown;
  let cancel: () => void = () => undefined;
  const deadline = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Terminal attach cancelled"));
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener("abort", cancel, { once: true });
    timer = timers.setTimeout(
      () => reject(new TerminalAttachTimeout(stage, timeoutMs)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    if (timer !== undefined) timers.clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}
