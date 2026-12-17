import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { copyText } from "../clipboard";
import { commandDuration } from "../commandDuration";
import { TOOL_OUTPUT_TAIL_LIMIT } from "../conversationTurnStore";
import { useT } from "../i18n/runtime";
import type { ToolCallUi } from "../types";

// The output still follows its end inside this distance.
const OUTPUT_END_SLACK_PX = 8;

export function CommandTime({
  live,
  startedAt,
  wallTimeMs,
}: {
  live: boolean;
  startedAt?: number;
  wallTimeMs?: number;
}) {
  const t = useT();
  const ticking = live && wallTimeMs == null && startedAt !== undefined;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [ticking]);

  if (wallTimeMs == null && !ticking) return null;
  const duration =
    wallTimeMs != null
      ? commandDuration(wallTimeMs)
      : commandDuration(now - (startedAt ?? now), true);
  return (
    <span
      className="shrink-0 font-mono text-meta tabular-nums text-content-muted"
      data-command-time={ticking ? "running" : "final"}
    >
      {duration.minutes === null
        ? t("{duration}s", { duration: duration.seconds })
        : t("{minutes}m {seconds}s", {
            minutes: duration.minutes,
            seconds: duration.seconds,
          })}
    </span>
  );
}

export function CommandText({ command }: { command: string }) {
  const t = useT();
  return (
    <div className="relative">
      <pre
        className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-surface-border/20 bg-code-bg py-2 pl-3 pr-20 font-mono text-xs leading-5 text-content-primary"
        data-command-text
      >
        {command}
      </pre>
      <CopyButton label={t("Copy command")} text={command} />
    </div>
  );
}

export function CommandOutput({ toolCall }: { toolCall: ToolCallUi }) {
  const t = useT();
  const outputRef = useRef<HTMLPreElement>(null);
  const atEnd = useRef(true);
  const droppedLines = toolCall.droppedOutputLines ?? 0;
  const previousLines = useRef(droppedLines);
  const readerTop = useRef(0);
  const adjustedTop = useRef<number | null>(null);

  useLayoutEffect(() => {
    const output = outputRef.current;
    const removed = droppedLines - previousLines.current;
    previousLines.current = droppedLines;
    if (!output) return;
    if (atEnd.current) {
      adjustedTop.current = null;
      output.scrollTop = output.scrollHeight;
    } else if (removed > 0) {
      // The pre does not wrap. Each complete line removes one line height.
      // Use the old position because the browser can clamp it as the text shrinks.
      const height = parseFloat(getComputedStyle(output).lineHeight);
      readerTop.current = Math.max(0, readerTop.current - removed * height);
      output.scrollTop = readerTop.current;
      // Keep the fractional position when the browser rounds the scroll offset.
      adjustedTop.current = output.scrollTop;
    }
  }, [toolCall.tail, droppedLines]);

  return (
    <div className="space-y-1">
      {toolCall.tail.length >= TOOL_OUTPUT_TAIL_LIMIT ? (
        <p className="text-xs text-content-muted">
          {t("Earlier output is not shown.")}
        </p>
      ) : null}
      <div className="relative">
        <pre
          className={`max-h-64 overflow-auto rounded-md border border-surface-border/20 bg-code-bg p-3 font-mono text-xs leading-5 text-content-primary ${
            toolCall.tail ? "pr-20" : ""
          }`}
          data-command-output
          onScroll={(event) => {
            const output = event.currentTarget;
            if (output.scrollTop === adjustedTop.current) return;
            adjustedTop.current = null;
            readerTop.current = output.scrollTop;
            atEnd.current =
              output.scrollHeight - output.scrollTop - output.clientHeight <=
              OUTPUT_END_SLACK_PX;
          }}
          ref={outputRef}
        >
          {toolCall.tail || t("No output yet")}
        </pre>
        {toolCall.tail ? (
          <CopyButton label={t("Copy output")} text={toolCall.tail} />
        ) : null}
      </div>
    </div>
  );
}

function CopyButton({ label, text }: { label: string; text: string }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  return (
    <button
      aria-label={label}
      className="absolute right-2 top-1.5 rounded-md border border-surface-border/25 bg-surface-raised px-2 py-0.5 text-meta text-content-secondary transition-colors hover:text-content-primary"
      onClick={async () => {
        if (!(await copyText(text))) return;
        setCopied(true);
        window.clearTimeout(resetTimer.current);
        resetTimer.current = window.setTimeout(() => setCopied(false), 1200);
      }}
      title={label}
      type="button"
    >
      {copied ? t("Copied") : t("Copy")}
    </button>
  );
}
