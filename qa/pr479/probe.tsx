import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BrowserPanel } from "../../src/components/BrowserPanel";

// Mounts the real panel and keeps it mounted when `open` changes. The app
// unmounts the panel on close, so both ways need a test.
const noop = () => {};
const host = document.createElement("div");
host.style.cssText = "position:fixed;inset:0;z-index:10000;display:flex";
document.body.append(host);
const root = createRoot(host);
(window as unknown as { qaRender: (open: boolean) => void }).qaRender = (open) => {
  flushSync(() => {
    root.render(
      <BrowserPanel open={open} openSettings={false} onClose={noop} onSettingsOpened={noop} onSendAnnotations={() => Promise.resolve()} />,
    );
  });
};
