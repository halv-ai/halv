import type { ImportableSession, ImportableSessionList } from "./ipc.ts";

/**
 * Import sessions (#834): the Claude Code and Codex sessions that a project
 * ran outside Halv. Resume opens the CLI in a terminal tab of the agent.
 */

export type ImportAgentFilter = "all" | ImportableSession["agentKind"];

export const IMPORT_AGENT_LABELS: Record<ImportableSession["agentKind"], string> = {
  claude: "Claude Code",
  codex: "Codex",
};

/** The sessions shown for an agent filter and a search, newest first. */
export function filterImportableSessions(
  sessions: readonly ImportableSession[],
  agent: ImportAgentFilter,
  query: string,
): ImportableSession[] {
  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return sessions.filter((session) => {
    if (agent !== "all" && session.agentKind !== agent) return false;
    if (words.length === 0) return true;
    const text = `${session.title ?? ""} ${session.cliSessionId}`.toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** A first visit offers the list only when it holds a session Halv does
 *  not run yet. */
export function importSessionsWorthOffering(list: Pick<ImportableSessionList, "sessions">): boolean {
  return list.sessions.some((session) => session.openConversationId === null);
}

/** Only a subscription lane launches with a chosen account. An API key or
 *  custom lane resumes with the account of the lane. */
export function resumeAccountId(
  session: Pick<ImportableSession, "accountId">,
  lane: { kind: string },
): string | undefined {
  if (!session.accountId) return undefined;
  return lane.kind === "claudeSubscription" || lane.kind === "codexChatGpt"
    ? session.accountId
    : undefined;
}

export const IMPORT_SESSIONS_OFFERED_KEY = "halv.importSessions.offered.v1";

export type OfferedStorage = Pick<Storage, "getItem" | "setItem">;

export function readOfferedProjects(storage: OfferedStorage | null): Set<number> {
  try {
    const raw = storage?.getItem(IMPORT_SESSIONS_OFFERED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is number => Number.isInteger(id)) : []);
  } catch {
    return new Set();
  }
}

export function projectOffered(storage: OfferedStorage | null, projectId: number): boolean {
  return readOfferedProjects(storage).has(projectId);
}

/** Records the offer. False when the project had it already. */
export function markProjectOffered(storage: OfferedStorage | null, projectId: number): boolean {
  const offered = readOfferedProjects(storage);
  if (offered.has(projectId)) return false;
  offered.add(projectId);
  try {
    storage?.setItem(IMPORT_SESSIONS_OFFERED_KEY, JSON.stringify([...offered]));
  } catch {
    // A full or blocked storage only offers the list again.
  }
  return true;
}

export function browserOfferedStorage(): OfferedStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
