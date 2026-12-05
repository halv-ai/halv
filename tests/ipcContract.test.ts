import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import { commandNames } from "../src/ipc.ts";
import { createUxAuditHarnessMock, fixtureCommandHandlers } from "../src/harness/mock-ipc.ts";
import { readHarnessSelection } from "../src/harness/states.ts";
import type { WalletState } from "../src/accountWallet.ts";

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

test("the frontend IPC omits retired wallet commands", () => {
  for (const name of ["wallet_orca_import", "preferences_set_accounts_owner", "wallet_usage"]) {
    assert.ok(!(commandNames as readonly string[]).includes(name), name);
    assert.ok(!Object.hasOwn(fixtureCommandHandlers, name), name);
  }
});

test("fixture transport handles every contract command", () => {
  assert.deepEqual(
    Object.keys(fixtureCommandHandlers).sort(),
    [...commandNames].sort(),
  );
});

test("fixture signs in to a retained external account without changing its id or list position", async () => {
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=wallet-legacy"));
  const before = await mock.invoke<WalletState>("wallet_list");
  const placeholder = before.claude.accounts.find((account) => account.needsSignIn);
  assert.ok(placeholder);
  assert.equal(placeholder.managed, false);
  await assert.rejects(mock.invoke("wallet_select", { provider: "claude", accountId: placeholder.id }), /Sign in/);
  const events: WalletState[] = [];
  mock.subscribe("wallet-changed", (changed) => events.push(changed as WalletState));
  const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
  const { state, added } = await mock.invoke<{ state: WalletState; added: boolean }>("wallet_add_finish", { provider: "claude", pendingId, targetAccountId: placeholder.id });
  assert.equal(added, true);
  assert.deepEqual(events, [state]);
  // As in Rust, the account keeps its id and its place in the list.
  assert.notEqual(pendingId, placeholder.id);
  assert.equal(state.claude.activeId, placeholder.id);
  assert.equal(state.claude.accounts.length, 3);
  assert.deepEqual(
    state.claude.accounts.map((account) => account.id),
    before.claude.accounts.map((account) => account.id),
  );
  const account = state.claude.accounts.find((account) => account.id === placeholder.id);
  assert.equal(account?.email, placeholder.email);
  assert.ok(!account?.needsSignIn);
  assert.equal(account?.managed, true);
});

test("fixture resumes an explicit Claude pane by its previous terminal ID, not the active account", async (t: TestContext) => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { search: "" } } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });
  const mock = createUxAuditHarnessMock(readHarnessSelection("?scenario=normal"));
  async function addClaudeAccount() {
    const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
    await mock.invoke("wallet_add_finish", { provider: "claude", pendingId });
    return pendingId;
  }
  const pinnedId = await addClaudeAccount();
  const activeId = await addClaudeAccount();
  const create = (args: Record<string, unknown> = {}) => mock.invoke<{
    id: string; cliSessionId: string; accountId?: string; pinnedAccountId?: string;
  }>("agent_terminal_create", {
    agentKind: "claude", lane: { kind: "claudeSubscription" }, cwd: "/tmp/project", ...args,
  });
  const original = await create({ accountId: pinnedId });
  assert.equal(original.pinnedAccountId, pinnedId);
  const resumed = await create({ previousSessionId: original.id, resumeCliSessionId: original.cliSessionId });
  assert.equal(resumed.pinnedAccountId, pinnedId);
  assert.equal(resumed.cliSessionId, original.cliSessionId);

  const system = await create({ accountId: "system" });
  assert.equal(system.pinnedAccountId, "system");
  const continued = await create({
    previousSessionId: original.id,
    resumeCliSessionId: original.cliSessionId,
    accountId: activeId,
    limitContinuation: "resume",
    limitRefusalUuid: "fixture-refusal-uuid",
  });
  assert.equal(continued.pinnedAccountId, activeId);

  const implicit = await create();
  assert.equal(implicit.accountId, activeId);
  assert.equal(implicit.pinnedAccountId, undefined);
  const older = await create({ previousSessionId: "legacy-id", resumeCliSessionId: "legacy-cli-id" });
  assert.equal(older.accountId, activeId);
  assert.equal(older.pinnedAccountId, undefined);

  await mock.invoke("wallet_remove", { provider: "claude", accountId: pinnedId });
  await assert.rejects(create({ previousSessionId: resumed.id, resumeCliSessionId: resumed.cliSessionId }),
    { message: "pinned_claude_account_unavailable" });
  const wallet = await mock.invoke<WalletState>("wallet_list");
  assert.equal(wallet.claude.activeId, activeId);
});

test("fixture Add account signs the CLI lane in, as Rust does", async () => {
  // A profile with ChatGPT only: no Claude login before the first account.
  const mock = createUxAuditHarnessMock(readHarnessSelection("?state=chat-chatgpt-only"));
  type Lanes = { agentKind: string; lanes: { kind: string; loggedIn: boolean | null }[] }[];
  const claudeLogin = async () =>
    (await mock.invoke<Lanes>("agent_session_lane_options"))
      .find((agent) => agent.agentKind === "claude")
      ?.lanes.find((lane) => lane.kind === "claudeSubscription")?.loggedIn;
  assert.equal(await claudeLogin(), false);
  const { pendingId } = await mock.invoke<{ pendingId: string }>("wallet_add_launch", { provider: "claude" });
  const { state } = await mock.invoke<{ state: WalletState }>("wallet_add_finish", { provider: "claude", pendingId });
  assert.equal(state.claude.activeId, pendingId);
  assert.equal(await claudeLogin(), true);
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
