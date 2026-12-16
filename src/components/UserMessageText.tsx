import { useMemo, useState } from "react";
import { useT } from "../i18n/runtime";
import { isLongMessage } from "../longMessage";
import { MarkdownMessage } from "./MarkdownMessage";

// A long user message (a log, a file) stays folded, so the reply to it is
// near. The find bar opens the fold of its current match with CSS.
export function UserMessageText({
  className,
  content,
}: {
  className: string;
  content: string;
}) {
  const t = useT();
  const long = useMemo(() => isLongMessage(content), [content]);
  const [open, setOpen] = useState(false);
  const text = (
    <MarkdownMessage
      className={`markdown-body-user ${className}`}
      content={content}
      lineBreaks
    />
  );
  if (!long) {
    return text;
  }
  return (
    <div>
      <div
        data-message-fold={open ? "open" : "closed"}
        // The keyboard can reach a link or a Copy button below the fold. The
        // browser scrolled to it inside the closed fold, so the page scrolls
        // to it again when the fold is open.
        onFocus={(event) => {
          if (open) {
            return;
          }
          const target = event.target;
          setOpen(true);
          requestAnimationFrame(() => {
            if (document.activeElement === target) {
              target.scrollIntoView({ block: "nearest" });
            }
          });
        }}
      >
        {text}
      </div>
      <button
        aria-expanded={open}
        className="mt-1.5 rounded-md py-0.5 text-xs font-medium text-content-muted transition-colors hover:text-content-primary"
        onClick={() => setOpen(!open)}
        type="button"
      >
        {open ? t("Show less") : t("Show full message")}
      </button>
    </div>
  );
}
