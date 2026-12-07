import { useEffect, useRef } from "react";
import { autoContinueSetting, usageLimitMemory, type AutoContinuePrefs, type UsageLimitMemory } from "./agentAutoContinue.ts";
import { walletStore, type WalletState } from "./accountWallet.ts";
import type { AgentStatusEntry } from "./agentPaneStatus.ts";
import { ipc } from "./ipc.ts";
import { terminalActivityStore } from "./terminalActivityStore.ts";
import {
  confirmTerminalLimitTarget,
  limitExpired,
  paneRestsAtLimit,
  recordAllowsAutomatic,
  SECOND_SOURCE_WINDOW_MS,
  stopFailureAgrees,
  terminalLimitLedger,
  terminalLimitMode,
  terminalLimitStore,
  terminalLimitTargets,
  type createTerminalLimitLedger,
  type TerminalLimitStore,
  type TerminalLimitTarget,
  type TerminalUsageLimit,
} from "./terminalLimitContinue.ts";

export type TerminalLimitOutcome = "done" | "later" | "gone" | "ineligible";
type ContinueOn = (
  paneId: string,
  limit: TerminalUsageLimit,
  target: TerminalLimitTarget,
  automatic: boolean,
  isCurrent: () => boolean,
) => Promise<TerminalLimitOutcome>;

type RunnerOptions = {
  store: TerminalLimitStore;
  ledger: ReturnType<typeof createTerminalLimitLedger>;
  memory: UsageLimitMemory;
  wallet: () => Promise<WalletState | null>;
  check: (sessionId: string, accountId: string) => Promise<boolean>;
  prefs: () => AutoContinuePrefs;
  statusFor: (sessionId: string) => Pick<AgentStatusEntry, "status" | "reason" | "stopFailure"> | undefined;
  restingMessage: () => string;
  continueOn: ContinueOn;
  now?: () => number;
};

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

