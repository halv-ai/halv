import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrowserPanel } from "../../src/components/BrowserPanel";
import { ipc } from "../../src/ipc";
import type { BrowserUiState } from "../../src/types";

const noop = () => {};
// From before the test stops the clock, so that a frame still comes.
const nextFrame = window.requestAnimationFrame.bind(window);

/** Resolves when the screen shows the changes that are already on their way. */
const painted = () => new Promise<void>((resolve) => { nextFrame(() => nextFrame(() => resolve())); });

const page = (url: string): BrowserUiState => ({
  tabs: [{ id: "tab", title: url, url, active: true }],
  activeTabId: "tab",
  title: url,
  url,
  screenshotDataUrl: "",
  viewportWidth: 1280,
  viewportHeight: 720,
});

declare global {
  interface Window {
    browserNavigationProbe: ReturnType<typeof installBrowserNavigationProbe>;
  }
}

/** Mounts the browser panel with navigations that end when the test says so. */
function installBrowserNavigationProbe() {
  const host = document.createElement("div");
  host.id = "browser-navigation-probe";
  host.style.cssText = "position:fixed;inset:0;z-index:10000;display:flex;background:#fff";
  document.body.append(host);
  const root = createRoot(host);
  const pending = new Map<string, { resolve: (state: BrowserUiState) => void; reject: (error: Error) => void }>();

  ipc.browser.uiState = () => Promise.resolve(page("about:blank"));
  ipc.browser.uiNavigate = ({ url }) =>
    new Promise((resolve, reject) => {
      pending.set(url, { resolve, reject });
    });

  return {
    render(open: boolean) {
      flushSync(() => {
        root.render(
          <BrowserPanel
            open={open}
            openSettings={false}
            onClose={noop}
            onSettingsOpened={noop}
            onSendAnnotations={() => Promise.resolve()}
          />,
        );
      });
    },
    pending: () => [...pending.keys()],
    finish(url: string) {
      pending.get(url)?.resolve(page(url));
      return painted();
    },
    fail(url: string) {
      pending.get(url)?.reject(new Error("No answer"));
      return painted();
    },
  };
}

window.browserNavigationProbe = installBrowserNavigationProbe();
