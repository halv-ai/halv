import { useEffect, useRef, useState } from "react";
import { walletProviderName, walletStore, type WalletAccount, type WalletPendingAdd, type WalletProvider } from "../accountWallet";
import { useT } from "../i18n/runtime";
import type { KeyboardShortcutOverrides } from "../shortcuts";
import { dismissSignInTerminal, useSignInTerminalExit } from "../signInTerminal";
import { errorText } from "./AccountWallet";
import { TerminalPanel } from "./TerminalPanel";

type PendingWalletAdd = WalletPendingAdd & { provider: WalletProvider; target?: WalletAccount };

// The process may still run when the user saves or closes the panel.
type WalletAddTrigger = "button" | "closed" | "exited";

export function useWalletSignIn({ prepare, onConnectionsChanged, onTerminalSessionsChanged }: {
  prepare: (provider: WalletProvider) => Promise<boolean>;
  onConnectionsChanged: () => void | Promise<void>;
  onTerminalSessionsChanged?: () => void;
}) {
  const t = useT();
  const [walletAdd, setWalletAddState] = useState<PendingWalletAdd | null>(null);
  const [walletAddPending, setWalletAddPending] = useState(false);
  const [walletAddLaunching, setWalletAddLaunching] = useState(false);
  // Refs let the terminal exit listener see the current sign-in.
  const walletAddRef = useRef<PendingWalletAdd | null>(null);
  const walletAddSavingRef = useRef(false);
  const [walletAddMessage, setWalletAddMessage] = useState<string | null>(null);
  const walletAddSectionRef = useRef<HTMLElement>(null);
  const walletAddMessageRef = useRef<HTMLParagraphElement>(null);

  function setWalletAdd(next: PendingWalletAdd | null) {
    walletAddRef.current = next;
    setWalletAddState(next);
  }

  // The login command exits after the sign-in, so its exit saves the account.
  const walletTerminalId = walletAdd?.terminalId ?? null;
  useEffect(() => {
    if (walletTerminalId) walletAddSectionRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [walletTerminalId]);
  // The panel can be at the top edge of the view when a message shows.
  useEffect(() => {
    if (walletAddMessage) walletAddMessageRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [walletAddMessage]);
  // Only an exit of the login of this sign-in saves it.
  useSignInTerminalExit(walletTerminalId, (_exitCode, terminalId) => {
    if (walletAddRef.current?.terminalId === terminalId) void saveWalletAdd("exited");
  });
  // Leaving this screen saves the account or discards the unfinished sign-in.
  // The ref keeps the current props.
  const saveWalletAddRef = useRef(saveWalletAdd);
  saveWalletAddRef.current = saveWalletAdd;
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (walletAddRef.current) void saveWalletAddRef.current("closed");
    };
  }, []);

  async function startWalletAdd(provider: WalletProvider, target?: WalletAccount) {
    if (walletAddRef.current || walletAddLaunching) return;
    setWalletAddLaunching(true);
    setWalletAddMessage(null);
    try {
      if (!(await prepare(provider)) || unmountedRef.current) return;
      const pending = await walletStore.startAdd(provider);
      setWalletAdd({ ...pending, provider, target });
      // No pane shows a login that starts after the screen closes.
      if (unmountedRef.current) void saveWalletAdd("closed");
    } catch (cause) {
      setWalletAddMessage(errorText(cause));
    } finally {
      setWalletAddLaunching(false);
    }
  }

  // An ended sign-in leaves nothing behind: Halv stops the login terminal
  // and forgets its row, so it leaves the sidebar and no later panel shows
  // it again. Only the terminal that this sign-in opened goes. The promise
  // ends after the login process exits.
  async function dismissLoginTerminal(terminalId: string) {
    await dismissSignInTerminal(terminalId);
    onTerminalSessionsChanged?.();
  }

  // After "closed" or "exited", an unfinished sign-in can no longer finish,
  // so Halv deletes its folder. The folder of a saved account stays.
  async function saveWalletAdd(trigger: WalletAddTrigger) {
    const current = walletAddRef.current;
    if (!current || walletAddSavingRef.current) return;
    walletAddSavingRef.current = true;
    setWalletAddPending(true);
    setWalletAddMessage(null);
    const name = walletProviderName(current.provider);
    try {
      const result = await walletStore.finishAdd(current.provider, current.pendingId, current.target?.id);
      if (!result.added) {
        // Keep the terminal open only if the user can still finish the login.
        if (trigger === "button" && !unmountedRef.current) {
          setWalletAddMessage(t("The {provider} sign-in has not finished yet. Finish it in the terminal, then select Save account.", { provider: name }));
          return;
        }
        // The login must not write into the folder that the cancel deletes.
        await dismissLoginTerminal(current.terminalId);
        await walletStore.cancelAdd(current.provider, current.pendingId);
        setWalletAdd(null);
        setWalletAddMessage(t("The {provider} sign-in did not finish, so Halv did not add the account.", { provider: name }));
        return;
      }
      void dismissLoginTerminal(current.terminalId);
      setWalletAdd(null);
      void Promise.resolve(onConnectionsChanged()).catch((cause) => setWalletAddMessage(errorText(cause)));
    } catch (cause) {
      void dismissLoginTerminal(current.terminalId);
      setWalletAdd(null);
      const message = errorText(cause);
      setWalletAddMessage(message === "wallet-sign-in-mismatch"
        ? t("The sign-in did not match the account you chose. Try again.")
        : message === "wallet-sign-in-identity-unavailable"
          ? t("Halv could not verify this Claude account’s identity. Your panes and history are unchanged.")
          : message);
    } finally {
      walletAddSavingRef.current = false;
      setWalletAddPending(false);
    }
  }

  async function cancelWalletAdd() {
    const current = walletAddRef.current;
    if (walletAddSavingRef.current) return;
    if (!current) return;
    setWalletAdd(null);
    setWalletAddMessage(null);
    // The login must not write into the folder that the cancel deletes.
    await dismissLoginTerminal(current.terminalId);
    await walletStore.cancelAdd(current.provider, current.pendingId).catch(() => undefined);
  }

  return {
    busy: walletAdd !== null || walletAddLaunching,
    launching: walletAddLaunching,
    start: startWalletAdd,
    walletAdd, walletAddPending, walletAddMessage, walletAddSectionRef, walletAddMessageRef,
    cancelWalletAdd, saveWalletAdd,
  };
}

