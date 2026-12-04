// Agent panes that still run an old account after an account switch. The
// prompt adapts Orca's Codex restart notice (stablyai/orca, MIT): each pane
// asks once, and a restart resumes the same CLI session on the active
// account. Halv restarts a pane only while the pane rests between turns.
// Rust decides which panes are stale (see src-tauri/src/wallet/launches.rs).
import { ipc } from "./ipc.ts";
import {
  walletStore,
  type WalletProvider,
  type WalletRestartBlocker,
  type WalletRestartCheck,
  type WalletStaleSession,
} from "./accountWallet.ts";
import {
  agentSessionStore,
  isResumeTranscriptMissing,
  type AgentKind,
  type AgentResumeMissing,
} from "./agentSessions.ts";
import type { TerminalSession } from "./types.ts";
import type { Translate } from "./i18n/runtime.tsx";

/**
 * "ask" waits for the user. "queued" restarts when the pane rests.
 * "restarting" runs now. "failed" shows the error and asks again.
 */
export type AccountRestartPhase = "ask" | "queued" | "restarting" | "failed";

export type AccountRestartEntry = WalletStaleSession & {
  phase: AccountRestartPhase;
  error: string | null;
};

export type AccountRestartEntries = Readonly<Record<string, AccountRestartEntry>>;

export type AccountRestartSnapshot = {
  entries: AccountRestartEntries;
};

const LIVE_AGENT_STATUSES = new Set(["starting", "running", "waiting_input"]);

/**
 * Merges the stale panes that Rust reported into the entries. A pane keeps
 * its answer while the target account stays the same. A pane that Rust no
 * longer reports goes, unless its restart runs now.
 */
export function mergeStaleSessions(
  current: AccountRestartEntries,
  stale: readonly WalletStaleSession[],
): Record<string, AccountRestartEntry> {
  const next: Record<string, AccountRestartEntry> = {};
  for (const session of stale) {
    const previous = current[session.sessionId];
    const sameTarget =
      previous !== undefined &&
      previous.provider === session.provider &&
      previous.nextAccountId === session.nextAccountId;
    next[session.sessionId] = sameTarget
      ? { ...previous, ...session }
      : { ...session, phase: "ask", error: null };
  }
  for (const [sessionId, entry] of Object.entries(current)) {
    if (!(sessionId in next) && entry.phase === "restarting") {
      next[sessionId] = entry;
    }
  }
  return next;
}

/** True while the pane prompt has a question for the user. */
export function restartAwaitsAnswer(entry: AccountRestartEntry | undefined) {
  return entry?.phase === "ask" || entry?.phase === "failed";
}

export type AccountRestartSummary = {
  // Panes that wait for an answer.
  askIds: string[];
  // Panes that restart when they rest, or restart now.
  pendingCount: number;
  // True when every pane runs an old sign-in of the same account.
  signedInAgain: boolean;
};

/**
 * True when the pane runs an old sign-in of the same account. A sign-in
 * again for an account that used an Orca folder keeps the account id and
 * gives it a new Halv folder, so the old and the new id are the same.
 */
export function isAccountSignedInAgain(
  session: Pick<WalletStaleSession, "previousAccountId" | "nextAccountId">,
) {
  return session.previousAccountId !== null && session.previousAccountId === session.nextAccountId;
}

/** The panes of one provider, for the status bar prompt. */
export function accountRestartSummary(
  entries: AccountRestartEntries,
  provider: WalletProvider,
): AccountRestartSummary {
  const askIds: string[] = [];
  let pendingCount = 0;
  let signedInAgain = true;
  for (const entry of Object.values(entries)) {
    if (entry.provider !== provider) continue;
    if (restartAwaitsAnswer(entry)) askIds.push(entry.sessionId);
    else pendingCount += 1;
    if (!isAccountSignedInAgain(entry)) signedInAgain = false;
  }
  askIds.sort();
  return {
    askIds,
    pendingCount,
    signedInAgain: signedInAgain && askIds.length + pendingCount > 0,
  };
}

/**
 * The next queued pane that this panel can restart now. A pane in a turn,
 * or a pane that waits for an approval or an answer, is busy.
 */
export function nextRestartablePane(
  entries: AccountRestartEntries,
  owned: ReadonlySet<string>,
  busy: (sessionId: string) => boolean,
): string | null {
  const queued = Object.values(entries)
    .filter(
      (entry) =>
        entry.phase === "queued" &&
        owned.has(entry.sessionId) &&
        !busy(entry.sessionId),
    )
    .map((entry) => entry.sessionId)
    .sort();
  return queued[0] ?? null;
}

