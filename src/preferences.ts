import type { AppPreferences, BriefSharing, RemoteAttentionKinds } from "./types.ts";

/**
 * The saved answer to the task brief question (ADR 0023). A missing key, a
 * damaged value, or a failed load reads `unset`, so Halv sends no brief.
 */
export function briefSharingAnswer(value: unknown): BriefSharing {
  return value === "allowed" || value === "declined" ? value : "unset";
}

/**
 * The Dot pin shows only when the user turned it on. A missing key, a missing
 * preferences object, or a failed load all read as hidden.
 */
export function dotShortcutVisible(
  preferences: Partial<Pick<AppPreferences, "showDotShortcut">> | null | undefined,
): boolean {
  return preferences?.showDotShortcut === true;
}

/**
 * The mobile notification switches. A missing preferences object, a missing
 * key, or a damaged value reads on, like the native default.
 */
export function remoteAttentionKinds(value: unknown): RemoteAttentionKinds {
  const kinds =
    typeof value === "object" && value !== null
      ? (value as Partial<Record<keyof RemoteAttentionKinds, unknown>>)
      : {};
  return {
    approvalsAndQuestions: kinds.approvalsAndQuestions !== false,
    finishedTurns: kinds.finishedTurns !== false,
    failedTurns: kinds.failedTurns !== false,
  };
}

type RemoteAttentionKindsStore = {
  get(): Promise<{ remoteAttentionKinds?: unknown }>;
  set(kinds: RemoteAttentionKinds): Promise<{ remoteAttentionKinds?: unknown }>;
};

/**
 * Saves one mobile notification switch. It reads the saved kinds again and
 * changes only `key`, so a copy loaded earlier (another window, an older
 * mount) never writes stale values over the other switches.
 */
export async function saveRemoteAttentionKind(
  store: RemoteAttentionKindsStore,
  key: keyof RemoteAttentionKinds,
  on: boolean,
): Promise<RemoteAttentionKinds> {
  const current = remoteAttentionKinds((await store.get()).remoteAttentionKinds);
  const saved = await store.set({ ...current, [key]: on });
  return remoteAttentionKinds(saved.remoteAttentionKinds);
}

export type SubagentConcurrencyParseResult =
  | { valid: true; limit: number | null }
  | { valid: false };

export function parseSubagentConcurrencyLimit(
  value: string,
): SubagentConcurrencyParseResult {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return { valid: true, limit: null };
  }

  if (!/^[1-9]\d*$/.test(trimmed)) {
    return { valid: false };
  }

  const limit = Number(trimmed);
  return Number.isSafeInteger(limit)
    ? { valid: true, limit }
    : { valid: false };
}
