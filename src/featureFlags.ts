// Feature flags for staged work that lands dark on main (ADR 0010). Every
// flag lives in FEATURE_FLAG_REGISTRY, with an owner and a removal date. The
// Labs commands of the command palette turn a flag on or off. The value lives
// in the localStorage of this viewer only.
//
// A flag is for a new feature that the user sees, or for a risky change of
// behavior. A fix or a refactor does not get a flag. A new flag starts in the
// "labs" stage, off by default. It moves to "shipped" only in the release that
// turns it on for everyone, and the flag then stays only as an off switch
// until its removal date.

export const FEATURE_FLAGS_STORAGE_KEY = "halv.feature-flags.v1";

/** On in development builds, off in releases. */
export const DEVELOPMENT_ONLY = "development";

interface FeatureFlagCommon {
  /** The GitHub login of the person who removes the flag. */
  readonly owner: string;
  /** YYYY-MM-DD. After this date, remove the flag or move the date with a reason. */
  readonly removeBy: string;
  /** Why the flag exists. A fix or a refactor never gets a flag. */
  readonly reason: "visible-feature" | "risky-change";
}

export interface ShippedFeatureFlag extends FeatureFlagCommon {
  readonly stage: "shipped";
  /** On for everyone. A viewer can still turn the feature off in Labs. */
  readonly defaultValue: true;
  /** The release that turned the flag on by default. */
  readonly shippedIn: `${number}.${number}.${number}`;
}

export interface LabsFeatureFlag extends FeatureFlagCommon {
  readonly stage: "labs";
  /** Off for everyone until a viewer turns the feature on in Labs. */
  readonly defaultValue: false | typeof DEVELOPMENT_ONLY;
}

export type FeatureFlagDefinition = ShippedFeatureFlag | LabsFeatureFlag;

export const ACP_PROVIDER_DESCRIPTION =
  "Turn the experimental ACP agent on or off. Halv declines only when the agent asks for permission, and in its default mode the agent runs some commands without asking.";

export const FEATURE_FLAG_REGISTRY = Object.freeze({
  projectTree: {
    stage: "shipped",
    defaultValue: true,
    shippedIn: "0.8.0",
    reason: "visible-feature",
    owner: "pedr0v",
    // Stage S7 of ADR 0010 removes the flags of the tree and the tabs.
    removeBy: "2027-03-31",
  },
  workspaceTabs: {
    stage: "shipped",
    defaultValue: true,
    shippedIn: "0.8.0",
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-03-31",
  },
  shellTabs: {
    stage: "shipped",
    defaultValue: true,
    shippedIn: "0.8.0",
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-03-31",
  },
  // The phone remote (ADR 0009) stays off in releases until the phone app
  // ships.
  mobileRemote: {
    stage: "labs",
    defaultValue: DEVELOPMENT_ONLY,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-06-30",
  },
  mobileAttention: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-02-17",
  },
  halvCli: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-02-17",
  },
  acpProvider: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-03-31",
  },
  // Lets an ACP agent read and write text files in the thread's project
  // through Halv (fs/read_text_file, fs/write_text_file). On reaches sessions
  // that start next; off also stops the ones already running.
  acpClientFs: {
    stage: "labs",
    defaultValue: false,
    reason: "risky-change",
    owner: "pedr0v",
    removeBy: "2027-03-31",
  },
  // Lets an ACP agent run commands in the thread's project through Halv
  // (terminal/create and the other terminal methods), in the same sandbox as
  // chat commands. On reaches sessions that start next; off refuses new
  // commands and kills the running ones.
  acpClientTerminal: {
    stage: "labs",
    defaultValue: false,
    reason: "risky-change",
    owner: "pedr0v",
    removeBy: "2027-03-31",
  },
  // New Agent Here opens the official CLI by default. Agent chat and its
  // stop card are Labs opt-ins (#126). Automatic continuation is separate.
  agentChat: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-06-30",
  },
  codexTerminalLimit: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-06-30",
  },
  // F6 / Shift+F6 move focus between the regions of the window (#283).
  paneKeyboardNav: {
    stage: "shipped",
    defaultValue: true,
    shippedIn: "1.6.0",
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-06-30",
  },
  customThemes: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-06-30",
  },
  // A project can use its own palette instead of the app theme (#128).
  perProjectTheme: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-06-30",
  },
  visualReplies: {
    stage: "labs",
    defaultValue: false,
    reason: "visible-feature",
    owner: "pedr0v",
    removeBy: "2027-03-31",
  },
} as const satisfies Record<string, FeatureFlagDefinition>);

