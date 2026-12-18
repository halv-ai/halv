import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

// @ts-expect-error Node's test runner needs the source extension.
import { FEATURE_FLAG_REGISTRY } from "../src/featureFlags.ts";
import {
  collectSourceFiles,
  formatDiagnostic,
  lintFeatureFlags,
  stripComments,
  // @ts-expect-error Node's test runner needs the source extension.
} from "../scripts/feature-flag-lint.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const today = new Date().toISOString().slice(0, 10);

const registry = {
  alpha: { owner: "pedr0v", removeBy: "2027-03-31" },
  beta: { owner: "pedr0v", removeBy: "2027-03-31" },
};

const reader = {
  path: "src/Reader.tsx",
  text: 'const flags = featureFlagStore.getSnapshot();\nif (flags.alpha && flags.beta) run();\n',
};

function rules(diagnostics: { rule: string }[]) {
  return diagnostics.map((diagnostic) => diagnostic.rule);
}

test("the app source has no direct flag read and no expired or unused flag", () => {
  const diagnostics = lintFeatureFlags({
    files: collectSourceFiles(root),
    registry: FEATURE_FLAG_REGISTRY,
    today,
  });
  assert.deepEqual(diagnostics.map(formatDiagnostic), []);
});

test("a flag read through the store passes", () => {
  assert.deepEqual(lintFeatureFlags({ files: [reader], registry, today: "2027-01-01" }), []);
});

test("a read of the stored flags outside the registry fails and names the store", () => {
  const diagnostics = lintFeatureFlags({
    files: [
      reader,
      {
        path: "src/components/Panel.tsx",
        text: 'import { readFeatureFlags } from "../featureFlags";\n\nconst on = readFeatureFlags().alpha;\n',
      },
    ],
    registry,
    today: "2027-01-01",
  });
  assert.deepEqual(rules(diagnostics), ["direct-read", "direct-read"]);
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.line), [1, 3]);
  assert.match(diagnostics[0].message, /featureFlagStore\.getSnapshot\(\)/);
});

test("each raw accessor of the registry is a direct read", () => {
  for (const name of [
    "defaultFeatureFlags",
    "FEATURE_FLAG_REGISTRY",
    "featureFlagDefinition",
    "readFeatureFlags",
    "writeFeatureFlags",
    "createFeatureFlagStore",
    "FEATURE_FLAGS_STORAGE_KEY",
    "featureFlagsFromList",
    "NO_FEATURE_FLAGS",
    "DEFAULT_FEATURE_FLAGS",
  ]) {
    const diagnostics = lintFeatureFlags({
      files: [reader, { path: "src/x.ts", text: `use(${name});\n` }],
      registry,
      today: "2027-01-01",
    });
    assert.deepEqual(rules(diagnostics), ["direct-read"], name);
  }
});

test("a read of a flag's shipped default next to the app source fails", () => {
  for (const [name, read] of [
    ["defaultFeatureFlags", "defaultFeatureFlags(false).workspaceTabs"],
    ["FEATURE_FLAG_REGISTRY", "FEATURE_FLAG_REGISTRY.workspaceTabs.defaultValue"],
    ["featureFlagDefinition", 'featureFlagDefinition("workspaceTabs").defaultValue'],
  ] as const) {
    const text = `import { ${name} } from "./featureFlags";\n\nexport const tabs = ${read};\n`;
    const diagnostics = lintFeatureFlags({
      files: [...collectSourceFiles(root), { path: "src/example.ts", text }],
      registry: FEATURE_FLAG_REGISTRY,
      today,
    });
    assert.deepEqual(
      diagnostics.map((diagnostic) => [diagnostic.rule, diagnostic.path, diagnostic.line]),
      [
        ["direct-read", "src/example.ts", 1],
        ["direct-read", "src/example.ts", 3],
      ],
      read,
    );
    assert.match(diagnostics[1].message, /featureFlagStore\.getSnapshot\(\)/);
  }
});

