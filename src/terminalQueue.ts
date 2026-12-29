import type { AgentPaneStatus, AgentStatusEntry, AgentStatusSource } from "./agentPaneStatus.ts";

/** How long a delivered message can go without a sign of its turn. */
const TERMINAL_TURN_GRACE_MS = 15_000;

// The title and the output volume cannot tell a pause from the end of a turn.
const TURN_SOURCES: ReadonlySet<AgentStatusSource> = new Set(["presence", "hook", "rollout", "terminal"]);
const IN_TURN: ReadonlySet<AgentPaneStatus> = new Set(["working", "needsInput", "needsApproval"]);

/** True when the agent itself reports a turn that has not ended. */
function agentTurnRuns(entry: AgentStatusEntry | undefined) {
  return entry !== undefined && TURN_SOURCES.has(entry.source) && IN_TURN.has(entry.status);
}

/** What the queue does after a message went to an agent terminal. */
export function terminalQueueStep({ entry, afterTurn, expired, typing }: {
  entry: AgentStatusEntry | undefined;
  /** The last turn that started before the message. */
  afterTurn: number;
  expired: boolean;
  /** The user has text in the input of the agent. */
  typing: boolean;
}): "send" | "wait" | "hold" {
  if (agentTurnRuns(entry)) return "wait";
  if (entry && TURN_SOURCES.has(entry.source) && entry.turnSeq > afterTurn) {
    if (entry.status === "done") return typing ? "hold" : "send";
    if (entry.status === "failed" || entry.status === "interrupted") return "hold";
  }
  return expired ? "hold" : "wait";
}

export type TerminalQueuePorts = {
  status: (sessionId: string) => AgentStatusEntry | undefined;
  typing: (sessionId: string) => boolean;
  /** The live agent terminal of a conversation. */
  session: (conversationId: string) => string | null;
  hasQueued: (conversationId: string) => boolean;
  /** A message of this conversation is on its way out. */
  sending: (conversationId: string) => boolean;
  dispatch: (conversationId: string) => void;
  hold: (conversationId: string) => void;
};

type TurnWait = {
  sessionId: string;
  afterTurn: number;
  delivered: boolean;
  expired: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

/** Keeps the queue of a conversation behind the turn that runs in its agent terminal. */
export function createTerminalQueue(ports: () => TerminalQueuePorts, graceMs = TERMINAL_TURN_GRACE_MS) {
  const waits = new Map<string, TurnWait>();

  const clear = (conversationId: string) => {
    clearTimeout(waits.get(conversationId)?.timer);
    waits.delete(conversationId);
  };

  const advance = (conversationId: string) => {
    const wait = waits.get(conversationId);
    const { status, typing, hasQueued, sending, dispatch, hold } = ports();
    if (!wait?.delivered || sending(conversationId)) return;
    const step = terminalQueueStep({
      entry: status(wait.sessionId),
      afterTurn: wait.afterTurn,
      expired: wait.expired,
      typing: typing(wait.sessionId),
    });
    if (step === "wait") return;
    clear(conversationId);
    if (!hasQueued(conversationId)) return;
    if (step === "send") dispatch(conversationId);
    else hold(conversationId);
  };

  const runningSession = (conversationId: string) => {
    const sessionId = ports().session(conversationId);
    return sessionId !== null && agentTurnRuns(ports().status(sessionId)) ? sessionId : null;
  };

  return {
    advance,
    /** A message goes to this terminal next. Call it before the write, and give its wait to `settle`. */
    start(conversationId: string, sessionId: string, fresh: boolean): TurnWait {
      clear(conversationId);
      const afterTurn = fresh ? 0 : ports().status(sessionId)?.turnSeq ?? 0;
      const wait: TurnWait = { sessionId, afterTurn, delivered: false, expired: false };
      waits.set(conversationId, wait);
      return wait;
    },
    /** The terminal has the message, or it cannot get it. */
    settle(conversationId: string, wait: TurnWait, delivered: boolean) {
      // A later message owns the queue now.
      if (waits.get(conversationId) !== wait) return;
      if (delivered) {
        wait.delivered = true;
        wait.timer = setTimeout(() => {
          wait.expired = true;
          advance(conversationId);
        }, graceMs);
        advance(conversationId);
        return;
      }
      clear(conversationId);
      // A queued message that fails holds its own queue.
      if (ports().hasQueued(conversationId) && !ports().sending(conversationId)) {
        ports().hold(conversationId);
      }
    },
    /** True while no queued message can go to this conversation. */
    blocks: (conversationId: string) => waits.has(conversationId) || runningSession(conversationId) !== null,
    /** Makes a queue that found the agent at work go out when that turn ends. */
    follow(conversationId: string) {
      const sessionId = runningSession(conversationId);
      if (sessionId === null || waits.has(conversationId)) return;
      const afterTurn = (ports().status(sessionId)?.turnSeq ?? 0) - 1;
      waits.set(conversationId, { sessionId, afterTurn, delivered: true, expired: true });
    },
    /** The status of a pane changed. */
    paneChanged: () => {
      for (const conversationId of [...waits.keys()]) advance(conversationId);
    },
  };
}
