import { terminalPlainText } from "./terminalSurface.ts";
import type { TerminalAttach, TerminalSession } from "./types.ts";

export type PlainTerminalOpenRequest = {
  projectId: number;
  workspaceId: string | null;
  conversationId: string | null;
  /** The shell tab that owns the shell. Never together with a
   *  conversation (ADR 0010). */
  shellTabId?: string | null;
};

export type PlainTerminalInvoker = (
  command: string,
  args: Record<string, unknown>,
) => Promise<TerminalSession>;

export function openPlainTerminalSession(
  invokeTerminal: PlainTerminalInvoker,
  request: PlainTerminalOpenRequest,
) {
  return invokeTerminal("terminal_open", {
    projectId: request.projectId,
    workspaceId: request.workspaceId,
    conversationId: request.conversationId,
    ...(request.shellTabId ? { shellTabId: request.shellTabId } : {}),
    cols: 100,
    rows: 24,
    executionProfile: "full_access",
  });
}

export type TerminalOpeningState =
  | { phase: "idle" }
  // `since` is the start time in milliseconds. A session created before it
  // belongs to an earlier opening and cannot settle this one.
  | { phase: "opening"; since?: number }
  | { phase: "attached" }
  | { phase: "error"; message: string }
  // The composer holds a message that a terminal gave back.
  | { phase: "returned" };

export type TerminalOpeningEvent =
  | { type: "start"; at?: number }
  | { type: "attach" }
  | { type: "fail"; message: string }
  // The agent never got the message. Its pane can already be attached.
  | { type: "undelivered"; message: string }
  | { type: "returned" }
  | { type: "clear" };

export const IDLE_TERMINAL_OPENING: TerminalOpeningState = { phase: "idle" };

export function reduceTerminalOpening(
  state: TerminalOpeningState,
  event: TerminalOpeningEvent,
): TerminalOpeningState {
  if (event.type === "start") {
    return event.at === undefined
      ? { phase: "opening" }
      : { phase: "opening", since: event.at };
  }
  if (event.type === "attach") {
    return state.phase === "opening" ? { phase: "attached" } : state;
  }
  if (event.type === "fail") {
    return state.phase === "opening"
      ? { phase: "error", message: event.message }
      : state;
  }
  if (event.type === "undelivered") {
    return state.phase === "opening" || state.phase === "attached"
      ? { phase: "error", message: event.message }
      : state;
  }
  if (event.type === "returned") {
    return state.phase === "opening" || state.phase === "error"
      ? state
      : { phase: "returned" };
  }
  return IDLE_TERMINAL_OPENING;
}

export function terminalOpeningNotice(state: TerminalOpeningState) {
  if (state.phase === "opening") return "Opening terminal…";
  if (state.phase === "attached") {
    return "Continued in terminal — resumed session";
  }
  if (state.phase === "error") {
    return `Terminal failed to open — ${state.message}`;
  }
  return null;
}

/** Tells whether the composer stays under the terminal of the conversation. */
export function terminalLeftMessage(state: TerminalOpeningState | undefined) {
  return state?.phase === "error" || state?.phase === "returned";
}

const RETURNED_PREFIX = "halv.terminalReturnedMessage.v1:";

/** The draft of the conversation is a message that a terminal gave back. A
 *  restart loses the opening state, and an ordinary draft looks the same. */
export function readReturnedMessage(storage: Storage | null, conversationId: string) {
  try {
    return storage?.getItem(RETURNED_PREFIX + conversationId) === "1";
  } catch {
    return false;
  }
}

export function writeReturnedMessage(
  storage: Storage | null,
  conversationId: string,
  returned: boolean,
) {
  try {
    if (returned) storage?.setItem(RETURNED_PREFIX + conversationId, "1");
    else storage?.removeItem(RETURNED_PREFIX + conversationId);
  } catch {
    // The opening state still keeps the message in view until a restart.
  }
}

export type TerminalOpeningMap = Record<string, TerminalOpeningState>;

/** Moves the opening state of a draft turn to the conversation that the
 *  response named. The pane of that conversation can attach or fail before
 *  the response arrives. A settled target keeps its result, so the move
 *  never puts a finished opening back to "opening". */
