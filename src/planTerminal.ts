import type {
  WalletRestartBlocker,
  WalletRestartCheck,
  WalletStaleSession,
} from "./accountWallet.ts";
import type {
  AgentKind,
  AgentResumeMissing,
  AgentSession,
  AgentSessionCreateInput,
  AgentSessionCreateLane,
  AgentSessionEntry,
  AgentSessionTitleState,
} from "./agentSessions.ts";
import { cliSessionResume } from "./cliSessionResume.ts";
import { terminalReplacement } from "./terminalReplacement.ts";
import { isTerminalExitTimeout } from "./terminalStopping.ts";

const LIVE_STATUSES = ["starting", "running", "waiting_input"];

const forgetting = new Map<string, Promise<unknown>>();

/** Shares one forget between the sends that wait for it, so their texts keep their order. */
function forgetOnce(sessionId: string, forget: PlanTerminalSteps["forget"]) {
  const running = forgetting.get(sessionId) ??
    forget(sessionId).catch(() => undefined).finally(() => forgetting.delete(sessionId));
  forgetting.set(sessionId, running);
  return running;
}

/** How the new process resumes. Without `accountId` it uses the active account. */
type ResumePlan = {
  resumeMissing?: AgentResumeMissing;
  accountId?: string;
  /** The permission of the pin that the new process gets from Rust. */
  pinnedPermission?: string;
};

/**
 * The terminals that a restart stopped and did not open again, with the
 * answer of the check before the stop. The next send resumes with it.
 */
export type UnfinishedPlanRestarts = Map<string, ResumePlan>;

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
  unfinished: Pick<UnfinishedPlanRestarts, "has">,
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

/** The names that `canonical_permission_mode` in Rust reads as one permission. */
function canonicalPermission(mode: string) {
  if (mode === "" || mode === "default") return "ask";
  return mode === "on-failure" ? "on_failure" : mode;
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
  /** The error for a permission that is not the one of the pinned terminal. */
  permissionChangedMessage: () => string;
  /** wallet_restart_check. Without an account, the target is the active one. */
  check: (sessionId: string, accountId?: string) => Promise<WalletRestartCheck>;
  /** The account that Rust pins the terminal to, from the current session list. */
  pinnedAccount: (sessionId: string) => Promise<string | undefined>;
  /** True when the user already selected Restart for this account switch. */
  restartChosen: (session: WalletStaleSession) => boolean;
  /** The error for a terminal whose account switch has no answer yet. */
  chooseAccountMessage: () => string;
  /** The error for an account that cannot resume the terminal. */
  blockedMessage: (blocker: WalletRestartBlocker) => string;
  stop: (sessionId: string) => Promise<unknown>;
  /** Waits until the terminal and its agent session ended. The stop can fail before that. */
  waitForExit: (sessionId: string) => Promise<unknown>;
  create: (input: AgentSessionCreateInput) => Promise<AgentSession>;
  forget: (sessionId: string) => Promise<unknown>;
  unfinished: UnfinishedPlanRestarts;
};

function usesWalletAccount({ agentKind, laneKind }: AgentSession) {
  return (
    (agentKind === "claude" && laneKind === "claudeSubscription") ||
    (agentKind === "codex" && laneKind === "codexChatGpt")
  );
}

/**
 * Checks the account of a pinned Claude terminal. Rust gives the new process
 * the same pin. It never starts a pinned terminal without its transcript, so
 * a session that ran no turn cannot restart.
 */
async function pinnedPlanResume(
  sessionId: string,
  accountId: string | undefined,
  steps: PlanTerminalSteps,
): Promise<ResumePlan> {
  if (!accountId) throw new Error(steps.cannotResumeMessage());
  const check = await steps.check(sessionId, accountId);
  const blocker = check.blocker ?? (check.fresh ? "transcriptMissing" : null);
  if (blocker) throw new Error(steps.blockedMessage(blocker));
  return { pinnedPermission: check.pinnedPermissionMode };
}