export function WalletSignInPanel({ signIn, shortcutOverrides }: {
  signIn: ReturnType<typeof useWalletSignIn>;
  shortcutOverrides: KeyboardShortcutOverrides;
}) {
  const t = useT();
  const {
    walletAdd, walletAddPending, walletAddMessage, walletAddSectionRef, walletAddMessageRef,
    cancelWalletAdd, saveWalletAdd,
  } = signIn;
  return (
    <>
      {walletAddMessage && !walletAdd ? <p className="text-xs text-danger" ref={walletAddMessageRef} role="alert">{walletAddMessage}</p> : null}
      {walletAdd ? (
        <section className="space-y-2" aria-label={t("Add {provider} account", { provider: walletProviderName(walletAdd.provider) })} ref={walletAddSectionRef}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="min-w-0 flex-1 text-xs leading-5 text-content-muted">
              {walletAdd.target
                ? t("In the terminal, sign in to {provider} as {email}. Then select Save account.", { provider: walletProviderName(walletAdd.provider), email: walletAdd.target.email })
                : t("Sign in to the new {provider} account in the terminal. Then select Save account.", { provider: walletProviderName(walletAdd.provider) })}
            </p>
            <div className="flex shrink-0 gap-2">
              <button type="button" className="settings-secondary-action" disabled={walletAddPending} onClick={() => void cancelWalletAdd()}>{t("Cancel")}</button>
              <button type="button" className="settings-secondary-action" disabled={walletAddPending} onClick={() => void saveWalletAdd("button")}>{walletAddPending ? t("Saving...") : t("Save account")}</button>
            </div>
          </div>
          {/* Under the buttons, so the message does not move them, and in the
              panel, so it is in view when the panel is at the top edge. */}
          {walletAddMessage ? <p className="text-xs text-danger" ref={walletAddMessageRef} role="alert">{walletAddMessage}</p> : null}
          <div className="h-[26rem] overflow-hidden rounded-xl border border-surface-border/30"><TerminalPanel open project={null} workspaceId={null} focusSessionId={walletAdd.terminalId} signInSessionId={walletAdd.terminalId} shortcutOverrides={shortcutOverrides} onClose={() => void saveWalletAdd("closed")} /></div>
        </section>
      ) : null}
    </>
  );
}