test("the storage key outside the registry fails, also inside a template", () => {
  for (const text of [
    'localStorage.getItem("halv.feature-flags.v1");\n',
    "localStorage.getItem(`halv.feature-flags.v${2}`);\n",
  ]) {
    const diagnostics = lintFeatureFlags({
      files: [reader, { path: "src/x.ts", text }],
      registry,
      today: "2027-01-01",
    });
    assert.deepEqual(rules(diagnostics), ["storage-key"], text);
    assert.match(diagnostics[0].message, /featureFlagStore/);
  }
});

test("the registry and the harness can use the raw accessors", () => {
  const files = [
    reader,
    { path: "src/featureFlags.ts", text: "readFeatureFlags(); const k = \"halv.feature-flags.v1\";\n" },
    { path: "src/harness/entry.ts", text: "writeFeatureFlags(featureFlagsFromList(list), storage);\n" },
  ];
  assert.deepEqual(lintFeatureFlags({ files, registry, today: "2027-01-01" }), []);
});

test("only the remote off switch writes the remote state", () => {
  const remote = {
    path: "src/remoteFeatureFlags.ts",
    text: "storage.setItem(REMOTE_FLAGS_STORAGE_KEY, x);\nreadRemoteFlagState(storage);\n",
  };
  assert.deepEqual(lintFeatureFlags({ files: [reader, remote], registry, today: "2027-01-01" }), []);
  const elsewhere = {
    path: "src/Other.tsx",
    text: "readRemoteFlagState();\napplyRemoteOff(flags, NO_REMOTE_FLAGS);\nREMOTE_FLAGS_STORAGE_KEY;\n",
  };
  const diagnostics = lintFeatureFlags({ files: [reader, elsewhere], registry, today: "2027-01-01" });
  assert.deepEqual(rules(diagnostics), ["direct-read", "direct-read", "direct-read", "direct-read"]);
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.line), [1, 2, 2, 3]);
  const remoteOff = {
    path: "src/remoteFeatureFlags.ts",
    text: "applyRemoteOff(flags, remote);\n",
  };
  assert.deepEqual(
    rules(lintFeatureFlags({ files: [reader, remoteOff], registry, today: "2027-01-01" })),
    ["direct-read"],
  );
});

test("a comment that names an accessor is not a read", () => {
  const text = "// readFeatureFlags() is internal.\n/* FEATURE_FLAGS_STORAGE_KEY\n halv.feature-flags.v1 */\nconst url = \"https://example.com//path\";\n";
  assert.deepEqual(
    lintFeatureFlags({ files: [reader, { path: "src/x.ts", text }], registry, today: "2027-01-01" }),
    [],
  );
  assert.equal(stripComments(text).split("\n").length, text.split("\n").length);
});

test("a flag past its removal date fails with its owner, its age and what to do", () => {
  assert.deepEqual(lintFeatureFlags({ files: [reader], registry, today: "2027-03-31" }), []);
  const diagnostics = lintFeatureFlags({ files: [reader], registry, today: "2027-04-10" });
  assert.deepEqual(rules(diagnostics), ["expired-flag", "expired-flag"]);
  assert.match(diagnostics[0].message, /alpha expired on 2027-03-31, 10 days ago \(owner: pedr0v\)/);
  assert.match(diagnostics[0].message, /Remove the flag/);
  assert.match(diagnostics[0].message, /move removeBy in src\/featureFlags\.ts/);
});

test("a flag that no code reads fails", () => {
  const diagnostics = lintFeatureFlags({
    files: [{ path: "src/Reader.tsx", text: "if (featureFlagStore.getSnapshot().alpha) run();\n" }],
    registry,
    today: "2027-01-01",
  });
  assert.deepEqual(rules(diagnostics), ["unused-flag"]);
  assert.match(diagnostics[0].message, /beta is in the registry, but no code reads it/);
});

test("a diagnostic prints as path:line with its rule", () => {
  assert.equal(
    formatDiagnostic({ rule: "direct-read", path: "src/x.ts", line: 4, message: "Use the store." }),
    "src/x.ts:4: [direct-read] Use the store.",
  );
});
