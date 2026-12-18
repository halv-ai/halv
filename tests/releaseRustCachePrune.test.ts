import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../.github/scripts/prune-release-rust-cache.sh", import.meta.url));
const unix = { skip: process.platform === "win32" };
const TRIPLE = "aarch64-apple-darwin";

// What a release build leaves: dependencies, the Halv crates, bundles, updater files and job files.
const APP_TREE = [
  "CACHEDIR.TAG",
  ".rustc_info.json",
  "release/.cargo-lock",
  "release/deps/libserde-0a1b.rlib",
  "release/deps/serde_derive-0a1b.dylib",
  "release/build/ring-0a1b/out/libring.a",
  "release/.fingerprint/serde-0a1b/lib-serde",
  "release/build/halv-0a1b/out/permissions.json",
  "release/.fingerprint/halv-0a1b/bin-halv",
  "release/build-script-build",
  `${TRIPLE}/CACHEDIR.TAG`,
  `${TRIPLE}/release/.cargo-lock`,
  `${TRIPLE}/release/deps/libtauri-2c3d.rlib`,
  `${TRIPLE}/release/deps/tauri-2c3d.d`,
  `${TRIPLE}/release/build/objc2-2c3d/out/generated.rs`,
  `${TRIPLE}/release/.fingerprint/tauri-2c3d/lib-tauri`,
  `${TRIPLE}/release/deps/halv-2c3d`,
  `${TRIPLE}/release/deps/libhalv_lib-2c3d.rlib`,
  `${TRIPLE}/release/deps/libhalv_remote-2c3d.rlib`,
  `${TRIPLE}/release/deps/halv_supervisor-2c3d`,
  `${TRIPLE}/release/.fingerprint/halv-remote-2c3d/lib-halv_remote`,
  `${TRIPLE}/release/halv`,
  `${TRIPLE}/release/halv.d`,
  `${TRIPLE}/release/incremental/halv-2c3d/s-1/dep-graph.bin`,
  `${TRIPLE}/release/bundle/dmg/Halv_1.4.1_aarch64.dmg`,
  `${TRIPLE}/release/bundle/macos/Halv.app/Contents/MacOS/halv`,
  `${TRIPLE}/release/bundle/macos/Halv.app.tar.gz`,
  `${TRIPLE}/release/bundle/macos/Halv.app.tar.gz.sig`,
  "headroom-runtime-manifests/runtime-files.signed.sha256.json",
  "halv-upload-response.json",
];
const APP_KEPT = [
  "CACHEDIR.TAG",
  "release/.fingerprint/serde-0a1b/lib-serde",
  "release/build/ring-0a1b/out/libring.a",
  "release/deps/libserde-0a1b.rlib",
  "release/deps/serde_derive-0a1b.dylib",
  `${TRIPLE}/CACHEDIR.TAG`,
  `${TRIPLE}/release/.fingerprint/tauri-2c3d/lib-tauri`,
  `${TRIPLE}/release/build/objc2-2c3d/out/generated.rs`,
  `${TRIPLE}/release/deps/libtauri-2c3d.rlib`,
  `${TRIPLE}/release/deps/tauri-2c3d.d`,
].sort();
const SUPERVISOR_TREE = [
  "CACHEDIR.TAG",
  `${TRIPLE}/release/deps/libportable_pty-4e5f.rlib`,
  `${TRIPLE}/release/deps/halv_supervisor-4e5f`,
  `${TRIPLE}/release/halv-supervisor`,
];
const SUPERVISOR_KEPT = ["CACHEDIR.TAG", `${TRIPLE}/release/deps/libportable_pty-4e5f.rlib`];

function files(dir: string): string[] {
  const found: string[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      if (statSync(child).isDirectory()) walk(child);
      else found.push(relative(dir, child));
    }
  };
  walk(dir);
  return found.sort();
}

function prune({ readOnly = [] as string[], extra = [] as string[], stubRm = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rust-cache-prune-"));
  const app = join(root, "src-tauri", "target");
  const supervisor = join(root, "src-tauri", "supervisor", "target");
  const write = (base: string, path: string) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), "fixture\n");
  };
  try {
    for (const path of [...APP_TREE, ...extra]) write(app, path);
    for (const path of SUPERVISOR_TREE) write(supervisor, path);
    for (const path of readOnly) chmodSync(join(app, path), 0o555);
    const bin = join(root, "bin");
    mkdirSync(bin);
    if (stubRm) {
      // A deletion that fails without a word, like rust-cache's own cleanup.
      writeFileSync(join(bin, "rm"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    const result = spawnSync("bash", [script, app, supervisor, join(root, "missing", "target")], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: root },
    });
    assert.ifError(result.error);
    return { result, appFiles: files(app), supervisorFiles: files(supervisor) };
  } finally {
    spawnSync("chmod", ["-R", "u+w", root]);
    rmSync(root, { recursive: true, force: true });
  }
}

test("keeps only compiled dependencies in both target trees", unix, () => {
  const { result, appFiles, supervisorFiles } = prune();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(appFiles, APP_KEPT);
  assert.deepEqual(supervisorFiles, SUPERVISOR_KEPT);
  assert.match(result.stdout, /hold only compiled dependencies/);
  assert.match(result.stdout, /No Rust target directory at .*missing/);
});

test("removes a DMG from a read-only bundle directory", unix, () => {
  const { result, appFiles } = prune({ readOnly: [`${TRIPLE}/release/bundle/dmg`] });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(appFiles, APP_KEPT);
});

test("fails and lists what is left when a deletion fails", unix, () => {
  const { result, appFiles } = prune({ stubRm: true });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /::error::The Rust cache would keep \d+ release file\(s\)/);
  assert.match(result.stderr, /bundle\/dmg\/Halv_1\.4\.1_aarch64\.dmg|release\/bundle$/m);
  assert.ok(appFiles.includes(`${TRIPLE}/release/bundle/dmg/Halv_1.4.1_aarch64.dmg`));
});

test("fails on a release file inside a kept dependency directory", unix, () => {
  const { result } = prune({ extra: [`${TRIPLE}/release/build/objc2-2c3d/out/Halv.app.tar.gz.sig`] });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /out\/Halv\.app\.tar\.gz\.sig$/m);
});

test("refuses to run without a target directory", unix, () => {
  const result = spawnSync("bash", [script], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage/);
});
