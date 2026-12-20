import { ipc } from "../ipc";
import { ignoreHeldActivation } from "../keyboardGuards";
import type { KeyboardShortcutOverrides } from "../shortcuts";
import type { AccountAuthStatus } from "../types";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { launchAgentLogin, listAgentSessionLaneOptions, probeAgentSessions, probeForAgent, type AgentSessionProbe, type AgentSessionLaneOptions } from "../agentSessions";
import { useT } from "../i18n/runtime";
import { useAgentCliInstall } from "../useAgentCliInstall";
import { type WalletAccount, type WalletProvider } from "../accountWallet";
import { ACCOUNT_SWAP_NOTICE_PERCENT, accountSwapSetting } from "../accountSwap";
import { AUTO_ROTATION_MAX_PERCENT, AUTO_ROTATION_MIN_START_PERCENT, autoRotationSetting, rotationCloudCardVisible, type AutoRotationSettings } from "../accountAutoRotation";
import { autoContinueSetting } from "../agentAutoContinue";
import { featureFlagStore } from "../featureFlags";
import { cloudAccess } from "../halvCloud.ts";
import { HalvCloudCard } from "./HalvCloudCard";
import { AccountWalletList, useWalletSnapshot } from "./AccountWallet";
import { reconnectTargetForAgent, walletErrorText } from "../walletReconnect";
import { TerminalPanel } from "./TerminalPanel";
import { useSignInTerminal } from "../signInTerminal";
import { useWalletSignIn, WalletSignInPanel } from "./WalletSignIn";

type ConnectableAgent = "antigravity" | "claude" | "codex" | "gemini";

const providerConfig: Record<
  ConnectableAgent,
  { install: string; name: string }
> = {
  antigravity: {
    install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    name: "Antigravity CLI",
  },
  claude: {
    install: "npm i -g @anthropic-ai/claude-code",
    name: "Claude Code",
  },
  codex: {
    install: "npm i -g @openai/codex",
    name: "Codex",
  },
  gemini: {
    install: "npm i -g @google/gemini-cli",
    name: "Gemini CLI",
  },
};

function cliSubscriptionReady(lanes: AgentSessionLaneOptions, agent: ConnectableAgent) {
  const kind = agent === "codex" ? "codexChatGpt" : agent === "claude" ? "claudeSubscription" : "custom";
  return lanes.find((option) => option.agentKind === agent)?.lanes.some((lane) => lane.kind === kind && lane.loggedIn === true) ?? false;
}

/** Opens Connections from outside Settings. It can also start an account sign-in. */
export type SettingsConnectionsRequest = {
  signal: number;
  add: { provider: WalletProvider; target?: WalletAccount } | null;
};

type Props = {
  // The Halv account. Automatic rotation is part of Halv Cloud (ADR 0021).
  account: AccountAuthStatus | null;
  onAccountStatusChange: (status: AccountAuthStatus) => void;
  onHalvSignIn: () => void;
  chatGptConnected: boolean;
  chatGptPending: boolean;
  logoutPending: boolean;
  onChatGptLogin: () => void;
  onChatGptLogout: () => void;
  onConnectionsChanged: (acpCommand?: string) => void;
  // The terminal list changed (the sidebar lists terminals).
  onTerminalSessionsChanged?: () => void;
  // A provider whose account sign-in starts when the probe is ready.
  walletAddRequest?: SettingsConnectionsRequest["add"];
  onWalletAddRequestHandled?: () => void;
};

