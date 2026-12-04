// Active wallet accounts that must sign in again in Halv. Halv 1.0.7 and
// later do not use the CLI folders of Orca. An active account that used such
// a folder stays active, but no agent can launch with it until a targeted
// sign-in in Halv replaces the link. These helpers keep that account
// visible: the notice, the status bar pill and the "+" menu offer the
// sign-in instead of hiding the provider.
import {
  WALLET_PROVIDERS,
  walletProviderName,
  type WalletAccount,
  type WalletProvider,
  type WalletProviderState,
  type WalletState,
} from "./accountWallet.ts";
import type { Translate } from "./i18n/runtime.tsx";

export type WalletReconnectTarget = {
  provider: WalletProvider;
  account: WalletAccount;
};

/** The active account of a provider when it must sign in again, else null. */
export function activeAccountNeedingSignIn(
  state: WalletProviderState,
): WalletAccount | null {
  if (state.activeId === null) return null;
  const account = state.accounts.find((entry) => entry.id === state.activeId);
  return account?.needsSignIn ? account : null;
}

/** The active accounts that must sign in again, in provider order. */
export function walletReconnectTargets(state: WalletState): WalletReconnectTarget[] {
  return WALLET_PROVIDERS.flatMap((provider) => {
    const account = activeAccountNeedingSignIn(state[provider]);
    return account ? [{ provider, account }] : [];
  });
}

/** The wallet provider of an agent kind, or null for other agents. */
export function walletProviderForAgent(agentKind: string): WalletProvider | null {
  return agentKind === "claude" || agentKind === "codex" ? agentKind : null;
}

/** The target of a sign-in for an agent whose active account needs one. */
export function reconnectTargetForAgent(
  state: WalletState,
  agentKind: string,
): WalletReconnectTarget | null {
  const provider = walletProviderForAgent(agentKind);
  if (!provider) return null;
  const account = activeAccountNeedingSignIn(state[provider]);
  return account ? { provider, account } : null;
}

/**
 * The provider connections of the status bar. A provider whose active
 * account must sign in again keeps its pill, so the user can sign in there.
 */
export function withReconnectProviders<T extends Record<WalletProvider, boolean>>(
  connections: T,
  state: WalletState,
): T {
  const targets = walletReconnectTargets(state);
  if (targets.length === 0) return connections;
  const next = { ...connections };
  for (const { provider } of targets) next[provider] = true;
  return next;
}

// Rust `sign_in_required` (src-tauri/src/wallet/mod.rs) returns this English
// text when a launch uses an account that must sign in again.
const SIGN_IN_REQUIRED_PATTERN =
  /^Sign in to this (Claude|Codex) account in Halv before you use it\./;

/**
 * The text of an error for the user. The sign-in error of Rust is English,
 * so Halv translates it here. Other errors stay as they are.
 */
export function walletErrorText(message: string, t: Translate): string {
  const match = SIGN_IN_REQUIRED_PATTERN.exec(message);
  if (!match) return message;
  const provider: WalletProvider = match[1] === "Claude" ? "claude" : "codex";
  return t(
    "Sign in to this {provider} account in Halv before you use it.",
    { provider: walletProviderName(provider) },
  );
}
