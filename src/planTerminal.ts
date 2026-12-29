import type {
  AgentKind,
  AgentSession,
  AgentSessionCreateInput,
  AgentSessionCreateLane,
  AgentSessionEntry,
  AgentSessionTitleState,
} from "./agentSessions.ts";
import { cliSessionResume } from "./cliSessionResume.ts";

const LIVE_STATUSES = ["starting", "running", "waiting_input"];

/**
 * The live embedded terminal that gets the next message of a conversation
 * outside Plan mode. A terminal that Plan mode opened read-only keeps that
 * permission for its whole life, so it gets no message: `restart` is true.
 * Only a pane of the conversation's agent restarts. A read-only split of
 * another agent stays as it is, and the send opens a new terminal.
 * `unfinished` has the terminals that a failed restart stopped. The next send
 * resumes them, so the conversation keeps its history.
 */
export function conversationTerminalForSend<
  Entry extends { session: AgentSessionEntry["session"] },
>(
  entries: Entry[],
  conversationId: string,
  agentKind: AgentKind,
  unfinished: ReadonlySet<string>,
): { entry: Entry; restart: boolean } | null {
  const panes = entries.filter(
    ({ session }) =>
      session.conversationId === conversationId &&
      session.mode === "terminal_embedded",
  );
  const writable = panes.filter(
    ({ session }) => !session.planReadOnly && LIVE_STATUSES.includes(session.status),
  );
  const ownAgent = ({ session }: Entry) => session.agentKind === agentKind;
  const plan = panes.filter(({ session }) => session.planReadOnly).filter(ownAgent);
  const restart =
    plan.find(({ session }) => LIVE_STATUSES.includes(session.status)) ??
    plan.find(({ session }) => unfinished.has(session.id));
  // A writable split of another agent must not take the message of a
  // conversation that has its own terminal to resume.
  const ready = writable.find(ownAgent) ?? (restart ? undefined : writable[0]);
  if (ready) return { entry: ready, restart: false };
  return restart ? { entry: restart, restart: true } : null;
}

/** The titles that a session keeps when a new process takes its place. */
export function restartTitleState(
  session: AgentSession,
  fallbackTitle: string,
): AgentSessionTitleState {
  return {
    defaultTitle: session.defaultTitle ?? fallbackTitle,
    generatedTitle: session.generatedTitle,
    aiVaultTitle: session.aiVaultTitle,
    customTitle: session.customTitle,
    generation: session.generation ?? 0,
  };
}

export type PlanTerminalSteps = {
  busy: (sessionId: string) => boolean;
  /** The error for a terminal whose read-only turn did not end. */
  busyMessage: () => string;
  /** The error for a terminal that a new process cannot resume. */
  cannotResumeMessage: () => string;
  stop: (sessionId: string) => Promise<unknown>;
  waitForExit: (sessionId: string) => Promise<unknown>;
  create: (input: AgentSessionCreateInput) => Promise<AgentSession>;
  forget: (sessionId: string) => Promise<unknown>;
  /** The terminals that a restart stopped and did not open again. */
  unfinished: Set<string>;
};

/**
 * Opens the CLI conversation of a read-only Plan terminal again with the
 * saved permission. The old process ends first, because two processes must
 * not write to one transcript. A terminal that cannot resume stays open.
 * The restart owns the CLI session from the stop to the new terminal, so a
 * panel that mounts in between joins it and does not resume the session.
 */
export async function restartPlanTerminal(
  session: AgentSession,
  launch: {
    lane: AgentSessionCreateLane;
    model: string;
    effort?: string;
    permissionMode: string;
    conversationId: string;
    conversationTitle: string;
    fallbackTitle: string;
  },
  steps: PlanTerminalSteps,
): Promise<AgentSession> {
  const { cliSessionId } = session;
  // Without the CLI session id, or on another lane, the restart would lose
  // the conversation.
  if (!cliSessionId || launch.lane.kind !== session.laneKind) {
    throw new Error(steps.cannotResumeMessage());
  }
  // A panel can resume the session that a failed restart stopped.
  const panelResume = cliSessionResume.running(session.agentKind, cliSessionId);
  const resumedByPanel = panelResume ? await panelResume : null;
  if (resumedByPanel?.planReadOnly) {
    return restartPlanTerminal(resumedByPanel, launch, steps);
  }
  const live = LIVE_STATUSES.includes(session.status);
  if (!resumedByPanel && live && steps.busy(session.id)) throw new Error(steps.busyMessage());
  const created = resumedByPanel ?? await cliSessionResume.run(
    session.agentKind,
    cliSessionId,
    async () => {
      if (live) {
        steps.unfinished.add(session.id);
        await steps.stop(session.id);
      }
      await steps.waitForExit(session.id);
      return steps.create({
        agentKind: session.agentKind,
        lane: launch.lane,
        cwd: session.cwd,
        projectId: session.projectId ?? undefined,
        conversationId: launch.conversationId,
        conversationTitle: launch.conversationTitle,
        model: launch.model,
        effort: launch.effort,
        mode: "terminal_embedded",
        cols: 100,
        rows: 24,
        permissionMode: launch.permissionMode,
        resumeCliSessionId: cliSessionId,
        previousSessionId: session.id,
        titleState: restartTitleState(session, launch.fallbackTitle),
      });
    },
  );
  steps.unfinished.delete(session.id);
  // The new terminal is open. A leftover row must not fail the send.
  await steps.forget(session.id).catch(() => undefined);
  return created;
}
