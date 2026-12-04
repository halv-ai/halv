import assert from "node:assert/strict";
import test from "node:test";
import { isAccountSignedInAgain } from "../src/accountRestart.ts";
import type { WalletAccount, WalletState } from "../src/accountWallet.ts";
import {
  activeAccountNeedingSignIn,
  reconnectTargetForAgent,
  walletErrorText,
  walletReconnectTargets,
  withReconnectProviders,
} from "../src/walletReconnect.ts";

function account(id: string, needsSignIn = false): WalletAccount {
  return {
    id,
    email: `${id}@example.com`,
    organizationName: null,
    plan: null,
    folderMissing: false,
    managed: !needsSignIn,
    needsSignIn,
    createdAt: "2026-11-20T14:03:11+00:00",
  };
}

// The wallet of src-tauri/src/wallet/tests/fixtures/wallet-1.0.6.json after
// the upgrade: the active Claude account used an Orca folder.
function wallet106(): WalletState {
  return {
    claude: {
      activeId: "legacy-claude",
      systemDefault: { email: null, plan: null },
      accounts: [account("legacy-claude", true)],
    },
    codex: {
      activeId: "native-codex",
      systemDefault: { email: null, plan: null },
      accounts: [account("native-codex"), account("legacy-codex", true)],
    },
    recovered: false,
  };
}

test("only an active account that must sign in again is a reconnect target", () => {
  const state = wallet106();
  assert.equal(activeAccountNeedingSignIn(state.claude)?.id, "legacy-claude");
  // A listed legacy account that is not active is no target.
  assert.equal(activeAccountNeedingSignIn(state.codex), null);
  assert.deepEqual(
    walletReconnectTargets(state).map(({ provider, account }) => [provider, account.id]),
    [["claude", "legacy-claude"]],
  );
  // System default is never a target.
  state.claude.activeId = null;
  assert.deepEqual(walletReconnectTargets(state), []);
});

test("an agent maps to its wallet provider only for Claude and Codex", () => {
  const state = wallet106();
  assert.equal(reconnectTargetForAgent(state, "claude")?.account.id, "legacy-claude");
  assert.equal(reconnectTargetForAgent(state, "codex"), null);
  assert.equal(reconnectTargetForAgent(state, "kimi"), null);
  state.codex.activeId = "legacy-codex";
  assert.equal(reconnectTargetForAgent(state, "codex")?.provider, "codex");
});

test("the status bar keeps the pill of a provider whose active account must sign in again", () => {
  const connections = { claude: false, codex: true, kimi: false, glm: false, grok: false };
  assert.deepEqual(withReconnectProviders(connections, wallet106()), { ...connections, claude: true });
  const native = wallet106();
  native.claude.activeId = null;
  // No target: the same object, so no new reads start.
  assert.equal(withReconnectProviders(connections, native), connections);
});

test("the sign-in error of Rust is translated, and other errors stay as they are", () => {
  const t = (message: string, values?: Record<string, string>) =>
    `T:${message.replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? "")}`;
  assert.equal(
    walletErrorText(
      "Sign in to this Claude account in Halv before you use it. Select Sign in beside the account.",
      t,
    ),
    "T:Sign in to this Claude account in Halv before you use it.",
  );
  assert.equal(
    walletErrorText(
      "Sign in to this Codex account in Halv before you use it. Select Sign in beside the account.",
      t,
    ),
    "T:Sign in to this Codex account in Halv before you use it.",
  );
  assert.equal(walletErrorText("claude connection was not completed", t), "claude connection was not completed");
});

test("a pane that runs an old sign-in of the same account is a sign-in again, not a switch", () => {
  assert.equal(isAccountSignedInAgain({ previousAccountId: "legacy-claude", nextAccountId: "legacy-claude" }), true);
  assert.equal(isAccountSignedInAgain({ previousAccountId: "a", nextAccountId: "b" }), false);
  // System default to System default is no sign-in again.
  assert.equal(isAccountSignedInAgain({ previousAccountId: null, nextAccountId: null }), false);
  assert.equal(isAccountSignedInAgain({ previousAccountId: null, nextAccountId: "a" }), false);
});
