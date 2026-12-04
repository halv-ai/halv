import type {
  WalletStaleSession,
  WalletState,
} from "../accountWallet";
import type { ClaudeLocalUsageWindow } from "../providerPlanWindows";

const MINUTE_MS = 60_000;

/** The default harness wallet: Halv's own registry with no managed accounts. */
export function halvWalletState(): WalletState {
  return {
    claude: {
      activeId: null,
      systemDefault: { email: "auditor@example.com", plan: null },
      accounts: [],
    },
    codex: {
      activeId: null,
      systemDefault: { email: "auditor@example.com", plan: "pro" },
      accounts: [],
    },
    recovered: false,
  };
}

/** A native wallet with three Claude logins and one Codex login. */
export function nativeWalletState(): WalletState {
  const createdAt = new Date(0).toISOString();
  return {
    claude: {
      activeId: "native-claude-work",
      systemDefault: { email: "auditor@example.com", plan: "pro" },
      accounts: [
        {
          id: "native-claude-work",
          email: "dev@acme.example",
          organizationName: "Acme Inc.",
          plan: "max",
          folderMissing: false,
          managed: true,
          createdAt,
        },
        {
          id: "native-claude-personal",
          email: "auditor.personal@example.com",
          organizationName: null,
          plan: "pro",
          folderMissing: false,
          managed: true,
          createdAt,
        },
        {
          id: "native-claude-research",
          email: "research@lab.example",
          organizationName: "Research Lab",
          plan: "team",
          folderMissing: false,
          managed: true,
          createdAt,
        },
      ],
    },
    codex: {
      activeId: null,
      systemDefault: { email: "auditor@example.com", plan: "pro" },
      accounts: [
        {
          id: "native-codex-ops",
          email: "ops@acme.example",
          organizationName: "Acme Inc.",
          plan: "plus",
          folderMissing: false,
          managed: true,
          createdAt,
        },
      ],
    },
    recovered: false,
  };
}

/** Native usage is available only for the selected Claude account. */
export function nativeClaudeUsageWindows(accountId: string | null, nearLimit: boolean, nowMs: number): ClaudeLocalUsageWindow[] {
  const resetsIn = (minutes: number) => new Date(nowMs + minutes * MINUTE_MS).toISOString();
  if (accountId === "native-claude-work") {
    return [
      { label: "5h", usedPercent: nearLimit ? 92 : 13, resetsAt: resetsIn(nearLimit ? 41 : 234) },
      { label: "7d", usedPercent: nearLimit ? 63 : 41, resetsAt: resetsIn(9_060) },
    ];
  }
  if (accountId === "native-claude-personal") {
    return [
      { label: "5h", usedPercent: 8, resetsAt: resetsIn(131) },
      { label: "7d", usedPercent: 64, resetsAt: resetsIn(4_380) },
    ];
  }
  return [];
}

/** Saved external accounts stay in the list but cannot launch until sign-in. */
export function walletWithLegacyAccounts(connected: boolean): WalletState {
  const state = nativeWalletState();
  for (const provider of ["claude", "codex"] as const) {
    if (!connected) {
      state[provider].activeId = null;
      state[provider].systemDefault = { email: null, plan: null };
    }
    state[provider].accounts = state[provider].accounts.map((account) =>
      !connected || account.id === "native-claude-research"
        ? { ...account, needsSignIn: true, managed: false }
        : account,
    );
  }
  return state;
}

/** The active accounts after a native wallet switch. */
export function nativeRestartWalletState(): WalletState {
  const state = nativeWalletState();
  state.codex.accounts.push({
    id: "native-codex-lab",
    email: "lab@acme.example",
    organizationName: "Acme Inc.",
    plan: "pro",
    folderMissing: false,
    managed: true,
    createdAt: new Date(0).toISOString(),
  });
  state.codex.activeId = "native-codex-lab";
  return state;
}

/** The panes that still run the old accounts in `nativeRestartWalletState`. */
export function nativeRestartStaleSessions(ids: {
  codex: string;
  claude: string;
}): WalletStaleSession[] {
  return [
    {
      sessionId: ids.codex,
      provider: "codex",
      previousAccountId: "native-codex-ops",
      nextAccountId: "native-codex-lab",
    },
    {
      sessionId: ids.claude,
      provider: "claude",
      previousAccountId: "native-claude-personal",
      nextAccountId: "native-claude-work",
    },
  ];
}

/**
 * The wallet of `src-tauri/src/wallet/tests/fixtures/wallet-1.0.6.json`
 * after an upgrade: the active Claude account used an Orca folder, so it
 * must sign in again. With `otherConnected`, the native Codex account stays
 * active. Without it, Codex runs no account.
 */
export function wallet106State(otherConnected: boolean): WalletState {
  const createdAt = "2026-11-20T14:03:11+00:00";
  const legacy = {
    email: "legacy@example.com",
    folderMissing: false,
    managed: false,
    needsSignIn: true,
    createdAt,
  };
  return {
    claude: {
      activeId: "legacy-claude",
      systemDefault: { email: null, plan: null },
      accounts: [{ ...legacy, id: "legacy-claude", organizationName: "Legacy Org", plan: null }],
    },
    codex: {
      activeId: otherConnected ? "native-codex" : null,
      systemDefault: { email: null, plan: null },
      accounts: [
        {
          id: "native-codex",
          email: "native@example.com",
          organizationName: null,
          plan: "plus",
          folderMissing: false,
          managed: true,
          createdAt,
        },
        { ...legacy, id: "legacy-codex", organizationName: null, plan: null },
      ],
    },
    recovered: false,
  };
}

/** `wallet106State` after the Claude account signed in again in Halv. */
export function wallet106SignedInAgainState(): WalletState {
  const state = wallet106State(true);
  state.claude.accounts = state.claude.accounts.map((account) => ({
    ...account,
    plan: "max",
    managed: true,
    needsSignIn: false,
  }));
  return state;
}

/** The pane that still runs the old sign-in of the same Claude account. */
export function wallet106SignedInAgainStaleSessions(claudeSessionId: string): WalletStaleSession[] {
  return [
    {
      sessionId: claudeSessionId,
      provider: "claude",
      previousAccountId: "legacy-claude",
      nextAccountId: "legacy-claude",
    },
  ];
}
