// The remote off switch of the feature flags. An installed desktop app cannot
// go back to an earlier version, so a manifest in the halv-ai/halv releases can
// turn a flag off for everyone. Rust downloads it over HTTPS
// (src-tauri/src/feature_flags.rs) and this module validates it.
//
// The manifest can only turn a flag off. It never turns on a flag that the
// viewer did not turn on in Labs. The last valid manifest stays in
// localStorage, so the off switch also applies offline and in every window.

import {
  FEATURE_FLAG_NAMES,
  REMOTE_FLAGS_STORAGE_KEY,
  NO_REMOTE_FLAGS,
  isFeatureFlagName,
  newerRemoteFlagState,
  readRemoteFlagState,
  type FeatureFlagName,
  type RemoteFlagState,
} from "./featureFlags.ts";

export const REMOTE_FLAGS_SCHEMA = 1;
export const REMOTE_FLAGS_MAX_BYTES = 16 * 1024;
// With a check every 2 minutes and a 10 second download limit, a change
// reaches every open app in less than 5 minutes.
export const REMOTE_FLAGS_POLL_MS = 120_000;
export const REMOTE_FLAGS_POLL_JITTER_MS = 15_000;
// Another window that checked less than this long ago makes a check
// unnecessary.
export const REMOTE_FLAGS_SHARED_CHECK_MS = 60_000;

export type RemoteManifestResult =
  | { readonly ok: true; readonly revision: number; readonly off: readonly FeatureFlagName[] }
  | { readonly ok: false; readonly reason: string };