export type FeatureFlagName = keyof typeof FEATURE_FLAG_REGISTRY;
export type FeatureFlags = Readonly<Record<FeatureFlagName, boolean>>;

export const FEATURE_FLAG_NAMES = Object.freeze(
  Object.keys(FEATURE_FLAG_REGISTRY) as FeatureFlagName[],
);

type FlagStorage = Pick<Storage, "getItem" | "setItem">;

export function featureFlagDefinition(name: FeatureFlagName): FeatureFlagDefinition {
  return FEATURE_FLAG_REGISTRY[name];
}

/** The default of each flag in a development build or in a release. */
export function defaultFeatureFlags(development: boolean): FeatureFlags {
  const flags = {} as Record<FeatureFlagName, boolean>;
  for (const name of FEATURE_FLAG_NAMES) {
    const value = featureFlagDefinition(name).defaultValue;
    flags[name] = value === DEVELOPMENT_ONLY ? development : value;
  }
  return Object.freeze(flags);
}

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = defaultFeatureFlags(
  import.meta.env?.DEV === true,
);

export function isFeatureFlagName(value: string): value is FeatureFlagName {
  return (FEATURE_FLAG_NAMES as readonly string[]).includes(value);
}

function browserStorage(): FlagStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

// A corrupt value, a value of the wrong type, or a storage that throws
// gives the defaults. Unknown names are ignored.
export function readFeatureFlags(
  storage: FlagStorage | null = browserStorage(),
): FeatureFlags {
  if (!storage) return DEFAULT_FEATURE_FLAGS;
  try {
    const parsed: unknown = JSON.parse(
      storage.getItem(FEATURE_FLAGS_STORAGE_KEY) ?? "null",
    );
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return DEFAULT_FEATURE_FLAGS;
    }
    const flags: Record<FeatureFlagName, boolean> = { ...DEFAULT_FEATURE_FLAGS };
    for (const name of FEATURE_FLAG_NAMES) {
      const value = (parsed as Record<string, unknown>)[name];
      if (typeof value === "boolean") flags[name] = value;
    }
    return Object.freeze(flags);
  } catch {
    return DEFAULT_FEATURE_FLAGS;
  }
}

