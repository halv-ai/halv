import { handoffTargets, stoppedAccountEmail, SYSTEM_ACCOUNT_ID, type HandoffTargets, type TurnStop } from "./agentHandoff.ts";
import type { WalletState } from "./accountWallet.ts";
import type { ChatModel } from "./types.ts";

export const AUTO_CONTINUE_STORAGE_KEY = "halv.agent-auto-continue.v1";
const LIMIT_RESETS_STORAGE_KEY = "halv.agent-limit-resets.v1";
const browserStorage = () => typeof window === "undefined" ? null : window.localStorage;
export type AutoContinuePrefs = Readonly<{ enabled: boolean; offered: boolean }>;
type PrefStorage = Pick<Storage, "getItem" | "setItem">;

export function createAutoContinueSetting(
  storage: () => PrefStorage | null = browserStorage,
  onEnabled?: (enabled: boolean) => void,
) {
  const listeners = new Set<() => void>();
  let snapshot: AutoContinuePrefs | undefined;
  const getSnapshot = () => {
    if (snapshot) return snapshot;
    try {
      const raw = JSON.parse(storage()?.getItem(AUTO_CONTINUE_STORAGE_KEY) ?? "null");
      snapshot = { enabled: raw?.enabled === true, offered: raw?.offered === true };
    } catch {
      snapshot = { enabled: false, offered: false };
    }
    return snapshot;
  };
  const save = (next: AutoContinuePrefs) => {
    snapshot = next;
    try { storage()?.setItem(AUTO_CONTINUE_STORAGE_KEY, JSON.stringify(next)); } catch { /* This app session only. */ }
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setEnabled(enabled: boolean) {
      onEnabled?.(enabled);
      save({ ...getSnapshot(), enabled });
    },
    claimOffer() {
      const current = getSnapshot();
      if (current.enabled || current.offered) return false;
      save({ ...current, offered: true });
      return true;
    },
  };
}

let writeNativeOptIn: ((enabled: boolean) => Promise<unknown>) | undefined;
let pendingOptIn: Promise<unknown> = Promise.resolve();
let nativeOptIn = false;
let optInRevision = 0;

function publishOptIn(enabled: boolean) {
  const revision = ++optInRevision;
  nativeOptIn = false;
  const write = writeNativeOptIn;
  if (!write) return;
  pendingOptIn = pendingOptIn.then(() => write(enabled)).then(() => {
    if (revision === optInRevision) nativeOptIn = enabled;
  }, () => undefined);
}

export const autoContinueSetting = createAutoContinueSetting(browserStorage, publishOptIn);

/** The native commit reads its own copy, not the launch request's opt-in. */
export function connectTerminalAutoContinue(write: (enabled: boolean) => Promise<unknown>) {
  writeNativeOptIn = write;
  publishOptIn(autoContinueSetting.getSnapshot().enabled);
}

export async function terminalAutoContinueEnabled() {
  await pendingOptIn;
  return nativeOptIn && autoContinueSetting.getSnapshot().enabled;
}
export type SubscriptionProvider = "claude" | "codex";
export type ContinueTarget = HandoffTargets["claudeAccounts"][number] | HandoffTargets["codex"];
export const targetProvider = (target: ContinueTarget): SubscriptionProvider => target.kind === "claudeAccount" ? "claude" : "codex";
export const routeKey = (agent: SubscriptionProvider, id: string | null) => `${agent}:${id ?? SYSTEM_ACCOUNT_ID}`;
const normalizedEmail = (email: string | null) => email?.trim().toLowerCase() || null;

export function subscriptionStop(stop: TurnStop): stop is TurnStop & { agentKind: SubscriptionProvider } {
  return stop.reason === "usageLimit" && ((stop.agentKind === "claude" && stop.laneKind === "claudeSubscription") || (stop.agentKind === "codex" && stop.laneKind === "codexChatGpt"));
}

export function mayReplay(stop: TurnStop) {
  return subscriptionStop(stop) && (stop.progress === "none" || stop.progress === "partialText");
}

type PreSubmitRejection = Readonly<{ code: "preSubmitRejected"; message: string }>;

export function parsePreSubmitRejection(error: unknown): PreSubmitRejection | null {
  if (typeof error !== "object" || error === null ||
      !("code" in error) || error.code !== "preSubmitRejected" ||
      !("message" in error) || typeof error.message !== "string") return null;
  return { code: error.code, message: error.message };
}

export type HandoffOutcome = {
  sent: boolean;
  failed: boolean;
  stop?: TurnStop;
  preSubmitRejection?: PreSubmitRejection;
  cancelled?: boolean;
  observedProgress?: boolean;
};