export function moveTerminalOpeningState(
  current: TerminalOpeningMap,
  fromId: string,
  toId: string,
): TerminalOpeningMap {
  if (fromId === toId) return current;
  const pending = current[fromId];
  if (!pending || pending.phase === "idle") return current;
  const next = { ...current };
  delete next[fromId];
  const target = current[toId];
  const targetSettled =
    target?.phase === "attached" || target?.phase === "error";
  if (!(targetSettled && pending.phase === "opening")) next[toId] = pending;
  return next;
}

export type TerminalOpeningSession = {
  status: string;
  createdAt?: string | null;
  exitCode?: number | null;
};

/** The most time an opening waits on a live session before it gives the
 *  surface to the pane. The pane shows its own attach state and errors. */
export const TERMINAL_OPENING_DEADLINE_MS = 30_000;

const ENDED_SESSION_STATUSES = new Set(["exited", "failed"]);
// The Rust clock and the webview clock are the same machine clock. The
// margin covers the rounding of the session timestamp.
const SESSION_CLOCK_MARGIN_MS = 2_000;

/** Tells whether a session was created by this opening, not an earlier
 *  one. A session without a usable time counts as current. */
export function terminalOpeningSessionIsCurrent(
  state: TerminalOpeningState,
  createdAt: string | null | undefined,
) {
  if (state.phase !== "opening" || state.since === undefined) return true;
  const created = createdAt ? Date.parse(createdAt) : Number.NaN;
  return !Number.isFinite(created) || created >= state.since - SESSION_CLOCK_MARGIN_MS;
}

/** Settles an opening from the agent session that it started. A session
 *  that ended before the pane attached fails the opening, so the surface
 *  shows the terminal output and its exit code instead of a spinner. An
 *  opening that outlives its deadline hands the surface to the pane. */
export function settleTerminalOpening(
  state: TerminalOpeningState,
  session: TerminalOpeningSession | null,
  now: number,
  exitedMessage: string,
): TerminalOpeningEvent | null {
  if (state.phase !== "opening") return null;
  const since = state.since;
  if (session && ENDED_SESSION_STATUSES.has(session.status)) {
    if (terminalOpeningSessionIsCurrent(state, session.createdAt)) {
      return { type: "fail", message: exitedMessage };
    }
  }
  // Without a session the request that creates it still runs. Its own
  // result or error settles the opening.
  if (
    session &&
    !ENDED_SESSION_STATUSES.has(session.status) &&
    since !== undefined &&
    now - since >= TERMINAL_OPENING_DEADLINE_MS
  ) {
    return { type: "attach" };
  }
  return null;
}

/** The terminal service did not answer. The session can still be alive. */
export class TerminalAttachTimeout extends Error {}

/** Tells whether the scrollback has text that a person can read. On Windows,
 *  ConPTY writes control sequences by itself, some of them before the program
 *  starts. They do not show that the agent wrote something. */
function terminalWroteText(scrollback: string): boolean {
  return terminalPlainText(scrollback).trim().length > 0;
}

/** Tells whether a live agent wrote something. */
export function terminalAnswered(
  { sequence, scrollback }: Pick<TerminalAttach, "sequence" | "scrollback">,
): boolean {
  return scrollback.length > 0 ? terminalWroteText(scrollback) : sequence > 0;
}

/** Tells whether the agent took the message it started with, or null while
 *  a live agent is still silent. An agent that ended took it only if it
 *  wrote text and exited cleanly. An error right after the first output
 *  is a failed start, such as an expired login. If that agent did read the
 *  message, the user can send it twice, but nothing sends it again by itself.
 *  The exit also raises the sequence, so only the scrollback shows what an
 *  ended agent wrote. */
export function terminalTookMessage(
  { session, sequence, scrollback }: Pick<TerminalAttach, "sequence" | "scrollback"> & {
    session: Pick<TerminalSession, "status" | "exitCode">;
  },
): boolean | null {
  if (session.status !== "running") {
    return session.exitCode === 0 && terminalWroteText(scrollback);
  }
  return terminalAnswered({ sequence, scrollback }) || null;
}
