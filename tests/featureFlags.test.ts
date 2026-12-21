import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  DEFAULT_FEATURE_FLAGS,
  DEVELOPMENT_ONLY,
  FEATURE_FLAG_NAMES,
  FEATURE_FLAG_REGISTRY,
  FEATURE_FLAGS_STORAGE_KEY,
  NO_FEATURE_FLAGS,
  createFeatureFlagStore,
  defaultFeatureFlags,
  featureFlagDefinition,
  featureFlagsFromList,
  readFeatureFlags,
  writeFeatureFlags,
} from "../src/featureFlags.ts";

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

const throwingStorage = {
  getItem(): string | null {
    throw new Error("storage is blocked");
  },
  setItem() {
    throw new Error("storage is blocked");
  },
};

test("the shipped project tree, tabs and region navigation are on by default, but agent chat is off", () => {
  assert.deepEqual(readFeatureFlags(memoryStorage()), {
    projectTree: true,
    workspaceTabs: true,
    shellTabs: true,
    mobileRemote: false,
    mobileAttention: false,
    halvCli: false,
    acpProvider: false,
    acpClientFs: false,
    acpClientTerminal: false,
    agentChat: false,
    codexTerminalLimit: false,
    paneKeyboardNav: true,
    customThemes: false,
    perProjectTheme: false,
    visualReplies: false,
  });
  assert.deepEqual(readFeatureFlags(null), DEFAULT_FEATURE_FLAGS);
});

test("corrupt or wrongly typed values give the defaults", () => {
  for (const value of ["{", "[]", "true", "\"projectTree\"", "null"]) {
    assert.deepEqual(
      readFeatureFlags(memoryStorage({ [FEATURE_FLAGS_STORAGE_KEY]: value })),
      DEFAULT_FEATURE_FLAGS,
      value,
    );
  }
  assert.deepEqual(
    readFeatureFlags(
      memoryStorage({
        [FEATURE_FLAGS_STORAGE_KEY]: JSON.stringify({
          projectTree: "yes",
          shellTabs: false,
          unknownFlag: true,
        }),
      }),
    ),
    {
      projectTree: true,
      workspaceTabs: true,
      shellTabs: false,
      mobileRemote: false,
      mobileAttention: false,
      halvCli: false,
      acpProvider: false,
      acpClientFs: false,
      acpClientTerminal: false,
      agentChat: false,
      codexTerminalLimit: false,
      paneKeyboardNav: true,
      customThemes: false,
      perProjectTheme: false,
      visualReplies: false,
    },
  );
});

test("a throwing storage gives the defaults and refuses writes", () => {
  assert.deepEqual(readFeatureFlags(throwingStorage), DEFAULT_FEATURE_FLAGS);
  assert.equal(
    writeFeatureFlags({ ...DEFAULT_FEATURE_FLAGS, projectTree: true }, throwingStorage),
    false,
  );
});

test("flags round-trip and only values that differ from the defaults are stored", () => {
  const storage = memoryStorage();
  assert.equal(
    writeFeatureFlags({ ...DEFAULT_FEATURE_FLAGS, workspaceTabs: false }, storage),
    true,
  );
  assert.equal(storage.values.get(FEATURE_FLAGS_STORAGE_KEY), "{\"workspaceTabs\":false}");
  assert.equal(readFeatureFlags(storage).workspaceTabs, false);
  assert.equal(readFeatureFlags(storage).shellTabs, true);
});

test("a viewer can explicitly enable agent chat and turn it off again", () => {
  const storage = memoryStorage();
  const store = createFeatureFlagStore(() => storage);
  store.toggle("agentChat");
  assert.equal(storage.values.get(FEATURE_FLAGS_STORAGE_KEY), "{\"agentChat\":true}");
  assert.equal(createFeatureFlagStore(() => storage).getSnapshot().agentChat, true);

  store.toggle("agentChat");
  assert.equal(storage.values.get(FEATURE_FLAGS_STORAGE_KEY), "{}");
  assert.equal(createFeatureFlagStore(() => storage).getSnapshot().agentChat, false);
});

test("a viewer who turned the tabs on before 0.8.0 keeps them on", () => {
  const storage = memoryStorage({
    [FEATURE_FLAGS_STORAGE_KEY]: JSON.stringify({ workspaceTabs: true, shellTabs: true }),
  });
  assert.equal(readFeatureFlags(storage).workspaceTabs, true);
  assert.equal(readFeatureFlags(storage).shellTabs, true);
});

test("a flag list from the harness URL enables the named flags only", () => {
  assert.deepEqual(featureFlagsFromList("workspaceTabs"), {
    projectTree: false,
    workspaceTabs: true,
    shellTabs: false,
    mobileRemote: false,
    mobileAttention: false,
    halvCli: false,
    acpProvider: false,
    acpClientFs: false,
    acpClientTerminal: false,
    agentChat: false,
    codexTerminalLimit: false,
    paneKeyboardNav: false,
    customThemes: false,
    perProjectTheme: false,
    visualReplies: false,
  });
  assert.deepEqual(featureFlagsFromList("projectTree, shellTabs,bogus,"), {
    projectTree: true,
    workspaceTabs: false,
    shellTabs: true,
    mobileRemote: false,
    mobileAttention: false,
    halvCli: false,
    acpProvider: false,
    acpClientFs: false,
    acpClientTerminal: false,
    agentChat: false,
    codexTerminalLimit: false,
    paneKeyboardNav: false,
    customThemes: false,
    perProjectTheme: false,
    visualReplies: false,
  });
  assert.equal(featureFlagsFromList("mobileRemote").mobileRemote, true);
  assert.equal(featureFlagsFromList("agentChat").agentChat, true);
  assert.deepEqual(featureFlagsFromList(""), NO_FEATURE_FLAGS);
});