export function SettingsConnections(props: Props) {
  const t = useT();
  const descriptions: Record<ConnectableAgent, string> = {
    antigravity: t(
      "Detached panes reconnect. Automatic conversation recovery after process exit is unavailable.",
    ),
    claude: t("Use your Claude subscription in Claude Code terminals."),
    codex: t("Use your ChatGPT subscription in Codex terminals."),
    gemini: t("Use your Google account in Gemini CLI terminals."),
  };
  const { acpProvider } = useSyncExternalStore(featureFlagStore.subscribe, featureFlagStore.getSnapshot, featureFlagStore.getSnapshot);
  const [acpCommand, setAcpCommand] = useState<string | null>(null);
  const [probe, setProbe] = useState<AgentSessionProbe | null>(null);
  const [lanes, setLanes] = useState<AgentSessionLaneOptions>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<ConnectableAgent | null>(null);
  const installer = useAgentCliInstall();
  const [shortcutOverrides, setShortcutOverrides] = useState<KeyboardShortcutOverrides>({});
  const walletSnapshot = useWalletSnapshot();
  const walletVersion = walletSnapshot.version;
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [nextProbe, nextLanes, preferences] = await Promise.all([probeAgentSessions(), listAgentSessionLaneOptions(), ipc.preferences.get()]);
      setShortcutOverrides(preferences.keyboardShortcuts);
      setAcpCommand(preferences.acpCommand ?? "");
      setProbe(nextProbe);
      setLanes(nextLanes);
      setError(null);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  // The login terminal of Connect. When it ends, the connection state can
  // have changed.
  const connectLoginRef = useRef<HTMLDivElement>(null);
  const connectLogin = useSignInTerminal({
    onEnd: () => {
      void refresh();
      props.onConnectionsChanged();
    },
    onForgotten: () => props.onTerminalSessionsChanged?.(),
  });

  // The Connect panel opens below the cards, often below the fold. Bring
  // it into view, so a login that fails shows without a scroll.
  useEffect(() => {
    if (connectLogin.sessionId) connectLoginRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [connectLogin.sessionId]);

  useEffect(() => {
    void refresh();
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  // A wallet switch changes which login the lanes report.
  const walletVersionSeen = useRef(walletVersion);
  useEffect(() => {
    if (walletVersionSeen.current === walletVersion) return;
    walletVersionSeen.current = walletVersion;
    void refresh();
  }, [refresh, walletVersion]);

  const walletSignIn = useWalletSignIn({
    prepare: async (provider) => !!probeForAgent(probe, provider)?.found || await installer.install(provider),
    onConnectionsChanged: props.onConnectionsChanged,
    onTerminalSessionsChanged: props.onTerminalSessionsChanged,
  });

  // The status bar asks for a sign-in. The install check needs the probe.
  const { walletAddRequest, onWalletAddRequestHandled } = props;
  useEffect(() => {
    if (!walletAddRequest || loading || !probe || walletSignIn.busy) return;
    onWalletAddRequestHandled?.();
    void walletSignIn.start(walletAddRequest.provider, walletAddRequest.target);
    // The request starts once the probe is ready.
  }, [loading, probe, walletAddRequest, walletSignIn.busy]);

  async function connect(agent: ConnectableAgent) {
    // The active account must sign in again in Halv. A plain login of the
    // CLI cannot launch with it, so the targeted sign-in runs instead.
    const reconnect = reconnectTargetForAgent(walletSnapshot.state, agent);
    if (reconnect) {
      setError(null);
      void walletSignIn.start(reconnect.provider, reconnect.account);
      return;
    }
    setPending(agent);
    setError(null);
    try {
      if (!probeForAgent(probe, agent)?.found) {
        if (agent === "codex" || agent === "claude") {
          if (!(await installer.install(agent))) return;
        } else {
          const config = providerConfig[agent];
          setError(t("{name} was not found. Install it with: {command}", { name: config.name, command: config.install }));
          return;
        }
      }
      // The install can finish just before this panel unmounts.
      if (!mountedRef.current) return;
      const result = await launchAgentLogin(agent);
      if (result) connectLogin.start(result);
      await refresh();
      props.onConnectionsChanged();
    } catch (cause) {
      setError(walletErrorText(cause instanceof Error ? cause.message : String(cause), t));
    } finally {
      setPending(null);
    }
  }

  const busy = pending !== null || props.chatGptPending || props.logoutPending ||
    walletSignIn.busy;
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><button type="button" className="text-xs text-content-muted hover:text-content-primary disabled:opacity-50" onClick={() => void refresh()} disabled={loading || busy}>{t("Refresh")}</button></div>
      {/* The sign-in of a new account shows above the provider cards. The
          save adds a row to the wallet list of a card, and WKWebView has no
          scroll anchoring. Below the cards, that growth moved
          "Connect ChatGPT" into the place of "Save account". Here, the card
          headers take that place after the save, and they have no action. */}
      <WalletSignInPanel signIn={walletSignIn} shortcutOverrides={shortcutOverrides} />
      <div className="settings-provider-grid">
        {(["codex", "claude", "gemini", "antigravity"] as const).map((agent) => {
          const ready = cliSubscriptionReady(lanes, agent);
          const config = providerConfig[agent];
          const name = config.name;
          // The card action signs in the active wallet account again.
          const walletAgent = agent === "codex" || agent === "claude";
          return (
            <section className={`settings-provider-card settings-provider-${agent}`} key={agent} aria-label={name}>
              <div className="flex items-center justify-between gap-3">
                <span className="settings-provider-mark" aria-hidden="true">{agent === "codex" ? <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="m8 6-6 6 6 6m8-12 6 6-6 6M14 3l-4 18" /></svg> : agent === "gemini" ? <span className="text-2xl text-sky-400">✦</span> : agent === "antigravity" ? <span className="text-2xl font-semibold">A</span> : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><path d="M12 1v22M1 12h22M4.2 4.2l15.6 15.6M4.2 19.8 19.8 4.2M7.8 1.8l8.4 20.4M1.8 7.8l20.4 8.4M1.8 16.2l20.4-8.4M7.8 22.2l8.4-20.4" /></svg>}</span>
                <span className={`settings-connection-state ${ready ? "is-ready" : ""}`}><span aria-hidden="true" />{loading ? t("Checking…") : ready ? t("Connected") : t("Not connected")}</span>
              </div>
              <div className="mt-4"><h4 className="font-semibold text-content-primary">{name}</h4><p className="mt-1 text-xs leading-5 text-content-muted">{descriptions[agent]}</p></div>
              {walletAgent ? <AccountWalletList provider={agent} disabled={busy || loading} onAdd={(provider, target) => void walletSignIn.start(provider, target)} /> : null}
              <button type="button" className="settings-provider-action" disabled={busy || loading || !probe} onClick={() => void connect(agent)}>
                {pending === agent ? t("Connecting…") : ready ? (walletAgent ? t("Reconnect") : t("Switch account")) : !probeForAgent(probe, agent)?.found ? (agent === "gemini" || agent === "antigravity" ? t("Installation instructions") : t("Install & connect")) : t("Connect")}
              </button>
            </section>
          );
        })}
      </div>
      <p className="text-xs leading-5 text-content-muted">{t("Your AI subscriptions are separate from your Halv plan.")}</p>
      <AccountSwitchSettings account={props.account} onAccountStatusChange={props.onAccountStatusChange} onHalvSignIn={props.onHalvSignIn} />
      {acpProvider && acpCommand !== null ? (
        <div className="space-y-2 text-sm">
          <label className="block font-medium text-content-primary" htmlFor="acp-command">{t("ACP agent command")}</label>
          <input
            id="acp-command"
            className="w-full rounded-lg border border-surface-border bg-transparent px-3 py-2 font-mono text-sm"
            aria-describedby="acp-help"
            placeholder="gemini --experimental-acp"
            spellCheck={false}
            value={acpCommand}
            onChange={(event) => setAcpCommand(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (ignoreHeldActivation(event)) return;
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            onBlur={() => {
              void ipc.preferences.setAcpCommand({ acpCommand }).then((saved) => {
                setError(null);
                props.onConnectionsChanged(saved.acpCommand);
              }).catch((cause) => setError(String(cause)));
            }}
          />
          <p id="acp-help" className="text-xs text-content-muted">{t("Halv starts this command and talks to it over the Agent Client Protocol.")}</p>
        </div>
      ) : null}
      <TerminalAutoContinueSetting />
      {installer.progress ? <p className="text-xs text-content-muted" role="status">{installer.progress.line}</p> : null}
      {error || installer.error ? <p className="text-xs text-danger" role="alert">{error || installer.error?.message}</p> : null}
      <section className="settings-chat-connection">
        <div><h4 className="text-sm font-medium text-content-primary">{t("ChatGPT for Halv chat")}</h4><p className="mt-1 text-xs leading-5 text-content-muted">{t("Connect ChatGPT to use it in Halv's built-in chat.")}</p></div>
        <button type="button" className="settings-secondary-action" disabled={busy} onClick={props.chatGptConnected ? props.onChatGptLogout : props.onChatGptLogin}>{props.chatGptPending ? t("Connecting…") : props.logoutPending ? t("Signing out…") : props.chatGptConnected ? t("Sign out") : t("Connect ChatGPT")}</button>
      </section>
      {connectLogin.sessionId ? <div className="h-[26rem] overflow-hidden rounded-xl border border-surface-border/30" ref={connectLoginRef}><TerminalPanel open project={null} workspaceId={null} focusSessionId={connectLogin.sessionId} signInSessionId={connectLogin.sessionId} shortcutOverrides={shortcutOverrides} onClose={connectLogin.end} /></div> : null}
    </div>
  );
}

function AccountSwitchSettings({ account, onAccountStatusChange, onHalvSignIn }: { account: AccountAuthStatus | null; onAccountStatusChange: (status: AccountAuthStatus) => void; onHalvSignIn: () => void }) {
  const t = useT();
  const swapNotice = useSyncExternalStore(accountSwapSetting.subscribe, accountSwapSetting.getSnapshot, accountSwapSetting.getSnapshot);
  const rotation = useSyncExternalStore(autoRotationSetting.subscribe, autoRotationSetting.getSnapshot, autoRotationSetting.getSnapshot);
  // Connections mounts for each visit, so this state lasts one visit.
  const [cloudCardDismissed, setCloudCardDismissed] = useState(false);
  const access = cloudAccess(account);
  const showCloudCard = rotationCloudCardVisible({ ready: account !== null, settings: rotation, access, dismissedThisVisit: cloudCardDismissed });
  return (
    <div className="space-y-3" data-account-switch-settings>
      <label className="flex items-start gap-2 text-xs leading-5 text-content-secondary"><input type="checkbox" className="mt-1 accent-accent" checked={swapNotice} onChange={(event) => accountSwapSetting.set(event.target.checked)} /><span><span className="block text-content-primary">{t("Suggest an account switch near usage limits")}</span><span className="block text-content-muted">{t("At {percent}% of a limit, Halv offers the account with the most room.", { percent: ACCOUNT_SWAP_NOTICE_PERCENT })}</span></span></label>
      <div>
        <label className="flex items-start gap-2 text-xs leading-5 text-content-secondary"><input type="checkbox" className="mt-1 accent-accent" checked={rotation.enabled} onChange={(event) => { if (event.target.checked) setCloudCardDismissed(false); autoRotationSetting.set({ enabled: event.target.checked }); }} /><span><span className="block text-content-primary">{t("Rotate Claude accounts automatically")}</span><span className="block text-content-muted">{t("Between {start}% and {latest}% of a limit, Halv switches to the Claude account with the most room. It waits for a pause between turns until {latest}%.", { start: rotation.startPercent, latest: rotation.latestPercent })}</span></span></label>
        {showCloudCard ? (
          <div className="ml-6 mt-2">
            <HalvCloudCard access={access} account={account} feature="rotation" onDismiss={() => setCloudCardDismissed(true)} onSignIn={onHalvSignIn} onStatusChange={onAccountStatusChange} placement="inline" />
          </div>
        ) : null}
        {rotation.enabled ? (
          <div className="ml-6 mt-2 flex flex-wrap items-center gap-x-5 gap-y-2">
            <RotationPercentField field="startPercent" label={t("Start at")} min={AUTO_ROTATION_MIN_START_PERCENT} value={rotation.startPercent} />
            <RotationPercentField field="latestPercent" label={t("Switch by")} min={rotation.startPercent} value={rotation.latestPercent} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

const getAgentChatEnabled = () => featureFlagStore.getSnapshot().agentChat;

// The same setting serves Halv chat and the terminal. It is off by default
// and does not require Labs (#126).
function TerminalAutoContinueSetting() {
  const t = useT();
  const autoContinue = useSyncExternalStore(autoContinueSetting.subscribe, autoContinueSetting.getSnapshot, autoContinueSetting.getSnapshot);
  const agentChatEnabled = useSyncExternalStore(featureFlagStore.subscribe, getAgentChatEnabled, getAgentChatEnabled);
  return (
    <label className="flex items-start gap-2 text-xs leading-5 text-content-secondary">
      <input
        id="agent-auto-continue-setting"
        type="checkbox"
        className="mt-1 accent-accent"
        aria-labelledby="agent-auto-continue-label"
        aria-describedby="agent-auto-continue-description agent-auto-continue-terms"
        checked={autoContinue.enabled}
        onChange={(event) => autoContinueSetting.setEnabled(event.target.checked)}
      />
      <span>
        <span id="agent-auto-continue-label" className="block text-content-primary">{t("Continue automatically after a usage limit")}</span>
        <span id="agent-auto-continue-description" className="block text-content-muted">
          {t("Halv can resume this terminal on another eligible Claude subscription. If Claude used tools, you must continue manually.")}
          {agentChatEnabled ? <> {t("Halv can send a shortened request, recent context, and any partial answer to another account or provider. It never falls back to a paid API. If the agent used tools, you must continue manually.")}</> : null}
        </span>
        <span id="agent-auto-continue-terms" className="block text-content-muted">{t("Automatically switching accounts with the same provider may violate its terms of service. Enable this only where the provider allows it.")}</span>
      </span>
    </label>
  );
}

/** One percent of the rotation. The setting clamps the value on blur or Enter. */
function RotationPercentField({ field, label, min, value }: { field: "startPercent" | "latestPercent"; label: string; min: number; value: number }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    // An empty field keeps the current value.
    const next = draft.trim() === "" ? Number.NaN : Number(draft);
    const change: Partial<AutoRotationSettings> = { [field]: next };
    autoRotationSetting.set(change);
    setDraft(String(autoRotationSetting.getSnapshot()[field]));
  };
  return (
    <label className="flex items-center gap-2 text-xs text-content-secondary">
      <span>{label}</span>
      <span className="flex items-center gap-1">
        <input
          className="w-16 rounded-md border border-line-strong bg-surface-raised px-2 py-1 text-xs tabular-nums text-content-primary transition-colors duration-150"
          inputMode="numeric"
          max={AUTO_ROTATION_MAX_PERCENT}
          min={min}
          onBlur={commit}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (ignoreHeldActivation(event)) return;
            if (event.key !== "Enter") return;
            event.preventDefault();
            commit();
          }}
          step={1}
          type="number"
          value={draft}
        />
        <span aria-hidden className="text-content-muted">%</span>
      </span>
    </label>
  );
}