/** Keep the source on pre-submit rejection. Only a new usage-limit stop can replace it. */
export function nextAutomaticStop(source: TurnStop, outcome?: HandoffOutcome): TurnStop | null {
  if (!outcome?.sent || !outcome.failed || outcome.cancelled) return null;
  if (outcome.preSubmitRejection) {
    return !outcome.stop && !outcome.observedProgress ? source : null;
  }
  const stop = outcome.stop;
  return stop && stop !== source && mayReplay(stop) ? stop : null;
}

export function mayOffer(stop: TurnStop, prefs: AutoContinuePrefs, targets: readonly unknown[]) {
  return subscriptionStop(stop) && stop.agentKind === "claude" && !prefs.enabled && !prefs.offered && targets.length > 0;
}

type LimitedRoute = { agent: SubscriptionProvider; id: string | null; email: string | null; resetsAt?: number };
export class UsageLimitMemory {
  private readonly records = new Map<string, LimitedRoute>();

  private readonly storage: (() => PrefStorage | null) | undefined;

  constructor(storage?: () => PrefStorage | null, now = Date.now()) {
    this.storage = storage;
    try {
      const records: unknown = JSON.parse(storage?.()?.getItem(LIMIT_RESETS_STORAGE_KEY) ?? "null");
      if (!Array.isArray(records)) return;
      for (const entry of records) {
        if ((entry?.agent === "claude" || entry?.agent === "codex") && (entry.id === null || typeof entry.id === "string") &&
            typeof entry.resetsAt === "number" && entry.resetsAt > now && entry.resetsAt <= 8.64e15) {
          this.records.set(routeKey(entry.agent, entry.id), { agent: entry.agent, id: entry.id, email: null, resetsAt: entry.resetsAt });
        }
      }
    } catch { /* Storage is unavailable. Keep session memory only. */ }
  }

  private save(now: number) {
    try {
      this.storage?.()?.setItem(LIMIT_RESETS_STORAGE_KEY, JSON.stringify(this.active(now)
        .filter(({ resetsAt }) => resetsAt !== undefined)
        .map(({ agent, id, resetsAt }) => ({ agent, id, resetsAt }))));
    } catch { /* Storage is unavailable. Keep session memory only. */ }
  }

  record(stop: TurnStop, wallet: WalletState | null, now = Date.now()) {
    if (!subscriptionStop(stop)) return;
    const key = routeKey(stop.agentKind, stop.accountId);
    const existing = this.records.get(key);
    const resetsAt = stop.resetsAt !== undefined && stop.resetsAt > now && stop.resetsAt <= 8.64e15
      ? stop.resetsAt : existing?.resetsAt && existing.resetsAt > now ? existing.resetsAt : undefined;
    this.records.set(key, { agent: stop.agentKind, id: stop.accountId, email: stoppedAccountEmail(stop, wallet) ?? existing?.email ?? null, resetsAt });
    this.save(now);
  }

  active(now = Date.now()) {
    return [...this.records.values()].filter((record) => record.resetsAt === undefined || record.resetsAt > now);
  }

  isLimited(agent: SubscriptionProvider, id: string | null, email: string | null, now = Date.now()) {
    const normalized = normalizedEmail(email);
    return this.active(now).some((record) => record.agent === agent && (routeKey(agent, record.id) === routeKey(agent, id) || (normalized !== null && normalizedEmail(record.email) === normalized)));
  }

  retry(stop: TurnStop, wallet: WalletState | null, now = Date.now()) {
    if (!subscriptionStop(stop)) return;
    const email = normalizedEmail(stoppedAccountEmail(stop, wallet));
    for (const [key, record] of this.records) {
      if (record.agent === stop.agentKind && (record.resetsAt === undefined || record.resetsAt <= now) &&
          (key === routeKey(stop.agentKind, stop.accountId) || (email && normalizedEmail(record.email) === email))) this.records.delete(key);
    }
  }
}

export const usageLimitMemory = new UsageLimitMemory(browserStorage);

type TargetModel = Pick<ChatModel, "id" | "label" | "agentBackend" | "agentSessionModel">;

/** Resolve subscription routes in wallet order. The same list serves replay and new chats. */
export function automaticTargets(stop: TurnStop, wallet: WalletState | null, models: readonly TargetModel[], memory: UsageLimitMemory, attempted: ReadonlySet<string> = new Set(), now = Date.now()): ContinueTarget[] {
  if (!wallet || !subscriptionStop(stop)) return [];
  const candidates = handoffTargets({ stop, wallet, models, includeCodexStops: true, allClaudeAccounts: true });
  if (!candidates) return [];
  const ordered: ContinueTarget[] = [...candidates.claudeAccounts, ...(candidates.codex.blocker === null ? [candidates.codex] : [])];
  return ordered.filter((target) => {
    const provider = targetProvider(target);
    const key = routeKey(provider, target.accountId);
    return key !== routeKey(stop.agentKind, stop.accountId) && !attempted.has(key) && !memory.isLimited(provider, target.accountId, target.email, now);
  });
}