const MANIFEST_KEYS = new Set(["schema", "revision", "flags"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function byteLength(text: string) {
  return new TextEncoder().encode(text).length;
}

/**
 * Reads `{"schema":1,"revision":3,"flags":{"agentChat":false}}`. A false value
 * turns the flag off. A true value removes the remote off. A flag name that
 * this version of the app does not know is ignored, so a newer manifest still
 * works in an older app. Any other shape refuses the whole manifest.
 */
export function parseRemoteManifest(text: string): RemoteManifestResult {
  if (byteLength(text) > REMOTE_FLAGS_MAX_BYTES) {
    return { ok: false, reason: `the manifest is larger than ${REMOTE_FLAGS_MAX_BYTES} bytes` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "the manifest is not JSON" };
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: "the manifest is not an object" };
  for (const key of Object.keys(parsed)) {
    if (!MANIFEST_KEYS.has(key)) return { ok: false, reason: `unknown manifest key ${key}` };
  }
  if (parsed.schema !== REMOTE_FLAGS_SCHEMA) {
    return { ok: false, reason: `schema must be ${REMOTE_FLAGS_SCHEMA}` };
  }
  const revision = parsed.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    return { ok: false, reason: "revision must be a positive integer" };
  }
  if (!isPlainObject(parsed.flags)) return { ok: false, reason: "flags must be an object" };
  const off = new Set<FeatureFlagName>();
  for (const [name, value] of Object.entries(parsed.flags)) {
    if (typeof value !== "boolean") {
      return { ok: false, reason: `the value of ${name} must be true or false` };
    }
    if (value === false && isFeatureFlagName(name)) off.add(name);
  }
  return {
    ok: true,
    revision,
    off: FEATURE_FLAG_NAMES.filter((name) => off.has(name)),
  };
}

type RemoteStorage = Pick<Storage, "getItem" | "setItem">;

function writeRemoteFlagState(storage: RemoteStorage | null, state: RemoteFlagState) {
  if (!storage) return;
  try {
    storage.setItem(REMOTE_FLAGS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // The state still applies in this window.
  }
}

/**
 * Applies a downloaded manifest to the stored state. A manifest with a lower
 * revision than the stored one is an old copy, from a cache or from a check
 * that finished late, so the stored state stays.
 */
export function nextRemoteFlagState(
  current: RemoteFlagState,
  manifest: RemoteManifestResult,
  now: number,
): RemoteFlagState {
  if (!manifest.ok) return current;
  if (manifest.revision < current.revision) {
    return Object.freeze({ ...current, checkedAt: now });
  }
  return Object.freeze({
    revision: manifest.revision,
    off: Object.freeze([...manifest.off]),
    checkedAt: now,
  });
}

export type RemoteManifestFetch =
  | { readonly kind: "fetched"; readonly body: string }
  | { readonly kind: "unavailable"; readonly reason: string };

export interface RemoteFlagCheckerOptions {
  readonly fetchManifest: () => Promise<RemoteManifestFetch>;
  readonly storage: () => RemoteStorage | null;
  /**
   * Called with the new state when a download changes it, also when the
   * storage refused to keep it.
   */
  readonly onChange: (state: RemoteFlagState) => void;
  readonly now?: () => number;
}

/**
 * Checks the manifest once. Only one check runs at a time in a window. The
 * result is merged with the state that is stored when the check ends, so a
 * slower window cannot replace a newer revision from a faster one. The window
 * also keeps the newest state it downloaded: it applies when the storage
 * fails, and the next check writes it back over an older stored revision.
 */
export function createRemoteFlagChecker(options: RemoteFlagCheckerOptions) {
  const now = options.now ?? Date.now;
  let running: Promise<void> | null = null;
  let latest: RemoteFlagState = NO_REMOTE_FLAGS;
  const known = (storage: RemoteStorage | null) =>
    newerRemoteFlagState(latest, readRemoteFlagState(storage));

  const run = async (force: boolean) => {
    const before = known(options.storage());
    const age = now() - before.checkedAt;
    if (!force && age >= 0 && age < REMOTE_FLAGS_SHARED_CHECK_MS) return;
    let result: RemoteManifestFetch;
    try {
      result = await options.fetchManifest();
    } catch (error) {
      result = { kind: "unavailable", reason: String(error) };
    }
    if (result.kind !== "fetched") return;
    const manifest = parseRemoteManifest(result.body);
    if (!manifest.ok) {
      console.warn(`Halv ignored the remote feature flags: ${manifest.reason}.`);
      return;
    }
    const storage = options.storage();
    const current = known(storage);
    const next = nextRemoteFlagState(current, manifest, now());
    latest = next;
    writeRemoteFlagState(storage, next);
    if (next.revision !== current.revision || next.off.join() !== current.off.join()) {
      options.onChange(next);
    }
  };

  return {
    check: (force = false): Promise<void> => {
      running ??= run(force).finally(() => {
        running = null;
      });
      return running;
    },
  };
}

export interface RemoteFlagScheduleOptions {
  readonly check: (force?: boolean) => Promise<void>;
  readonly random?: () => number;
  readonly windowTarget?: Pick<Window, "addEventListener" | "removeEventListener">;
  readonly documentTarget?: Pick<Document, "addEventListener" | "removeEventListener">;
  readonly visibility?: () => DocumentVisibilityState;
}

/**
 * Checks at start, when the app comes back to the front or online, and about
 * every 2 minutes. A window skips a check that another window made less than
 * a minute ago. Returns a function that stops the checks.
 */
export function scheduleRemoteFlagChecks(options: RemoteFlagScheduleOptions) {
  const random = options.random ?? Math.random;
  const windowTarget = options.windowTarget ?? window;
  const documentTarget = options.documentTarget ?? document;
  const visibility = options.visibility ?? (() => document.visibilityState);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const arm = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      void options.check().finally(arm);
    }, REMOTE_FLAGS_POLL_MS - Math.floor(random() * REMOTE_FLAGS_POLL_JITTER_MS));
  };
  const onResume = () => {
    if (visibility() === "visible") void options.check();
  };

  void options.check(true);
  arm();
  windowTarget.addEventListener("focus", onResume);
  windowTarget.addEventListener("online", onResume);
  documentTarget.addEventListener("visibilitychange", onResume);

  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
    windowTarget.removeEventListener("focus", onResume);
    windowTarget.removeEventListener("online", onResume);
    documentTarget.removeEventListener("visibilitychange", onResume);
  };
}

function browserRemoteStorage(): RemoteStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Starts the checks of the main window. `onChange` gives the store the new
 * state, so a remote off applies without a restart.
 */
export function startRemoteFlagChecks(
  fetchManifest: () => Promise<RemoteManifestFetch>,
  onChange: (state: RemoteFlagState) => void,
) {
  const checker = createRemoteFlagChecker({
    fetchManifest,
    storage: browserRemoteStorage,
    onChange,
  });
  return scheduleRemoteFlagChecks({ check: checker.check });
}
