// The notice for an active account that must sign in again in Halv (see
// walletReconnect.ts). It shows until the sign-in replaces the link or the
// user picks another account. Its button opens the targeted sign-in.
import { walletProviderName, type WalletAccount, type WalletProvider } from "../accountWallet";
import { useT } from "../i18n/runtime";
import { walletReconnectTargets } from "../walletReconnect";
import { useWalletSnapshot } from "./AccountWallet";

export function WalletReconnectNotice({
  onSignIn,
}: {
  onSignIn: (provider: WalletProvider, account: WalletAccount) => void;
}) {
  const t = useT();
  const wallet = useWalletSnapshot();
  if (!wallet.loaded) return null;
  const targets = walletReconnectTargets(wallet.state);
  if (targets.length === 0) return null;
  return (
    <>
      {targets.map(({ provider, account }) => {
        const name = walletProviderName(provider);
        return (
          <section
            aria-label={t("Sign in to {provider} again", { provider: name })}
            className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-warning/35 bg-warning/10 px-3 py-2 text-xs"
            data-wallet-reconnect={provider}
            key={provider}
            role="region"
          >
            <div className="min-w-0 flex-1" role="status">
              <p className="break-words font-semibold text-content-primary">
                {t("Sign in to {provider} again as {email}", { provider: name, email: account.email })}
              </p>
              <p className="mt-0.5 text-content-secondary">
                {t("Halv no longer uses Orca's account folders. Sign in once in Halv to use this account again. Halv does not change the old folder.")}
              </p>
            </div>
            <button
              className="min-h-[24px] shrink-0 rounded-md bg-accent px-3 py-1 text-xs font-semibold text-accent-contrast transition-colors hover:bg-accent-strong focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
              onClick={() => onSignIn(provider, account)}
              type="button"
            >
              {t("Sign in to {provider}", { provider: name })}
            </button>
          </section>
        );
      })}
    </>
  );
}