/** The prompt panes whose agent session is no longer live. */
export function endedSessionIds(
  sessionIds: readonly string[],
  agents: readonly { session: { id: string; status: string } }[],
) {
  const live = new Set(
    agents
      .filter((entry) => LIVE_AGENT_STATUSES.has(entry.session.status))
      .map((entry) => entry.session.id),
  );
  return sessionIds.filter((sessionId) => !live.has(sessionId)).sort();
}

/** Waits until the terminal process of a pane is gone. */
export async function waitForTerminalExit(
  sessionId: string,
  list: () => Promise<Pick<TerminalSession, "id" | "status">[]>,
  {
    timeoutMs = 10_000,
    pollMs = 150,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    timeoutMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  for (let waited = 0; ; waited += pollMs) {
    const rows = await list();
    if (!rows.some((row) => row.id === sessionId && row.status === "running")) {
      return;
    }
    if (waited >= timeoutMs) {
      throw new Error("The old session did not stop in time.");
    }
    await sleep(pollMs);
  }
}

/** A live pane that a restart replaces. */
export type RestartablePane<Row, Saved> = {
  paneId: string;
  row: Row;
  // The saved pane state that resumes the CLI session.
  saved: Saved;
  cliSessionId: string | null;
};

export type PaneRestartSteps<Row, Saved> = {
  // The pane of the session in this panel, or null when it is gone.
  find: () => RestartablePane<Row, Saved> | null;
  // True while another resume runs in this panel.
  resumeBusy: () => boolean;
  // Checks the active account before the stop (wallet_restart_check).
  check: () => Promise<WalletRestartCheck>;
  stop: () => Promise<unknown>;
  waitForExit: (pane: RestartablePane<Row, Saved>) => Promise<void>;
  // Returns the error of a failed resume, if the panel kept it.
  resume: (row: Row, saved: Saved, resumeMissing: AgentResumeMissing) => Promise<unknown>;
  // The session that the pane shows now.
  boundSessionId: (paneId: string) => string | null;
  // Keeps the saved state on the pane, so the user can resume it by hand.
  keepForRetry: (paneId: string, saved: Saved) => void;
  forgetOld: () => Promise<void>;
  messages: {
    noCliSession: string;
    resumeFailed: string;
    // The resume after the stop found no transcript in the active account.
    resumeTranscriptMissing: string;
    // The check failed. The pane still runs on the old account.
    blocked: Record<WalletRestartBlocker, string>;
  };
};

export type PaneRestartMessages = PaneRestartSteps<unknown, unknown>["messages"];

/**
 * The errors of a pane restart. After a sign-in again of the same account,
 * there is no other account to go back to: the errors name the old and the
 * new sign-in, and say that a refused restart left the pane as it was.
 */
export function paneRestartMessages(t: Translate, signedInAgain: boolean): PaneRestartMessages {
  if (signedInAgain) {
    return {
      noCliSession: t("Halv cannot resume this session. Restart it yourself to use the new sign-in."),
      resumeFailed: t("Halv could not restart this session. Select Resume to try again."),
      resumeTranscriptMissing: t(
        "The new sign-in cannot open this conversation. Select Start fresh to start a new session on this account.",
      ),
      blocked: {
        accountFolderMissing: t(
          "The folder of the new sign-in is missing. This session stays as it is, on its old sign-in.",
        ),
        signedOut: t(
          "This account is signed out. Sign in to it, then try again. This session stays as it is, on its old sign-in.",
        ),
        transcriptMissing: t(
          "The new sign-in cannot open this conversation. This session stays as it is, on its old sign-in.",
        ),
      },
    };
  }
  return {
    noCliSession: t("Halv cannot resume this session. Restart it yourself to use the new account."),
    resumeFailed: t("Halv could not restart this session. Select Resume to try again."),
    resumeTranscriptMissing: t(
      "The new account cannot open this conversation. Switch back to the old account, then select Resume.",
    ),
    blocked: {
      accountFolderMissing: t(
        "The folder of the new account is missing. The session stays on the old account.",
      ),
      signedOut: t(
        "The new account is signed out. Sign in to it, then try again. The session stays on the old account.",
      ),
      transcriptMissing: t(
        "The new account cannot open this conversation. The session stays on the old account.",
      ),
    },
  };
}

/**
 * Restarts one agent pane on the active account: it stops the old
 * process, then resumes the same CLI session in the same pane. The new
 * launch takes the active account. "later" means that another resume runs
 * in the panel, and nothing changed.
 *
 * The check runs before the stop. When the active account has no folder,
 * no login, or no transcript of the session, the pane keeps running on the
 * old account, and the error tells the reason.
 */
export async function restartPaneOnActiveAccount<Row, Saved>(
  sessionId: string,
  steps: PaneRestartSteps<Row, Saved>,
): Promise<"done" | "later" | "gone"> {
  const found = steps.find();
  if (!found) return "gone";
  // Without the CLI session id, a restart would lose the conversation.
  if (!found.cliSessionId) throw new Error(steps.messages.noCliSession);
  if (steps.resumeBusy()) return "later";
  const check = await steps.check();
  if (check.blocker) throw new Error(steps.messages.blocked[check.blocker]);
  // The panel can change while the check runs.
  const pane = steps.find();
  if (!pane) return "gone";
  if (!pane.cliSessionId) throw new Error(steps.messages.noCliSession);
  if (steps.resumeBusy()) return "later";
  await steps.stop();
  await steps.waitForExit(pane);
  // Only a session that ran no turn may start again without a transcript.
  const failure = await steps.resume(
    pane.row,
    pane.saved,
    check.fresh ? "startFresh" : "fail",
  );
  if (steps.boundSessionId(pane.paneId) === sessionId) {
    steps.keepForRetry(pane.paneId, pane.saved);
    throw new Error(
      isResumeTranscriptMissing(failure)
        ? steps.messages.resumeTranscriptMissing
        : steps.messages.resumeFailed,
    );
  }
  await steps.forgetOld().catch(() => undefined);
  return "done";
}

/** The steps of a restart on one named account, for this pane only. */
export type AccountPaneRestartSteps<Row, Saved> = Omit<
  PaneRestartSteps<Row, Saved>,
  "check" | "resume"
> & {
  // wallet_restart_check with the target account.
  check: (accountId: string) => Promise<WalletRestartCheck>;
  resume: (
    row: Row,
    saved: Saved,
    resumeMissing: AgentResumeMissing,
    accountId: string,
  ) => Promise<unknown>;
};

/**
 * Restarts one agent pane on a named account: the same steps as
 * `restartPaneOnActiveAccount`, but the check and the resume name the
 * account. The account is for this pane only; the active account of the
 * wallet does not change. A usage limit continuation uses it (#126).
 */
export function restartPaneOnAccount<Row, Saved>(
  sessionId: string,
  accountId: string,
  steps: AccountPaneRestartSteps<Row, Saved>,
): Promise<"done" | "later" | "gone"> {
  return restartPaneOnActiveAccount(sessionId, {
    ...steps,
    check: async () => {
      const check = await steps.check(accountId);
      // A refusal already belongs to a turn. A fresh launch would lose it.
      return check.fresh ? { blocker: "transcriptMissing", fresh: false } : check;
    },
    resume: (row, saved, resumeMissing) => steps.resume(row, saved, resumeMissing, accountId),
  });
}

/** A new agent for a pane: another CLI, its account, and its first prompt. */
export type PaneRelaunchTarget = {
  agentKind: AgentKind;
  // The wallet account of the launch, for this pane only.
  accountId: string;
  initialPrompt: string;
};

export type PaneRelaunchSteps<Row, Saved> = Pick<
  PaneRestartSteps<Row, Saved>,
  "find" | "resumeBusy" | "stop" | "waitForExit" | "boundSessionId" | "keepForRetry"
> & {
  // Starts the new agent in the pane. Returns the error of a failed launch,
  // if the panel kept it.
  launch: (row: Row, saved: Saved, target: PaneRelaunchTarget) => Promise<unknown>;
  messages: { launchFailed: string };
};

/**
 * Replaces the agent of one pane: it stops only the process of the pane
 * (it types nothing into the TUI), waits for the exit, and starts the
 * target agent in the same pane and folder with its first prompt. The old
 * agent session stays saved, so the user can resume it later.
 */
export async function relaunchPaneAs<Row, Saved>(
  sessionId: string,
  target: PaneRelaunchTarget,
  steps: PaneRelaunchSteps<Row, Saved>,
): Promise<"done" | "later" | "gone"> {
  const pane = steps.find();
  if (!pane) return "gone";
  if (steps.resumeBusy()) return "later";
  await steps.stop();
  await steps.waitForExit(pane);
  await steps.launch(pane.row, pane.saved, target);
  if (steps.boundSessionId(pane.paneId) === sessionId) {
    steps.keepForRetry(pane.paneId, pane.saved);
    throw new Error(steps.messages.launchFailed);
  }
  return "done";
}

type AccountRestartDependencies = {
  list: () => Promise<WalletStaleSession[]>;
  keep: (sessionIds: string[]) => Promise<unknown>;
};

const DEFAULT_DEPENDENCIES: AccountRestartDependencies = {
  list: () => ipc.wallet.staleSessions(),
  keep: (sessionIds) => ipc.wallet.keepSessions({ sessionIds }),
};

export function createAccountRestartStore(
  dependencies: AccountRestartDependencies = DEFAULT_DEPENDENCIES,
) {
  let snapshot: AccountRestartSnapshot = { entries: {} };
  const listeners = new Set<() => void>();
  let request = 0;
  let started = false;

  const commit = (entries: Record<string, AccountRestartEntry>) => {
    if (JSON.stringify(entries) === JSON.stringify(snapshot.entries)) return;
    snapshot = { entries };
    for (const listener of listeners) listener();
  };

  const update = (
    sessionId: string,
    change: (entry: AccountRestartEntry) => AccountRestartEntry | null,
  ) => {
    const entry = snapshot.entries[sessionId];
    if (!entry) return false;
    const next = { ...snapshot.entries };
    const changed = change(entry);
    if (changed) next[sessionId] = changed;
    else delete next[sessionId];
    commit(next);
    return true;
  };

  const store = {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    /** Takes the stale list of a switch result. It is newer than a refresh in flight. */
    apply(stale: readonly WalletStaleSession[]) {
      request += 1;
      commit(mergeStaleSessions(snapshot.entries, stale));
    },
    async refresh() {
      const current = ++request;
      const stale = await dependencies.list();
      if (current === request) commit(mergeStaleSessions(snapshot.entries, stale));
    },
    /** Restarts the panes when they rest. */
    queue(sessionIds: readonly string[]) {
      const next = { ...snapshot.entries };
      for (const sessionId of sessionIds) {
        const entry = next[sessionId];
        if (restartAwaitsAnswer(entry)) {
          next[sessionId] = { ...entry!, phase: "queued", error: null };
        }
      }
      commit(next);
    },
    /** Keeps the panes on their account until the next switch. */
    keep(sessionIds: readonly string[]) {
      const next = { ...snapshot.entries };
      for (const sessionId of sessionIds) {
        if (next[sessionId]?.phase !== "restarting") delete next[sessionId];
      }
      commit(next);
      void dependencies.keep([...sessionIds]).catch(() => undefined);
    },
    /** Claims a queued pane. Only one panel restarts it. */
    begin(sessionId: string) {
      if (snapshot.entries[sessionId]?.phase !== "queued") return false;
      return update(sessionId, (entry) => ({ ...entry, phase: "restarting" }));
    },
    finish(sessionId: string) {
      update(sessionId, () => null);
    },
    fail(sessionId: string, error: string) {
      update(sessionId, (entry) => ({ ...entry, phase: "failed", error }));
    },
    /** Gives a claimed pane back to the queue. */
    requeue(sessionId: string) {
      update(sessionId, (entry) =>
        entry.phase === "restarting" ? { ...entry, phase: "queued" } : entry,
      );
    },
    /**
     * Follows the wallet: each change asks Rust again. A pane that stops or
     * closes asks Rust again too, so its prompt goes.
     */
    ensureStarted() {
      if (started) return;
      started = true;
      let walletVersion = walletStore.getSnapshot().version;
      walletStore.subscribe(() => {
        const { version } = walletStore.getSnapshot();
        if (version === walletVersion) return;
        walletVersion = version;
        void store.refresh().catch(() => undefined);
      });
      let lastGone = "";
      agentSessionStore.subscribe(() => {
        const ids = Object.keys(snapshot.entries);
        const agents = agentSessionStore.getSnapshot();
        if (ids.length === 0 || agents.loading) return;
        const gone = endedSessionIds(ids, agents.entries).join("\n");
        if (!gone || gone === lastGone) return;
        lastGone = gone;
        void store.refresh().catch(() => undefined);
      });
      if (typeof window !== "undefined") {
        window.addEventListener("focus", () => {
          void store.refresh().catch(() => undefined);
        });
      }
      void store.refresh().catch(() => undefined);
    },
  };
  return store;
}

export type AccountRestartStore = ReturnType<typeof createAccountRestartStore>;

export const accountRestartStore = createAccountRestartStore();