/** Runs checks only for panes that this panel owns. The store owns refusals. */
export function startTerminalLimitRunner(owned: ReadonlyMap<string, string>, {
  store, ledger, memory, wallet, check, prefs, statusFor, restingMessage, continueOn, now = Date.now,
}: RunnerOptions) {
  let disposed = false;
  const running = new Map<string, TerminalUsageLimit>();
  const entryFor = (limit: TerminalUsageLimit) => {
    const entry = store.getSnapshot().entries[limit.sessionId];
    return !disposed && entry?.limit === limit ? entry : undefined;
  };
  const isCurrent = (limit: TerminalUsageLimit) => entryFor(limit) !== undefined;
  const mayAuto = (paneId: string, limit: TerminalUsageLimit) => {
    if (entryFor(limit)?.automaticAllowed !== true || !prefs().enabled || limitExpired(limit, now())) return false;
    const saved = ledger.status(paneId, limit);
    return saved.available && !saved.hidden && saved.attempted.size === 0;
  };

  const run = async (paneId: string, limit: TerminalUsageLimit, targets: readonly TerminalLimitTarget[], automatic: boolean) => {
    const { sessionId } = limit;
    const canRun = () => isCurrent(limit) && !limitExpired(limit, now()) && (!automatic || mayAuto(paneId, limit));
    const rests = await waitFor(() => paneRestsAtLimit(statusFor(sessionId)), 10_000, canRun);
    if (!isCurrent(limit)) return;
    if (!canRun()) {
      store.update(limit, { phase: "card", ...(limitExpired(limit, now()) ? { targets: [] } : {}) });
      return;
    }
    if (!rests) {
      store.update(limit, { phase: "failed", error: restingMessage() });
      return;
    }
    for (const target of targets) {
      if (!canRun()) break;
      const eligible = () => canRun() && entryFor(limit)?.targets.some((item) => item.accountId === target.accountId) === true &&
        !memory.isLimited("claude", target.accountId, target.email, now());
      if (!eligible()) continue;
      try {
        const outcome = await continueOn(paneId, limit, target, automatic, eligible);
        if (!isCurrent(limit)) return;
        if (outcome === "done" || (outcome === "gone" && eligible())) {
          store.dismiss(limit);
          return;
        }
        if (outcome === "later" || outcome === "gone") break;
        store.update(limit, { targets: entryFor(limit)?.targets.filter((item) => item.accountId !== target.accountId) ?? [] });
      } catch (cause) {
        const attempted = ledger.status(paneId, limit).attempted.has(target.accountId);
        store.update(limit, {
          phase: "failed",
          error: cause instanceof Error ? cause.message : String(cause),
          // A stop may have completed. Use the pane's recovery actions.
          ...(attempted ? { targets: [] } : {}),
        });
        return;
      }
    }
    store.update(limit, { phase: "card" });
  };

  const evaluate = async (paneId: string, limit: TerminalUsageLimit) => {
    const { sessionId } = limit;
    if (ledger.status(paneId, limit).hidden) {
      store.dismiss(limit);
      return;
    }
    // A Codex refusal is notice-only, before any wallet read or preflight.
    if (limit.agentKind === "codex") {
      store.update(limit, { paneId, phase: "card", targets: [] });
      return;
    }
    const state = await wallet();
    if (!isCurrent(limit)) return;
    const saved = ledger.status(paneId, limit);
    const manualRecovery = limit.manualResumeAvailable && !saved.manualResumeClaimed;
    const candidates = saved.available && (manualRecovery || (saved.attempted.size === 0 && !limit.restartAttempted))
      ? terminalLimitTargets({ limit, wallet: state, memory, now: now() })
      : [];
    const checks = await Promise.all(candidates.map((target) => check(sessionId, target.accountId)));
    if (!isCurrent(limit)) return;
    const targets = !limitExpired(limit, now()) ? candidates.filter((target, index) =>
      checks[index] && !memory.isLimited("claude", target.accountId, target.email, now())) : [];
    store.update(limit, { paneId, targets });
    if (targets.length && recordAllowsAutomatic(limit) && mayAuto(paneId, limit)) {
      const agrees = await waitFor(
        () => stopFailureAgrees(limit, statusFor(sessionId)),
        SECOND_SOURCE_WINDOW_MS,
        () => mayAuto(paneId, limit),
      );
      if (!isCurrent(limit)) return;
      const available = entryFor(limit)?.targets ?? [];
      if (available.length && mayAuto(paneId, limit) && terminalLimitMode({ limit, secondSource: agrees, prefs: prefs() }) === "automatic") {
        store.update(limit, { phase: "continuing" });
        await run(paneId, limit, available, true);
        return;
      }
    }
    store.update(limit, { phase: "card", ...(limitExpired(limit, now()) ? { targets: [] } : {}) });
  };

  const launch = (limit: TerminalUsageLimit, work: () => Promise<void>) => {
    const { sessionId } = limit;
    if (running.get(sessionId) === limit) return;
    running.set(sessionId, limit);
    void work().catch((cause) => {
      if (isCurrent(limit)) store.update(limit, { phase: "failed", error: String(cause) });
    }).finally(() => {
      if (running.get(sessionId) === limit) running.delete(sessionId);
      tick();
    });
  };
  const tick = () => {
    if (disposed) return;
    for (const [sessionId, entry] of Object.entries(store.getSnapshot().entries)) {
      const paneId = owned.get(sessionId);
      if (paneId && entry.phase === "checking") launch(entry.limit, () => evaluate(paneId, entry.limit));
    }
  };
  const unregister = store.registerContinuer({
    paneId: (sessionId) => owned.get(sessionId),
    continue: async (sessionId, requested) => {
      const entry = store.getSnapshot().entries[sessionId];
      const paneId = owned.get(sessionId);
      if (!paneId || entry?.limit.agentKind !== "claude" || (entry.phase !== "card" && entry.phase !== "failed")) return;
      const target = entry.targets.find((item) => item.accountId === requested.accountId);
      if (!target) return;
      launch(entry.limit, () => {
        store.update(entry.limit, { phase: "continuing", error: null });
        return run(paneId, entry.limit, [target], false);
      });
    },
  });
  const unsubscribe = store.subscribe(tick);
  tick();
  return () => {
    disposed = true;
    unregister();
    unsubscribe();
    // A new owner can recheck eligibility. The durable claim prevents another automatic stop.
    for (const [id, limit] of running) {
      if (store.getSnapshot().entries[id]?.phase === "continuing") {
        store.update(limit, { phase: "checking", targets: [] });
      }
    }
  };
}

export function useTerminalLimitRunner(
  paneSessionIds: Readonly<Record<string, string>>,
  continueOn: ContinueOn,
  restingMessage: string,
) {
  const continueRef = useRef(continueOn);
  continueRef.current = continueOn;
  const restingRef = useRef(restingMessage);
  restingRef.current = restingMessage;
  const key = JSON.stringify(Object.entries(paneSessionIds).sort());

  useEffect(() => {
    const owned = new Map<string, string>(
      (JSON.parse(key) as [string, string][]).map(([paneId, id]) => [id, paneId]),
    );
    if (!owned.size) return;
    return startTerminalLimitRunner(owned, {
      store: terminalLimitStore,
      ledger: terminalLimitLedger,
      memory: usageLimitMemory,
      wallet: async () => {
        const snapshot = walletStore.getSnapshot();
        return snapshot.loaded ? snapshot.state : walletStore.refresh().catch(() => null);
      },
      check: checkTerminalLimitAccount,
      prefs: autoContinueSetting.getSnapshot,
      statusFor: (id) => terminalActivityStore.getSnapshot().agentStatuses[id],
      restingMessage: () => restingRef.current,
      continueOn: (...args) => continueRef.current(...args),
    });
  }, [key]);
}
