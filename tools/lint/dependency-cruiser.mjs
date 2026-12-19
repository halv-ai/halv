// Import rules for the Halv frontend. Run them with `pnpm deps`.
// tools/lint/deps-baseline.json holds the violations that existed before.

/** @type {import("dependency-cruiser").IConfiguration} */
export default {
  forbidden: [
    {
      name: "no-cycle",
      comment: "A module must not import itself through other modules. Move the shared part to a third module.",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "src-not-to-tests",
      comment: "App code must not import test code.",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "^tests/" },
    },
    {
      name: "app-not-to-harness",
      comment: "Only the harness and the tests use src/harness. The app does not ship it.",
      severity: "error",
      from: { path: "^src/", pathNot: "^src/harness/" },
      to: { path: "^src/harness/" },
    },
    {
      name: "ui-not-to-tauri",
      comment: "Components and the tray reach Tauri through the modules in src/, for example src/ipc.ts. They do not import @tauri-apps directly.",
      severity: "error",
      from: { path: "^src/(components|tray)/" },
      to: { path: "@tauri-apps/" },
    },
    {
      name: "i18n-not-to-ui",
      comment: "src/i18n holds the strings. It must not import components or the tray.",
      severity: "error",
      from: { path: "^src/i18n/" },
      to: { path: "^src/(components|tray)/" },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: "^(src-tauri|tools|dist)/" },
    tsConfig: { fileName: "tsconfig.json" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { exportsFields: ["exports"], conditionNames: ["import", "require", "node", "default", "types"] },
  },
};
