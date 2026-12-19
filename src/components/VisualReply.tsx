import { useMemo, useState, type ReactNode } from "react";
import { useT } from "../i18n/runtime";
import { staticMarkup, visualDocument, VISUAL_SANDBOX } from "../visualReply";

export function VisualReply({ html, children }: { html: string; children: ReactNode }) {
  const t = useT();
  const [source, setSource] = useState(false);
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
          className="block h-[40vh] max-h-[480px] w-full border-0 bg-white"
          sandbox={VISUAL_SANDBOX}
          srcDoc={srcDoc}
          title={t("HTML preview")}
        />
      )}
    </div>
  );
}
