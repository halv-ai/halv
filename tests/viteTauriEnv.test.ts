import assert from "node:assert/strict";
import { test } from "node:test";
import { tauriBuildOptions } from "../vite.config.ts";

test("a Windows build targets chrome105", () => {
  assert.equal(tauriBuildOptions({ TAURI_ENV_PLATFORM: "windows" }).target, "chrome105");
});

test("a macOS build targets safari14", () => {
  assert.equal(tauriBuildOptions({ TAURI_ENV_PLATFORM: "darwin" }).target, "safari14");
});

test("a build without the Tauri CLI targets safari14", () => {
  assert.equal(tauriBuildOptions({}).target, "safari14");
});

test("the Tauri 1 variables have no effect", () => {
  assert.deepEqual(tauriBuildOptions({ TAURI_PLATFORM: "windows", TAURI_DEBUG: "true" }), {
    target: "safari14",
    minify: "esbuild",
    sourcemap: false,
  });
});

test("a debug build is not minified and has source maps", () => {
  assert.deepEqual(tauriBuildOptions({ TAURI_ENV_PLATFORM: "darwin", TAURI_ENV_DEBUG: "true" }), {
    target: "safari14",
    minify: false,
    sourcemap: true,
  });
});

test("a release build is minified and has no source maps", () => {
  // The Tauri CLI sets TAURI_ENV_DEBUG to "false" for a release build.
  assert.deepEqual(tauriBuildOptions({ TAURI_ENV_PLATFORM: "windows", TAURI_ENV_DEBUG: "false" }), {
    target: "chrome105",
    minify: "esbuild",
    sourcemap: false,
  });
});
