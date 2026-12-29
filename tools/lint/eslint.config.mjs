import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";
import halvRules from "./halv-rules.mjs";

// Type-aware lint for the Halv frontend. Run it with `pnpm lint`.
// - Every rule is an error. A warning fails the run too.
// - Inline `eslint-disable` comments are off. The only exceptions are the
//   violations recorded in tools/lint/baseline.json and in the baselines of
//   single rules (see lint.mjs), and CI refuses a baseline entry that the
//   base branch does not have.

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

const TS = ["**/*.{ts,tsx,mts,cts}"];

export default tseslint.config(
  {
    ignores: [
      "dist/**", "node_modules/**", "src-tauri/**", "crates/**", "docs/**", "test-results/**",
      "playwright-report/**", ".worktrees/**", "tools/lint/node_modules/**", "tools/lint/.cache/**",
      "scripts/headroom-runtime/**", "scripts/smoke-signed-macos/**", "scripts/license-texts/**",
    ],
  },
  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: "error",
      reportUnusedInlineConfigs: "error",
    },
  },
  {
    files: TS,
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      // One program for the app, its tests and scripts: a second program would type-check src twice.
      parserOptions: { project: ["tools/lint/tsconfig.json"], tsconfigRootDir: root },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports", disallowTypeAnnotations: false }],
      "@typescript-eslint/no-deprecated": "error",
      // node:test runs every test() and describe() it was given. Their promises need no await.
      "@typescript-eslint/no-floating-promises": ["error", {
        allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["test", "it", "describe", "suite"] }],
      }],
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: { attributes: false } }],
      "@typescript-eslint/no-unused-vars": ["error", {
        argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true,
      }],
      "@typescript-eslint/prefer-promise-reject-errors": "error",
      "@typescript-eslint/restrict-template-expressions": ["error", {
        allowNumber: true, allowBoolean: false, allowAny: false, allowNullish: false, allowRegExp: false, allowNever: false,
      }],
      "@typescript-eslint/switch-exhaustiveness-check": ["error", {
        considerDefaultExhaustiveForUnions: true, requireDefaultForNonUnion: false,
      }],
      eqeqeq: ["error", "always", { null: "ignore" }],
    },
  },
  {
    files: ["src/**/*.tsx", "src/**/*.ts"],
    plugins: { "react-hooks": reactHooks, halv: halvRules },
    rules: {
      "halv/dialog-key-guard": "error",
      "halv/held-activation-key": "error",
      "halv/send-keeps-text": "error",
      "halv/stale-async-result": "error",
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    // The resolver itself compares keys with modifiers.
    files: ["src/**/*.tsx", "src/**/*.ts"],
    ignores: ["src/shortcuts.ts"],
    plugins: { halv: halvRules },
    rules: { "halv/shortcut-resolver": "error" },
  },
  {
    files: ["**/*.{js,mjs,cjs}"],
    extends: [tseslint.configs.disableTypeChecked],
  },
);