/**
 * Checks the account of the new process while the old one still runs. A
 * terminal that the user kept on its account stays on that account. A send
 * never answers an account switch for the user.
 */
async function planResume(session: AgentSession, steps: PlanTerminalSteps): Promise<ResumePlan> {
  if (!usesWalletAccount(session)) return {};
  if (session.pinnedAccountId) return pinnedPlanResume(session.id, session.pinnedAccountId, steps);
  let check = await steps.check(session.id).catch((cause: unknown) => {
    if (String(cause).replace(/^Error: /, "") === "claude_pane_has_pinned_account") return null;
    throw cause;
  });
  // The session of the caller can be older than the pin.
  if (!check) return pinnedPlanResume(session.id, await steps.pinnedAccount(session.id), steps);
  // Before the blockers: they are about the active account, and the user can
  // still keep the old one.
  if (check.unansweredSwitch && !steps.restartChosen(check.unansweredSwitch)) {
    throw new Error(steps.chooseAccountMessage());
  }
  const accountId = check.keptAccountId;
  if (accountId) check = await steps.check(session.id, accountId);
  if (check.blocker) throw new Error(steps.blockedMessage(check.blocker));
  return {
    resumeMissing: check.fresh ? "startFresh" : "fail",
    ...(accountId ? { accountId } : {}),
    pinnedPermission: check.pinnedPermissionMode,
  };
}

/**
 * Opens the CLI conversation of a read-only Plan terminal again with the
 * saved permission. The old process ends first, because two processes must
 * not write to one transcript. A terminal that cannot resume stays open.
 * The restart owns the CLI session from the check to the new terminal, so a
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
  const live = LIVE_STATUSES.includes(session.status);
  const refuseBusy = () => {
    if (live && steps.busy(session.id)) throw new Error(steps.busyMessage());
  };
  // Rust opens a pinned terminal read-only when the permission is not the
  // pinned one, and it does not tell the caller. The message would be lost.
  const refuseOtherPermission = (pinned: string | undefined) => {
    const requested = canonicalPermission(launch.permissionMode);
    if (pinned === undefined || requested === "read_only") return;
    if (canonicalPermission(pinned) !== requested) throw new Error(steps.permissionChangedMessage());
  };
  // The permission can change again after a restart that did not finish.
  if (!live) refuseOtherPermission(steps.unfinished.get(session.id)?.pinnedPermission);
  if (!resumedByPanel) refuseBusy();
  const open = (plan: ResumePlan | undefined) => steps.create({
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
    resumeMissing: plan?.resumeMissing,
    accountId: plan?.accountId,
    previousSessionId: session.id,
    titleState: restartTitleState(session, launch.fallbackTitle),
  });
  const replace = () => cliSessionResume.run(
    session.agentKind,
    cliSessionId,
    async () => {
      let plan = steps.unfinished.get(session.id);
      if (live) {
        plan = await planResume(session, steps);
        refuseOtherPermission(plan.pinnedPermission);
        // A turn can start while the check runs.
        refuseBusy();
        steps.unfinished.set(session.id, plan);
      }
      terminalReplacement.begin(session.id, {
        agentKind: session.agentKind,
        conversationId: launch.conversationId,
      });
      if (live) {
        try {
          await steps.stop(session.id);
        } catch (cause) {
          // The process has the signal and can still save its work.
          if (!isTerminalExitTimeout(cause)) {
            terminalReplacement.cancel(session.id);
            throw cause;
          }
        }
      }
      try {
        await steps.waitForExit(session.id);
        const opened = await open(plan);
        terminalReplacement.finish(session.id, opened.id);
        return opened;
      } catch (cause) {
        terminalReplacement.fail(session.id);
        throw cause;
      }
    },
  );
  const created = resumedByPanel?.planReadOnly
    ? await restartPlanTerminal(resumedByPanel, launch, steps)
    : resumedByPanel ?? await replace();
  steps.unfinished.delete(session.id);
  // The new terminal is open. A leftover row must not fail the send.
  await forgetOnce(session.id, steps.forget);
  return created;
}
