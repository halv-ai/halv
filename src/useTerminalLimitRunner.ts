// Runs the usage limit continuations of the panes that one terminal panel
// shows (#126). A new limit goes through three steps:
//
// 1. Halv records the limit of the account, so no pane offers that account
//    until it resets, and it lists the targets.
// 2. With the setting on, a refusal record that allows it, and at least one
//    target, Halv waits up to 10 s for a second source: the StopFailure hook
//    of the pane, or the limit text on the pane screen. With both, Halv
//    continues by itself, one attempt for each target.
// 3. Else the pane shows the card, and the user picks a target.
import { useEffect, useRef } from "react";
import { autoContinueSetting, usageLimitMemory } from "./agentAutoContinue.ts";
import { walletStore } from "./accountWallet.ts";
import { agentSessionStore, probeForAgent } from "./agentSessions.ts";
import { ipc } from "./ipc.ts";
import { terminalActivityStore } from "./terminalActivityStore.ts";
import {
  paneRestsAtLimit,
  recordAllowsAutomatic,
  screenShowsLimit,
  SECOND_SOURCE_WINDOW_MS,
  stopFailureAgrees,
  terminalLimitMode,
  terminalLimitStop,
  terminalLimitStore,
  terminalLimitTargets,
  TERMINAL_USAGE_LIMIT_EVENT,
  type TerminalLimitTarget,
} from "./terminalLimitContinue.ts";

export type TerminalLimitOutcome = "done" | "later" | "gone";

const POLL_MS = 250;
// A pane that still works after its limit gets this long to rest.
const REST_WAIT_MS = 10_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The current targets of a pane at its limit. */
export function currentTerminalLimitTargets(sessionId: string): TerminalLimitTarget[] {
  const entry = terminalLimitStore.getSnapshot().entries[sessionId];
  if (!entry) return [];
  return terminalLimitTargets({
    limit: entry.limit,
    wallet: walletStore.getSnapshot().state,
    memory: usageLimitMemory,
    attempted: terminalLimitStore.attempted(sessionId),
    codexInstalled: probeForAgent(agentSessionStore.getSnapshot().probe, "codex")?.found,
  });
}

function secondSourceAgrees(sessionId: string) {
  const entry = terminalLimitStore.getSnapshot().entries[sessionId];
  if (!entry) return false;
  return (
    stopFailureAgrees(entry.limit, terminalActivityStore.getSnapshot().agentStatuses[sessionId]) ||
    screenShowsLimit(terminalLimitStore.screenLines(sessionId))
  );
}

async function waitFor(condition: () => boolean, timeoutMs: number, alive: () => boolean) {
  for (let waited = 0; alive(); waited += POLL_MS) {
    if (condition()) return true;
    if (waited >= timeoutMs) return false;
    await sleep(POLL_MS);
  }
  return false;
}

export function useTerminalLimitRunner(
  sessionIds: readonly string[],
  continueOn: (
    sessionId: string,
    target: TerminalLimitTarget,
    automatic: boolean,
  ) => Promise<TerminalLimitOutcome>,
  restingMessage: string,
  // True while the terminal process of the pane runs.
  paneLive: (sessionId: string) => boolean,
) {
  const continueRef = useRef(continueOn);
  continueRef.current = continueOn;
  const paneLiveRef = useRef(paneLive);
  paneLiveRef.current = paneLive;
  const restingRef = useRef(restingMessage);
  restingRef.current = restingMessage;
  const key = [...new Set(sessionIds)].sort().join("\n");

  useEffect(() => {
    terminalLimitStore.ensureStarted((handler) =>
      ipc.events.listen<unknown>(TERMINAL_USAGE_LIMIT_EVENT, handler),
    );
  }, []);

  useEffect(() => {
    const owned = new Set(key ? key.split("\n") : []);
    if (owned.size === 0) return;
    let disposed = false;
    const alive = () => !disposed;
    const running = new Set<string>();

    const runOne = async (sessionId: string, target: TerminalLimitTarget, automatic: boolean) => {
      // The limit menu of the CLI counts as rest. A pane that works or
      // waits for an approval or an answer does not restart.
      const rests = await waitFor(
        () => paneRestsAtLimit(terminalActivityStore.getSnapshot().agentStatuses[sessionId]),
        REST_WAIT_MS,
        alive,
      );
      if (!rests) throw new Error(restingRef.current);
      return continueRef.current(sessionId, target, automatic);
    };

    const run = async (sessionId: string, targets: TerminalLimitTarget[], automatic: boolean) => {
      if (running.has(sessionId)) return;
      running.add(sessionId);
      terminalLimitStore.setPhase(sessionId, "continuing");
      let lastError: string | null = null;
      try {
        for (const target of targets) {
          if (disposed) return;
          try {
            const outcome = await runOne(sessionId, target, automatic);
            if (outcome === "later") {
              terminalLimitStore.setPhase(sessionId, "card");
              return;
            }
            terminalLimitStore.dismiss(sessionId);
            return;
          } catch (cause) {
            lastError = cause instanceof Error ? cause.message : String(cause);
            // The pane process stopped: the pane shows its saved card now.
            // Halv does not try another target on a stopped pane.
            if (!paneLiveRef.current(sessionId)) break;
          }
        }
        terminalLimitStore.setPhase(sessionId, "failed", lastError);
      } finally {
        running.delete(sessionId);
      }
    };

    const evaluate = async (sessionId: string) => {
      const entry = terminalLimitStore.getSnapshot().entries[sessionId];
      if (!entry || running.has(sessionId)) return;
      running.add(sessionId);
      try {
        usageLimitMemory.record(terminalLimitStop(entry.limit), walletStore.getSnapshot().state);
        const targets = currentTerminalLimitTargets(sessionId);
        const prefs = autoContinueSetting.getSnapshot();
        if (!prefs.enabled || targets.length === 0 || !recordAllowsAutomatic(entry.limit)) {
          terminalLimitStore.setPhase(sessionId, "card");
          return;
        }
        const secondSource = await waitFor(
          () => secondSourceAgrees(sessionId),
          SECOND_SOURCE_WINDOW_MS,
          alive,
        );
        if (disposed) return;
        const mode = terminalLimitMode({
          limit: entry.limit,
          prefs: autoContinueSetting.getSnapshot(),
          secondSource,
        });
        if (mode !== "automatic") {
          terminalLimitStore.setPhase(sessionId, "card");
          return;
        }
        running.delete(sessionId);
        await run(sessionId, currentTerminalLimitTargets(sessionId), true);
      } finally {
        running.delete(sessionId);
      }
    };

    const tick = () => {
      if (disposed) return;
      for (const [sessionId, entry] of Object.entries(terminalLimitStore.getSnapshot().entries)) {
        if (entry.phase === "checking" && owned.has(sessionId) && !running.has(sessionId)) {
          void evaluate(sessionId);
        }
      }
    };
    const unregister = terminalLimitStore.registerContinuer({
      owns: (sessionId) => owned.has(sessionId),
      continue: (sessionId, target) => run(sessionId, [target], false),
    });
    const unsubscribe = terminalLimitStore.subscribe(tick);
    tick();
    return () => {
      disposed = true;
      unregister();
      unsubscribe();
    };
  }, [key]);
}