test("the store toggles a flag, persists it, and notifies subscribers", () => {
  const storage = memoryStorage();
  const store = createFeatureFlagStore(() => storage);
  let calls = 0;
  const unsubscribe = store.subscribe(() => {
    calls += 1;
  });
  const before = store.getSnapshot();
  assert.equal(before.projectTree, true);
  assert.equal(store.getSnapshot(), before, "the snapshot is stable");

  // A flag that is on by default stays off after the viewer turns it off.
  store.toggle("projectTree");
  assert.equal(store.getSnapshot().projectTree, false);
  assert.equal(storage.values.get(FEATURE_FLAGS_STORAGE_KEY), "{\"projectTree\":false}");
  assert.equal(readFeatureFlags(storage).projectTree, false);
  assert.equal(calls, 1);

  store.set("projectTree", false);
  assert.equal(calls, 1, "an unchanged value does not notify");
  unsubscribe();
  store.toggle("projectTree");
  assert.equal(calls, 1);
  assert.equal(store.getSnapshot().projectTree, true);
});

test("the store keeps a toggled value when the storage throws", () => {
  const store = createFeatureFlagStore(() => throwingStorage);
  store.toggle("shellTabs");
  assert.equal(store.getSnapshot().shellTabs, false);
});

function compareVersions(a: string, b: string) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

const appVersion: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

test("the registry holds every flag, in the order of the Labs commands", () => {
  assert.deepEqual(FEATURE_FLAG_NAMES, [
    "projectTree",
    "workspaceTabs",
    "shellTabs",
    "mobileRemote",
    "mobileAttention",
    "halvCli",
    "acpProvider",
    "acpClientFs",
    "acpClientTerminal",
    "agentChat",
    "codexTerminalLimit",
    "paneKeyboardNav",
    "customThemes",
    "perProjectTheme",
    "visualReplies",
  ]);
  assert.deepEqual(Object.keys(FEATURE_FLAG_REGISTRY), [...FEATURE_FLAG_NAMES]);
});

test("every flag names an owner, a removal date and a reason", () => {
  for (const name of FEATURE_FLAG_NAMES) {
    const flag = featureFlagDefinition(name);
    assert.match(flag.owner, /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, `${name}: owner must be a GitHub login`);
    assert.match(flag.removeBy, /^\d{4}-\d{2}-\d{2}$/, `${name}: removeBy must be YYYY-MM-DD`);
    const date = new Date(`${flag.removeBy}T00:00:00Z`);
    assert.equal(date.toISOString().slice(0, 10), flag.removeBy, `${name}: removeBy must be a real date`);
    assert.ok(
      flag.reason === "visible-feature" || flag.reason === "risky-change",
      `${name}: a flag is for a visible feature or a risky change, never for a fix or a refactor`,
    );
  }
});

test("a Labs flag is off in a release, and only a shipped flag is on by default", () => {
  const release = defaultFeatureFlags(false);
  for (const name of FEATURE_FLAG_NAMES) {
    const flag = featureFlagDefinition(name);
    if (flag.stage === "labs") {
      assert.equal(release[name], false, `${name}: a Labs flag must be off in a release`);
    } else {
      assert.equal(flag.stage, "shipped", name);
      assert.equal(release[name], true, name);
    }
  }
});

function nextMinorVersion(version: string) {
  const [major, minor] = version.split(".").map(Number);
  return `${major}.${minor + 1}.0`;
}

// The flag turns on in main before the release PR bumps the app version, so
// the next minor release is allowed too.
test("a shipped flag names a release that exists or is the next one", () => {
  const latest = nextMinorVersion(appVersion);
  for (const name of FEATURE_FLAG_NAMES) {
    const flag = featureFlagDefinition(name);
    if (flag.stage !== "shipped") continue;
    assert.match(flag.shippedIn, /^\d+\.\d+\.\d+$/, name);
    assert.ok(
      compareVersions(flag.shippedIn, latest) <= 0,
      `${name}: shippedIn ${flag.shippedIn} is newer than the next release ${latest} ` +
        `of the app version ${appVersion}. A new flag starts in the labs stage, off by default.`,
    );
  }
});

test("region navigation ships in 1.6.0", () => {
  const flag = featureFlagDefinition("paneKeyboardNav");
  assert.equal(flag.stage, "shipped");
  assert.equal(flag.defaultValue, true);
  assert.equal(flag.stage === "shipped" ? flag.shippedIn : null, "1.6.0");
  assert.equal(defaultFeatureFlags(false).paneKeyboardNav, true);
});

test("the phone remote is on only in development builds", () => {
  assert.equal(featureFlagDefinition("mobileRemote").defaultValue, DEVELOPMENT_ONLY);
  assert.equal(defaultFeatureFlags(true).mobileRemote, true);
  assert.equal(defaultFeatureFlags(false).mobileRemote, false);
  assert.equal(defaultFeatureFlags(true).agentChat, false);
  assert.equal(defaultFeatureFlags(true).codexTerminalLimit, false);
  assert.equal(defaultFeatureFlags(true).customThemes, false);
  assert.equal(defaultFeatureFlags(true).perProjectTheme, false);
});

test("the registry, the defaults and the off state cannot change at run time", () => {
  assert.ok(Object.isFrozen(FEATURE_FLAG_REGISTRY));
  assert.ok(Object.isFrozen(FEATURE_FLAG_NAMES));
  assert.ok(Object.isFrozen(DEFAULT_FEATURE_FLAGS));
  assert.ok(Object.isFrozen(NO_FEATURE_FLAGS));
  for (const name of FEATURE_FLAG_NAMES) assert.equal(NO_FEATURE_FLAGS[name], false, name);
});
