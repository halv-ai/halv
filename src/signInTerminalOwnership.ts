import type { TerminalSession } from "./types.ts";

const STORAGE_KEY = "halv.panel-login-terminals.v1";

function readRecordedLogins(): Map<string, string> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(saved)) {
      return new Map(saved.filter((entry): entry is [string, string] =>
        Array.isArray(entry) && entry.length === 2 &&
        typeof entry[0] === "string" && typeof entry[1] === "string",
      ));
    }
  } catch {
    // Sign-in still works when storage is unavailable.
  }
  return new Map();
}

const recorded = readRecordedLogins();
const previousWindow = new Map(recorded);
// Keep IDs of forgotten logins in memory too. A late list or focus event
// must not bring them back as ordinary shells.
const privateIds = new Set(recorded.keys());
const pending = new Map<Promise<unknown>, string>();

export function isPanelLoginTerminal(id: string) {
  return privateIds.has(id);
}

function writeRecordedLogins() {
  try {
    if (recorded.size) {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...recorded]));
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // The IDs still keep the logins private in this window.
  }
}

export async function launchPanelLogin<T>(
  agentKind: string,
  launch: () => Promise<T>,
  sessionId: (result: T) => string,
): Promise<T> {
  // This is the backend's projectName, not the editable terminal title.
  const name = `${agentKind} login`;
  const request = launch().then((result) => {
    const id = sessionId(result);
    privateIds.add(id);
    recorded.set(id, name);
    writeRecordedLogins();
    return result;
  });
  pending.set(request, name);
  try {
    return await request;
  } finally {
    pending.delete(request);
  }
}

function matchesLoginSpawn(row: TerminalSession, name: string) {
  return row.projectName === name && row.projectId == null &&
    !row.conversationId && !row.shellTabId && !row.agentKind && !row.continuedFrom;
}

// CLI output may publish a list before the launch IPC returns its ID. Wait
// only for launches that can own a row in this list. Never hide by name.
export async function resolvePanelLoginIds(rows: TerminalSession[]) {
  await Promise.allSettled([...pending].filter(([, name]) =>
    rows.some((row) => !isPanelLoginTerminal(row.id) && matchesLoginSpawn(row, name)),
  ).map(([request]) => request));
}

export function removeRecordedPanelLogin(id: string) {
  if (recorded.delete(id)) writeRecordedLogins();
}

// The supervisor can keep a login across app quit. Only clean up IDs that
// this app recorded before startup, and check their native ownership again.
export async function clearPreviousPanelLogins(
  rows: TerminalSession[],
  dismiss: (id: string) => Promise<void>,
) {
  const prior = [...previousWindow];
  if (!prior.length) return false;
  previousWindow.clear();
  await Promise.all(prior.map(async ([id, name]) => {
    const row = rows.find((item) => item.id === id);
    if (row && matchesLoginSpawn(row, name)) {
      await dismiss(id);
    } else {
      if (row) privateIds.delete(id);
      removeRecordedPanelLogin(id);
    }
  }));
  return true;
}
