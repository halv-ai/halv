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

// One snapshot for the whole app, read with useSyncExternalStore. A
// change in another window arrives as a storage event.
export function createFeatureFlagStore(
  storage: () => FlagStorage | null = browserStorage,
) {
  const listeners = new Set<() => void>();
  let snapshot: FeatureFlags | null = null;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== FEATURE_FLAGS_STORAGE_KEY) return;
    snapshot = readFeatureFlags(storage());
    notify();
  };
  const getSnapshot = (): FeatureFlags => {
    snapshot ??= readFeatureFlags(storage());
    return snapshot;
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
    const current = getSnapshot();
    if (current[name] === enabled) return current;
    const next: FeatureFlags = Object.freeze({ ...current, [name]: enabled });
    writeFeatureFlags(next, storage());
    snapshot = next;
    notify();
    return next;
  };
  const toggle = (name: FeatureFlagName) => set(name, !getSnapshot()[name]);
  return { getSnapshot, subscribe, set, toggle };
}

export const featureFlagStore = createFeatureFlagStore();
