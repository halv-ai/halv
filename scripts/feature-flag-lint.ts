// Static checks for the feature flag registry in src/featureFlags.ts.
// tests/featureFlagLint.test.ts runs them in CI. Run them by hand with:
//   node --experimental-strip-types scripts/feature-flag-lint.ts

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const REGISTRY_FILE = "src/featureFlags.ts";

// The UX audit harness prepares the stored flags of a test page before the app
// starts, so it can write them directly.
const HARNESS_PREFIX = "src/harness/";

// The remote off switch keeps the last valid manifest. Only it writes the
// remote state that the store applies.
export const REMOTE_FILE = "src/remoteFeatureFlags.ts";
const REMOTE_ACCESSORS = ["REMOTE_FLAGS_STORAGE_KEY", "readRemoteFlagState"];

// These exports read or write the stored flags, or give a flag's shipped
// default, without the shared store. Only the registry and the harness can use
// them. The app reads a flag through featureFlagStore, so the person's choice
// and a remote off switch apply to every read.
const RAW_ACCESSORS = [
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
  ...REMOTE_ACCESSORS,
  "applyRemoteOff",
  "NO_REMOTE_FLAGS",
];

const STORAGE_KEY_PREFIX = "halv.feature-flags";

export interface SourceFile {
  /** Repository-relative path with forward slashes. */
  readonly path: string;
  readonly text: string;
}

export interface FlagEntry {
  readonly owner: string;
  readonly removeBy: string;
}

export interface Diagnostic {
  readonly rule: "direct-read" | "storage-key" | "expired-flag" | "unused-flag";
  readonly path: string;
  readonly line: number;
  readonly message: string;
}

// Replaces comments with spaces and keeps the line breaks, so a comment that
// names a flag accessor does not count as a read and the line numbers stay
// correct. String literals stay, because the storage key check reads them.
export function stripComments(text: string) {
  let out = "";
  let index = 0;
  let quote: string | null = null;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (quote) {
      out += char;
      if (char === "\\") {
        out += next ?? "";
        index += 2;
        continue;
      }
      if (char === quote) quote = null;
      index += 1;
      continue;
    }
    if (char === "\"" || char === "'" || char === "`") {
      quote = char;
      out += char;
      index += 1;
      continue;
    }
    if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") {
        out += " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      out += "  ";
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) {
        out += text[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      out += "  ";
      index += 2;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function lineOf(text: string, offset: number) {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (text[index] === "\n") line += 1;
  return line;
}

function daysBetween(from: string, to: string) {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
  );
}

export function lintFeatureFlags(options: {
  readonly files: readonly SourceFile[];
  readonly registry: Readonly<Record<string, FlagEntry>>;
  /** YYYY-MM-DD in UTC. */
  readonly today: string;
}): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const accessor = new RegExp(`\\b(${RAW_ACCESSORS.join("|")})\\b`, "g");
  const used = new Set<string>();
  const flagNames = Object.keys(options.registry);

  for (const file of options.files) {
    if (file.path === REGISTRY_FILE) continue;
    const code = stripComments(file.text);

    for (const name of flagNames) {
      if (new RegExp(`\\b${name}\\b`).test(code)) used.add(name);
    }

    const keyAt = code.indexOf(STORAGE_KEY_PREFIX);
    if (keyAt !== -1 && !file.path.startsWith(HARNESS_PREFIX)) {
      diagnostics.push({
        rule: "storage-key",
        path: file.path,
        line: lineOf(code, keyAt),
        message:
          `${file.path} names the stored feature flags ("${STORAGE_KEY_PREFIX}…"). ` +
          "Read a flag with featureFlagStore.getSnapshot() from src/featureFlags.ts, " +
          "or with useSyncExternalStore(featureFlagStore.subscribe, featureFlagStore.getSnapshot).",
      });
    }

    if (file.path.startsWith(HARNESS_PREFIX)) continue;
    for (const match of code.matchAll(accessor)) {
      if (file.path === REMOTE_FILE && REMOTE_ACCESSORS.includes(match[1])) continue;
      diagnostics.push({
        rule: "direct-read",
        path: file.path,
        line: lineOf(code, match.index ?? 0),
        message:
          `${file.path} uses ${match[1]}, which reads or writes the stored flags directly. ` +
          "Use featureFlagStore.getSnapshot() to read a flag and featureFlagStore.set() " +
          "or featureFlagStore.toggle() to change it.",
      });
    }
  }

  for (const [name, flag] of Object.entries(options.registry)) {
    if (flag.removeBy < options.today) {
      diagnostics.push({
        rule: "expired-flag",
        path: REGISTRY_FILE,
        line: 1,
        message:
          `Feature flag ${name} expired on ${flag.removeBy}, ` +
          `${daysBetween(flag.removeBy, options.today)} days ago (owner: ${flag.owner}). ` +
          "Remove the flag, its Labs command and the code of the side that no longer ships. " +
          `To keep the flag, move removeBy in ${REGISTRY_FILE} and give the reason in the pull request.`,
      });
    }
    if (!used.has(name)) {
      diagnostics.push({
        rule: "unused-flag",
        path: REGISTRY_FILE,
        line: 1,
        message:
          `Feature flag ${name} is in the registry, but no code reads it. ` +
          `Remove it from ${REGISTRY_FILE}.`,
      });
    }
  }

  return diagnostics;
}

export function collectSourceFiles(root: string, directory = "src"): SourceFile[] {
  const files: SourceFile[] = [];
  const walk = (absolute: string) => {
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const path = join(absolute, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        files.push({
          path: relative(root, path).split(sep).join("/"),
          text: readFileSync(path, "utf8"),
        });
      }
    }
  };
  walk(join(root, directory));
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export function formatDiagnostic(diagnostic: Diagnostic) {
  return `${diagnostic.path}:${diagnostic.line}: [${diagnostic.rule}] ${diagnostic.message}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const { FEATURE_FLAG_REGISTRY } = await import("../src/featureFlags.ts");
  const diagnostics = lintFeatureFlags({
    files: collectSourceFiles(root),
    registry: FEATURE_FLAG_REGISTRY,
    today: new Date().toISOString().slice(0, 10),
  });
  for (const diagnostic of diagnostics) console.error(formatDiagnostic(diagnostic));
  if (diagnostics.length > 0) process.exitCode = 1;
  else console.log("feature-flag-lint: no problems.");
}
