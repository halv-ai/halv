import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "../i18n/runtime";
import { staticMarkup, visualDocument, VISUAL_SANDBOX } from "../visualReply";

const MIN_HEIGHT = 48;

export function VisualReply({ html, children }: { html: string; children: ReactNode }) {
  const t = useT();
  const [source, setSource] = useState(false);
  const observer = useRef<ResizeObserver | null>(null);
  const disconnect = useCallback(() => {
    observer.current?.disconnect();
    observer.current = null;
  }, []);
  const srcDoc = useMemo(() => {
    const markup = staticMarkup(html);
    return markup === null ? null : visualDocument(markup);
  }, [html]);
  if (srcDoc === null) return <>{children}</>;
  return (
    <div className="my-3 overflow-hidden rounded-md border border-surface-border/30 bg-code-bg">
      <div
        aria-label={t("HTML preview")}
        className="flex gap-1 border-b border-surface-border/25 bg-code-header p-2"
        role="group"
      >
        {[t("Visual"), t("Source")].map((label, index) => (
          <button
            aria-pressed={source === (index === 1)}
            className="rounded px-3 py-1 text-sm text-content-secondary hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent aria-pressed:bg-surface-raised aria-pressed:text-content-primary"
            key={index}
            onClick={() => setSource(index === 1)}
            type="button"
          >
            {label}
          </button>
        ))}
      </div>
      {source ? children : (
        <iframe
          className="block h-12 max-h-[min(40vh,480px)] w-full border-0 bg-white"
          key={srcDoc}
          ref={disconnect}
          onLoad={({ currentTarget: frame }) => {
            disconnect();
            const doc = frame.contentDocument;
            if (!doc?.body) return;
            const resize = () => {
              // Viewport units follow the frame, so measure at the minimum
              // height to let reflow shrink the frame too. The margin keeps the
              // transcript as tall meanwhile: a shorter one would clamp its
              // scroll position, and that move ends the follow of its end.
              frame.style.marginBottom = `${Math.max(0, frame.offsetHeight - MIN_HEIGHT)}px`;
              frame.style.height = `${MIN_HEIGHT}px`;
              // Root scrollHeight includes the viewport, and WebKit keeps the
              // old viewport height until the next rendering update. Measure
              // the content boxes instead.
              const view = doc.defaultView!;
              const root = doc.documentElement;
              const { marginTop, marginBottom } = view.getComputedStyle(root);
              const rootBox = root.getBoundingClientRect().height + parseFloat(marginTop) + parseFloat(marginBottom);
              const bodyBox = doc.body.getBoundingClientRect().top + view.scrollY + doc.body.scrollHeight;
              const height = Math.max(MIN_HEIGHT, Math.ceil(rootBox), Math.ceil(bodyBox));
              frame.style.height = `${height}px`;
              frame.style.marginBottom = "";
            };
            resize();
            observer.current = new ResizeObserver(resize);
            observer.current.observe(doc.documentElement);
            observer.current.observe(doc.body);
          }}
          sandbox={VISUAL_SANDBOX}
          srcDoc={srcDoc}
          title={t("HTML preview")}
        />
      )}
    </div>
  );
}
