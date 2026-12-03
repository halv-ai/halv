import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { commandNames } from "../src/ipc.ts";
import { createUxAuditHarnessMock, fixtureCommandHandlers } from "../src/harness/mock-ipc.ts";
import { readHarnessSelection } from "../src/harness/states.ts";
import type { WalletOrcaImportResult, WalletState } from "../src/accountWallet.ts";
import type { AppPreferences } from "../src/types.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = path.join(root, "src");

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const resolved = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        return resolved === path.join(sourceRoot, "harness")
          ? []
          : sourceFiles(resolved);
      }
      return /\.tsx?$/.test(entry.name) && resolved !== path.join(sourceRoot, "ipc.ts")
        ? [resolved]
        : [];
    }),
  );
  return files.flat();
}

test("production source does not import raw Tauri invoke", async () => {
  const offenders: string[] = [];
  for (const file of await sourceFiles(sourceRoot)) {
    const source = await readFile(file, "utf8");
    if (
      /import\s*\{[^}]*\binvoke\b[^}]*\}\s*from\s*["']@tauri-apps\/api(?:\/[^"']+)?["']/.test(
        source,
      )
    ) {
      offenders.push(path.relative(root, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test("fixture transport handles every contract command", () => {
  assert.deepEqual(
    Object.keys(fixtureCommandHandlers).sort(),
    [...commandNames].sort(),
  );
});

test("checkpoint preview and restore fixtures return the line-ending changes list", async () => {
  const mock = createUxAuditHarnessMock(readHarnessSelection(""));
  const args = { checkpointId: "test-checkpoint" };
  const preview = { ...args, modified: [], created: [], deleted: [], lineEndingChanges: [] };
  assert.deepEqual(await mock.invoke("agent_session_checkpoint_preview", args), preview);
  assert.deepEqual(await mock.invoke("agent_session_checkpoint_restore", args), {
    ...preview,
    safetyCheckpointId: "harness-safety-checkpoint",
  });
});

test("fixture imports saved Orca data without Orca installed and emits the changed wallet", async () => {
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=orca-import"));
  const before = await mock.invoke<WalletState>("wallet_list");
  assert.equal(before.store, "halv");
  assert.equal(before.orcaImport, true);
  const preferences = () => mock.invoke<AppPreferences>("preferences_get");
  assert.equal((await preferences()).accounts?.owner, null);

  const states: unknown[] = [];
  const unsubscribe = mock.subscribe("wallet-changed", (state) => states.push(state));
  try {
    const imported = await mock.invoke<WalletOrcaImportResult>("wallet_orca_import");
    assert.deepEqual(imported.counts, { linked: 3, needsSignIn: 1, unchanged: 0 });
    assert.deepEqual(states, [imported.state]);
    assert.equal((await preferences()).accounts?.owner, "halv");
    assert.equal(imported.state.claude.activeId, before.claude.activeId);
    assert.equal(imported.state.claude.accounts.filter((account) => account.linked).length, 2);
    assert.equal(imported.state.codex.accounts[0].linked, true);
    const placeholder = imported.state.claude.accounts.find((account) => account.needsSignIn);
    assert.ok(placeholder);
    await assert.rejects(mock.invoke("wallet_select", { provider: "claude", accountId: placeholder.id }));
    const repeated = await mock.invoke<WalletOrcaImportResult>("wallet_orca_import");
    assert.deepEqual(repeated.counts, { linked: 0, needsSignIn: 0, unchanged: 4 });
  } finally {
    unsubscribe();
  }
});

test("fixture uses the usual add-account flow to sign in to an imported placeholder", async () => {
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=orca-import"));
  const imported = await mock.invoke<WalletOrcaImportResult>("wallet_orca_import");
  const placeholder = imported.state.claude.accounts.find((account) => account.needsSignIn);
  assert.ok(placeholder);
  const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
  const { state, added } = await mock.invoke<{ state: WalletState; added: boolean }>("wallet_add_finish", { provider: "claude", pendingId, targetAccountId: placeholder.id });
  assert.equal(added, true);
  // As in Rust, the account keeps its id and its place in the list.
  assert.notEqual(pendingId, placeholder.id);
  assert.equal(state.claude.activeId, placeholder.id);
  assert.equal(state.claude.accounts.length, 3);
  assert.deepEqual(
    state.claude.accounts.map((account) => account.id),
    imported.state.claude.accounts.map((account) => account.id),
  );
  const account = state.claude.accounts.find((account) => account.id === placeholder.id);
  assert.equal(account?.email, placeholder.email);
  assert.ok(!account?.needsSignIn);
});

test("Rust registers every contract command", async () => {
  const source = await readFile(path.join(root, "src-tauri/src/lib.rs"), "utf8");
  const handler = source.match(/generate_handler!\s*\[([\s\S]*?)\]\s*\)/);
  assert.ok(handler, "src-tauri/src/lib.rs must contain generate_handler![...]");
  const registered = new Set(
    handler[1]
      .split(",")
      .map((entry) => entry.replace(/\/\/.*$/gm, "").trim())
      .filter(Boolean)
      .map((entry) => entry.split("::").at(-1)),
  );
  const missing = commandNames.filter((name) => !registered.has(name));
  assert.deepEqual(missing, []);
});
