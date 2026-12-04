import { useEffect, useRef } from "react";
import { autoContinueSetting, usageLimitMemory } from "./agentAutoContinue.ts";
import { walletStore } from "./accountWallet.ts";
import { ipc } from "./ipc.ts";
import { terminalActivityStore } from "./terminalActivityStore.ts";
import {
  confirmTerminalLimitTarget,
  paneRestsAtLimit,
  recordAllowsAutomatic,
  SECOND_SOURCE_WINDOW_MS,
  stopFailureAgrees,
  terminalLimitLedger,
  terminalLimitMode,
  terminalLimitStop,
  terminalLimitStore,
  terminalLimitTargets,
  TERMINAL_USAGE_LIMIT_EVENT,
  type TerminalLimitTarget,
  type TerminalUsageLimit,
} from "./terminalLimitContinue.ts";

export type TerminalLimitOutcome = "done" | "later" | "gone" | "ineligible";
const statusFor = (id: string) => terminalActivityStore.getSnapshot().agentStatuses[id];

async function waitFor(condition: () => boolean, timeoutMs: number, alive: () => boolean) {
  for (let waited = 0; alive(); waited += 250) {
    if (condition()) return true;
    if (waited >= timeoutMs) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

export function checkTerminalLimitAccount(sessionId: string, accountId: string) {
  return confirmTerminalLimitTarget(() => ipc.wallet.restartCheck({ sessionId, accountId, terminalLimit: true }));
}

export function useTerminalLimitRunner(
  paneSessionIds: Readonly<Record<string, string>>,
  continueOn: (
    paneId: string,
    limit: TerminalUsageLimit,
    target: TerminalLimitTarget,
    automatic: boolean,
    isCurrent: () => boolean,
  ) => Promise<TerminalLimitOutcome>,
  restingMessage: string,
) {
  const continueRef = useRef(continueOn);
  continueRef.current = continueOn;
  const restingRef = useRef(restingMessage);
  restingRef.current = restingMessage;
  const key = JSON.stringify(Object.entries(paneSessionIds).sort());

  useEffect(() => {
    terminalLimitStore.ensureStarted((handler) =>
      ipc.events.listen<unknown>(TERMINAL_USAGE_LIMIT_EVENT, handler),
    );
  }, []);

  useEffect(() => {
    const owned = new Map<string, string>(
      (JSON.parse(key) as [string, string][]).map(([paneId, id]) => [id, paneId]),
    );
    if (owned.size === 0) return;
    let disposed = false;
    const running = new Set<string>();
    const isCurrent = (limit: TerminalUsageLimit) =>
      !disposed && terminalLimitStore.getSnapshot().entries[limit.sessionId]?.limit === limit;

    const run = async (paneId: string, limit: TerminalUsageLimit, targets: readonly TerminalLimitTarget[], automatic: boolean) => {
      const sessionId = limit.sessionId;
      const current = () => isCurrent(limit);
      const rests = await waitFor(() => paneRestsAtLimit(statusFor(sessionId)), 10_000, current);
      if (!current()) return;
      if (!rests) {
        terminalLimitStore.update(limit, { phase: "failed", error: restingRef.current });
        return;
      }
      for (const target of targets) {
        if (!current()) return;
        try {
          const outcome = await continueRef.current(paneId, limit, target, automatic, current);
          if (outcome === "done" || outcome === "gone") {
            terminalLimitStore.dismiss(limit);
            return;
          }
          if (outcome === "later") break;
          const entry = terminalLimitStore.getSnapshot().entries[sessionId];
          terminalLimitStore.update(limit, { targets: entry?.targets.filter((item) => item.accountId !== target.accountId) ?? [] });
        } catch (cause) {
          const attempted = terminalLimitLedger.status(paneId, limit).attempted.has(target.accountId);
          terminalLimitStore.update(limit, {
            phase: "failed",
            error: cause instanceof Error ? cause.message : String(cause),
            // A stop may have completed. Use the pane's recovery actions.
            ...(attempted ? { targets: [] } : {}),
          });
          return;
        }
      }
      terminalLimitStore.update(limit, { phase: "card" });
    };

    const evaluate = async (paneId: string, limit: TerminalUsageLimit) => {
      const { sessionId } = limit;
      const ledger = terminalLimitLedger.status(paneId, limit);
      if (ledger.hidden) {
        terminalLimitStore.dismiss(limit);
        return;
      }
      const wallet = walletStore.getSnapshot().state ?? await walletStore.refresh().catch(() => null);
      if (!isCurrent(limit)) return;
      if (Date.now() < limit.resetsAt) usageLimitMemory.record(terminalLimitStop(limit), wallet);
      const candidates = ledger.available
        ? terminalLimitTargets({ limit, wallet, memory: usageLimitMemory, attempted: ledger.attempted })
        : [];
      const checks = await Promise.all(candidates.map((target) => checkTerminalLimitAccount(sessionId, target.accountId)));
      if (!isCurrent(limit)) return;
      const targets = Date.now() < limit.resetsAt ? candidates.filter((_, index) => checks[index]) : [];
      terminalLimitStore.update(limit, { paneId, targets });
      // Do not start a second automatic attempt after a reload interrupted a stop.
      if (targets.length && ledger.attempted.size === 0 && recordAllowsAutomatic(limit) && autoContinueSetting.getSnapshot().enabled) {
        const secondSource = await waitFor(
          () => stopFailureAgrees(limit, statusFor(sessionId)),
          SECOND_SOURCE_WINDOW_MS,
          () => isCurrent(limit),
        );
        if (!isCurrent(limit)) return;
        if (terminalLimitMode({ limit, secondSource, prefs: autoContinueSetting.getSnapshot() }) === "automatic") {
          terminalLimitStore.update(limit, { phase: "continuing" });
          await run(paneId, limit, targets, true);
          return;
        }
      }
      terminalLimitStore.update(limit, { phase: "card" });
    };

    const launch = (sessionId: string, work: () => Promise<void>) => {
      if (running.has(sessionId)) return;
      running.add(sessionId);
      void work().finally(() => {
        running.delete(sessionId);
        tick();
      });
    };
    const tick = () => {
      if (disposed) return;
      for (const [sessionId, entry] of Object.entries(terminalLimitStore.getSnapshot().entries)) {
        const paneId = owned.get(sessionId);
        if (paneId && entry.phase === "checking") launch(sessionId, () => evaluate(paneId, entry.limit));
      }
    };
    const unregister = terminalLimitStore.registerContinuer({
      paneId: (sessionId) => owned.get(sessionId),
      continue: async (sessionId, requested) => {
        const entry = terminalLimitStore.getSnapshot().entries[sessionId];
        const paneId = owned.get(sessionId);
        if (!paneId || !entry || (entry.phase !== "card" && entry.phase !== "failed")) return;
        const target = entry.targets.find((item) => item.accountId === requested.accountId);
        if (!target) return;
        launch(sessionId, () => {
          terminalLimitStore.update(entry.limit, { phase: "continuing", error: null });
          return run(paneId, entry.limit, [target], false);
        });
      },
    });
    const unsubscribe = terminalLimitStore.subscribe(tick);
    tick();
    return () => {
      disposed = true;
      unregister();
      unsubscribe();
      // A new owner can recheck eligibility; the ledger blocks a second stop.
      for (const sessionId of running) {
        const entry = terminalLimitStore.getSnapshot().entries[sessionId];
        if (entry?.phase === "continuing") terminalLimitStore.update(entry.limit, { phase: "checking", targets: [] });
      }
    };
  }, [key]);
}