/** Writes all flags. Returns false when the storage refused the write. */
export function writeFeatureFlags(
  flags: FeatureFlags,
  storage: FlagStorage | null = browserStorage(),
) {
  if (!storage) return false;
  try {
    // Store only the flags that differ from the defaults. A flag that a
    // viewer turned off stays off when its default is on.
    const value: Partial<Record<FeatureFlagName, boolean>> = {};
    for (const name of FEATURE_FLAG_NAMES) {
      if (flags[name] !== DEFAULT_FEATURE_FLAGS[name]) value[name] = flags[name];
    }
    storage.setItem(FEATURE_FLAGS_STORAGE_KEY, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Every flag off: the shape of the app before the staged work. */
export const NO_FEATURE_FLAGS: FeatureFlags = Object.freeze(
  Object.fromEntries(FEATURE_FLAG_NAMES.map((name) => [name, false])) as Record<
    FeatureFlagName,
    boolean
  >,
);

/**
 * Reads `?flags=projectTree,shellTabs`. The named flags are on and all
 * other flags are off. Unknown names are ignored.
 */
export function featureFlagsFromList(list: string): FeatureFlags {
  const flags: Record<FeatureFlagName, boolean> = { ...NO_FEATURE_FLAGS };
  for (const entry of list.split(",")) {
    const name = entry.trim();
    if (isFeatureFlagName(name)) flags[name] = true;
  }
  return Object.freeze(flags);
}

// The remote off switch (src/remoteFeatureFlags.ts) stores the last valid
// manifest under this key. It holds only flags that the manifest turned off.
export const REMOTE_FLAGS_STORAGE_KEY = "halv.feature-flags.remote.v1";

export interface RemoteFlagState {
  /** Grows with each published manifest. A lower revision never wins. */
  readonly revision: number;
  readonly off: readonly FeatureFlagName[];
  /** Epoch milliseconds of the last successful check, in any window. */
  readonly checkedAt: number;
}

export const NO_REMOTE_FLAGS: RemoteFlagState = Object.freeze({
  revision: 0,
  off: Object.freeze([]),
  checkedAt: 0,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The stored remote state, or no remote off when it is missing or corrupt. */
export function readRemoteFlagState(
  storage: Pick<Storage, "getItem"> | null = browserStorage(),
): RemoteFlagState {
  if (!storage) return NO_REMOTE_FLAGS;
  try {
    const parsed: unknown = JSON.parse(storage.getItem(REMOTE_FLAGS_STORAGE_KEY) ?? "null");
    if (!isPlainObject(parsed)) return NO_REMOTE_FLAGS;
    const { revision, off, checkedAt } = parsed;
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
      return NO_REMOTE_FLAGS;
    }
    if (!Array.isArray(off) || typeof checkedAt !== "number" || !Number.isFinite(checkedAt)) {
      return NO_REMOTE_FLAGS;
    }
    const names = new Set(off.filter((name): name is FeatureFlagName =>
      typeof name === "string" && isFeatureFlagName(name)));
    return Object.freeze({
      revision,
      off: Object.freeze(FEATURE_FLAG_NAMES.filter((name) => names.has(name))),
      checkedAt,
    });
  } catch {
    return NO_REMOTE_FLAGS;
  }
}

/** The state of the higher revision. A lower revision is an older manifest. */
export function newerRemoteFlagState(a: RemoteFlagState, b: RemoteFlagState): RemoteFlagState {
  if (a.revision !== b.revision) return a.revision > b.revision ? a : b;
  return a.checkedAt >= b.checkedAt ? a : b;
}

/** A remote off wins over the default and over a Labs opt-in. */
export function applyRemoteOff(flags: FeatureFlags, remote: RemoteFlagState): FeatureFlags {
  if (!remote.off.some((name) => flags[name])) return flags;
  const next: Record<FeatureFlagName, boolean> = { ...flags };
  for (const name of remote.off) next[name] = false;
  return Object.freeze(next);
}

// One snapshot for the whole app, read with useSyncExternalStore. A
// change in another window arrives as a storage event. The snapshot is the
// local value of each flag with the remote off applied. Labs changes only
// the local value, so a viewer keeps the opt-in when the remote off goes.
export function createFeatureFlagStore(
  storage: () => FlagStorage | null = browserStorage,
) {
  const listeners = new Set<() => void>();
  let local: FeatureFlags | null = null;
  let snapshot: FeatureFlags | null = null;
  // The newest manifest that this window downloaded. It applies even when the
  // storage refused to keep it, and a newer stored revision replaces it.
  let downloaded: RemoteFlagState = NO_REMOTE_FLAGS;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const effective = (flags: FeatureFlags) =>
    applyRemoteOff(flags, newerRemoteFlagState(downloaded, readRemoteFlagState(storage())));
  const getLocal = (): FeatureFlags => {
    local ??= readFeatureFlags(storage());
    return local;
  };
  const getSnapshot = (): FeatureFlags => {
    snapshot ??= effective(getLocal());
    return snapshot;
  };
  const recompute = (flags: FeatureFlags) => {
    const before = snapshot;
    local = flags;
    snapshot = effective(flags);
    if (before === null || FEATURE_FLAG_NAMES.some((name) => before[name] !== snapshot![name])) {
      notify();
    }
  };
  /** Reads the stored values again, for example after a change in another window. */
  const refresh = () => recompute(readFeatureFlags(storage()));
  /**
   * Applies a manifest that this window downloaded. The local values stay as
   * they are, also when the storage refused to keep a Labs change.
   */
  const applyRemote = (state: RemoteFlagState) => {
    downloaded = newerRemoteFlagState(downloaded, state);
    recompute(getLocal());
  };
  const onStorage = (event: StorageEvent) => {
    if (
      event.key !== null &&
      event.key !== FEATURE_FLAGS_STORAGE_KEY &&
      event.key !== REMOTE_FLAGS_STORAGE_KEY
    ) {
      return;
    }
    refresh();
  };
  const subscribe = (listener: () => void) => {
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.addEventListener("storage", onStorage);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && typeof window !== "undefined") {
        window.removeEventListener("storage", onStorage);
      }
    };
  };
  // The new value applies also when the storage refuses the write.
  const set = (name: FeatureFlagName, enabled: boolean): FeatureFlags => {
    const current = getLocal();
    if (current[name] === enabled) return getSnapshot();
    const before = getSnapshot();
    const next: FeatureFlags = Object.freeze({ ...current, [name]: enabled });
    writeFeatureFlags(next, storage());
    local = next;
    snapshot = effective(next);
    if (FEATURE_FLAG_NAMES.some((flag) => before[flag] !== snapshot![flag])) notify();
    return snapshot;
  };
  // Labs shows the value that applies, so a toggle starts from it.
  const toggle = (name: FeatureFlagName) => set(name, !getSnapshot()[name]);
  return { getSnapshot, subscribe, set, toggle, refresh, applyRemote };
}

export const featureFlagStore = createFeatureFlagStore();
