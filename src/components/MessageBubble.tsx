import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { imageAttachmentDataUrl } from "../attachments";
import { copyText } from "../clipboard";
import { formatCompactNumber, formatRelativeTime } from "../format";
import { userMessageForkSequence } from "../forkConversation";
import { isProxyRecoveryError } from "../messageRecovery";
import { measuredTurnDollars, replySavings, type ReplySavings } from "../messageSavings";
import {
  formatDateTime,
  formatMoney,
  formatNumber,
  useT,
  type Translate,
} from "../i18n/runtime";
import type { TokenUsage, UiMessage } from "../types";
import { AgentGlyph } from "./AgentGlyph";
import { MarkdownMessage } from "./MarkdownMessage";
import "./chatTurn.css";

type MessageBubbleProps = {
  showTurnGutter?: boolean;
  effort?: string;
  actionsDisabled?: boolean;
  canRegenerate?: boolean;
  laterMessageCount?: number;
  message: UiMessage;
  onEdit?: (message: UiMessage) => void;
  onFork?: (message: UiMessage) => void;
  onOpenSettings?: () => void;
  onRegenerate?: (message: UiMessage) => void;
  onRestartProxy?: () => void;
  restartPending?: boolean;
  sessionBacked?: boolean;
};

export const MessageBubble = memo(function MessageBubble({
  actionsDisabled = false,
  canRegenerate = false,
  effort,
  laterMessageCount = 0,
  message,
  onEdit,
  onFork,
  onOpenSettings,
  onRegenerate,
  onRestartProxy,
  restartPending = false,
  sessionBacked = false,
  showTurnGutter = false,
}: MessageBubbleProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copyResetTimer = useRef<number | undefined>(undefined);
  const [editConfirmationOpen, setEditConfirmationOpen] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const usage = usageForMessage(message);
  const roleLabel = roleLabelForMessage(message, t);
  const isUser = message.role === "user";
  const forkSequence = userMessageForkSequence(message);
  const relativeTime = relativeTimeLabel(message.createdAt, t);
  const timestamp = new Date(message.createdAt);
  const timestampTitle = Number.isNaN(timestamp.getTime())
    ? undefined
    : formatDateTime(timestamp);
  const savings = replySavings(message, usage, sessionBacked);
  const measuredDollars = showTurnGutter ? measuredTurnDollars(message) : null;
  const savingsLine = !showTurnGutter ? translatedReplySavingsLine(savings, t)
    : measuredDollars === null ? null
    : (message.tokensSaved ?? 0) > 0
      ? t("↓ {amount} saved · {tokens} tokens kept out", {
          amount: formatMoney(measuredDollars),
          tokens: formatNumber(message.tokensSaved!, { notation: "compact", maximumFractionDigits: 1 }),
        })
      : t("↓ {amount} saved", { amount: formatMoney(measuredDollars) });

  useEffect(() => {
    // Clear the reset timer on unmount.
    return () => window.clearTimeout(copyResetTimer.current);
  }, []);

  async function copyMessage(text = message.content) {
    if (await copyText(text)) {
      setCopied(true);
      window.clearTimeout(copyResetTimer.current);
      copyResetTimer.current = window.setTimeout(() => setCopied(false), 1200);
    }
  }

  const isAssistant = message.role === "assistant";
  const forkAction = isUser && onFork ? {
    id: "fork",
    label: t("Fork from here"),
    disabled: actionsDisabled || forkSequence === null,
    run: () => onFork(message),
  } : null;
  const editAction = isUser && onEdit ? {
    id: "edit",
    label: t("Edit"),
    disabled: actionsDisabled,
    run: () => setEditConfirmationOpen(true),
  } : null;
  const regenerateAction = isAssistant && !message.error && canRegenerate && onRegenerate ? {
    id: "regenerate",
    label: t("Regenerate"),
    disabled: actionsDisabled,
    run: () => onRegenerate(message),
  } : null;
  const copyAction = { id: "copy", label: copied ? t("Copied") : t("Copy"), run: () => void copyMessage() };
  const gutter = showTurnGutter ? (
    <div className="chat-turn-gutter">
      <div className="chat-turn-identity">
        {isAssistant ? <AgentGlyph kind={turnGlyphKind(message.model)} /> : null}
        {isAssistant && message.model ? (
          <code className="font-mono" dir="auto">{message.model}</code>
        ) : roleLabel}
      </div>
      <div className="chat-turn-time">
        {isAssistant && effort ? <>{turnEffortLabel(effort, t)} · </> : null}
        {timestampTitle ? (
          <time dateTime={message.createdAt} title={timestampTitle}>{relativeTime}</time>
        ) : relativeTime}
        {message.streaming ? <> · {t("streaming")}</> : null}
      </div>
      {savingsLine ? (
        <div className="chat-turn-receipt">
          <span>{savingsLine}</span>
          <span className="chat-turn-measured">{t("measured")}</span>
        </div>
      ) : null}
      {!sessionBacked && (isUser || isAssistant) ? (
        <TurnActions
          getActions={() => {
            if (isUser) return [forkAction, editAction, copyAction];
            const blocks = Array.from(
              bodyRef.current?.querySelectorAll("pre code") ?? [],
              (block) => block.textContent,
            );
            const copyCode = blocks.length > 0 ? {
              id: "copy-code",
              label: t("Copy code"),
              run: () => void copyMessage(blocks.join("\n\n")),
            } : null;
            return [copyAction, copyCode, regenerateAction];
          }}
          label={t("Actions")}
        />
      ) : null}
    </div>
  ) : null;

  if (isUser) {
    return (
      <article
        className={showTurnGutter ? "chat-turn chat-turn-user" : "group relative flex flex-col items-end"}
        data-message-id={message.id}
      >
        {gutter}
        {!showTurnGutter || sessionBacked ? <MessageMetadata
          actionsOnly={showTurnGutter}
          action={
            forkAction || editAction ? (
              <>
                {forkAction ? (
                  <button
                    className="rounded-full border border-surface-border/30 px-2 py-0.5 text-meta text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={forkAction.disabled}
                    data-message-action="fork"
                    onClick={forkAction.run}
                    type="button"
                  >
                    {forkAction.label}
                  </button>
                ) : null}
                {editAction ? (
                  <button
                    className="rounded-full border border-surface-border/30 px-2 py-0.5 text-meta text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={editAction.disabled}
                    data-message-action="edit"
                    onClick={editAction.run}
                    type="button"
                  >
                    {editAction.label}
                  </button>
                ) : null}
              </>
            ) : null
          }
          align="right"
          timestampTitle={timestampTitle}
          relativeTime={relativeTime}
          usage={usage}
          message={message}
        /> : null}
        <div className={showTurnGutter ? "chat-turn-body" : "max-w-[75%] rounded-2xl bg-accent/10 px-3 py-2 text-content-primary"}>
          {message.attachments?.length ? (
            <div className={`flex flex-wrap gap-2 ${showTurnGutter ? "" : "justify-end"}`}>
              {message.attachments.map((attachment) => (
                <a
                  className="block max-w-full overflow-hidden rounded-xl border border-surface-border/30 bg-surface-sunken"
                  href={imageAttachmentDataUrl(attachment)}
                  key={attachment.id}
                  rel="noreferrer"
                  target="_blank"
                  title={attachment.name}
                >
                  <img
                    alt={attachment.name}
                    className="max-h-72 max-w-full object-contain"
                    src={imageAttachmentDataUrl(attachment)}
                  />
                </a>
              ))}
            </div>
          ) : null}
          {message.content.trim() ? (
            <MarkdownMessage
              className={`markdown-body-user ${message.attachments?.length ? "mt-2" : ""} ${showTurnGutter ? "" : "px-1"}`}
              content={message.content}
            />
          ) : null}
        </div>
        {editConfirmationOpen && onEdit ? (
          <div className={`mt-2 flex flex-wrap items-center gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 font-mono text-meta text-danger ${showTurnGutter ? "chat-turn-body" : "max-w-[75%] justify-end"}`}>
            <span>
              {laterMessageCount === 1
                ? t("Editing removes {count} later message \u2014", {
                    count: Math.max(0, laterMessageCount),
                  })
                : t("Editing removes {count} later messages \u2014", {
                    count: Math.max(0, laterMessageCount),
                  })}
            </span>
            <button
              className="rounded-md border border-danger/35 bg-danger/10 px-2 py-1 font-medium text-danger transition-colors duration-150 hover:bg-danger/15 disabled:cursor-not-allowed disabled:opacity-45"
              disabled={actionsDisabled}
              onClick={() => {
                setEditConfirmationOpen(false);
                onEdit(message);
              }}
              type="button"
            >
              {t("Edit")}
            </button>
            <button
              className="rounded-md border border-surface-border/30 px-2 py-1 text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary"
              onClick={() => setEditConfirmationOpen(false)}
              type="button"
            >
              {t("Cancel")}
            </button>
          </div>
        ) : null}
      </article>
    );
  }

  return (
    <article
      className={`${showTurnGutter ? "chat-turn" : "group relative mr-auto max-w-[70ch]"} ${
        message.error ? "text-danger" : "text-content-primary"
      }`}
      data-message-id={message.id}
    >
      {gutter}
      {!showTurnGutter || sessionBacked ? <MessageMetadata
        actionsOnly={showTurnGutter}
        action={
          isAssistant ? (
            <>
              <button
                className="rounded-full border border-surface-border/30 px-2 py-0.5 text-meta text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary"
                onClick={copyAction.run}
                type="button"
              >
                {copyAction.label}
              </button>
              {regenerateAction ? (
                <button
                  className="rounded-full border border-surface-border/30 px-2 py-0.5 text-meta text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={regenerateAction.disabled}
                  onClick={regenerateAction.run}
                  type="button"
                >
                  {regenerateAction.label}
                </button>
              ) : null}
            </>
          ) : null
        }
        label={roleLabel}
        message={message}
        relativeTime={relativeTime}
        timestampTitle={timestampTitle}
        usage={usage}
      /> : null}

      <div className={showTurnGutter ? "chat-turn-body relative" : "relative"} ref={bodyRef}>
        <MarkdownMessage content={message.content} />
        {message.streaming ? <span className="streaming-caret" /> : null}
      </div>

      {!showTurnGutter && savingsLine ? (
        <div className="mt-1.5 font-mono text-meta text-accent">
          {savingsLine}
        </div>
      ) : null}


      {message.error ? (
        <div className={`mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger ${showTurnGutter ? "chat-turn-body" : ""}`}>
          {t("This response ended with an error.")}
          <ErrorRecoveryActions
            error={message.content}
            onOpenSettings={onOpenSettings}
            onRetry={
              canRegenerate && onRegenerate
                ? () => onRegenerate(message)
                : undefined
            }
            onRestartProxy={onRestartProxy}
            retryDisabled={actionsDisabled}
            restartPending={restartPending}
          />
        </div>
      ) : null}
    </article>
  );
});

type TurnAction = {
  id: string;
  label: string;
  disabled?: boolean;
  run: () => void;
};

function TurnActions({ getActions, label }: {
  getActions: () => (TurnAction | null)[];
  label: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  function enabledItems() {
    return Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
  }

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [open]);

  function closeAndRestoreFocus() {
    triggerRef.current?.focus();
    setOpen(false);
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab") {
      // Tab continues from the trigger, not from an item about to unmount.
      closeAndRestoreFocus();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
      return;
    }
    const items = enabledItems();
    if (!items.length) return;
    const index = items.findIndex((item) => item === event.target);
    switch (event.key) {
      case "ArrowDown":
        items[(index + 1) % items.length]?.focus();
        break;
      case "ArrowUp":
        items[(index - 1 + items.length) % items.length]?.focus();
        break;
      case "Home":
        items[0]?.focus();
        break;
      case "End":
        items[items.length - 1]?.focus();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div
      className="chat-turn-actions"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        aria-controls={open ? id : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        className="chat-turn-actions-trigger"
        onClick={() => setOpen((value) => !value)}
        ref={triggerRef}
        type="button"
      >
        {label} <span aria-hidden>↵</span>
      </button>
      {open ? (
        <div
          aria-label={label}
          className="chat-turn-actions-menu"
          id={id}
          onKeyDown={handleMenuKeyDown}
          ref={menuRef}
          role="menu"
        >
          {getActions().map((action) => action ? (
            <button
              data-message-action={action.id}
              disabled={action.disabled}
              key={action.id}
              onClick={() => {
                closeAndRestoreFocus();
                action.run();
              }}
              role="menuitem"
              tabIndex={-1}
              type="button"
            >
              {action.label}
            </button>
          ) : null)}
        </div>
      ) : null}
    </div>
  );
}

function turnGlyphKind(model?: string | null) {
  const id = model?.toLowerCase() ?? "";
  if (/^(claude|sonnet|opus|haiku)\b/.test(id)) return "claude";
  if (/^(codex|gpt|o[134])\b/.test(id)) return "codex";
  if (/^(zai|glm)\b/.test(id)) return "zai";
  if (/^kimi\b/.test(id)) return "kimi";
  if (/^grok\b/.test(id)) return "grok";
  return "chat";
}

function turnEffortLabel(effort: string, t: Translate) {
  switch (effort) {
    case "low": return t("low");
    case "medium": return t("medium");
    case "high": return t("high");
    case "xhigh": return t("xhigh");
    case "max": return t("max");
    case "ultra": return t("ultra");
    default: return effort;
  }
}

export function ErrorRecoveryActions({
  error,
  onOpenSettings,
  onRetry,
  onRunInNewWorktree,
  onRestartProxy,
  retryDisabled = false,
  restartPending = false,
}: {
  error: string;
  onOpenSettings?: () => void;
  onRetry?: () => void;
  onRunInNewWorktree?: () => Promise<void> | void;
  onRestartProxy?: () => void;
  retryDisabled?: boolean;
  restartPending?: boolean;
}) {
  const t = useT();
  const [runInNewWorktreePending, setRunInNewWorktreePending] = useState(false);
  const normalizedError = error.toLowerCase();
  const workspaceBusyError = normalizedError.includes(
    "workspace is busy in another conversation",
  );
  const usageLimitReached =
    normalizedError.includes("usage_limit_reached") ||
    normalizedError.includes("usage limit");
  const headroomProxyError = isProxyRecoveryError(
    normalizedError,
    usageLimitReached,
  );

  if (workspaceBusyError && onRunInNewWorktree) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-danger/20 pt-2">
        <button
          className="rounded-md border border-accent bg-accent px-2.5 py-1 font-mono text-meta font-medium text-accent-contrast transition-colors duration-150 hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
          data-message-action="run-in-new-worktree"
          disabled={runInNewWorktreePending}
          onClick={() => {
            setRunInNewWorktreePending(true);
            void Promise.resolve(onRunInNewWorktree()).finally(() => {
              setRunInNewWorktreePending(false);
            });
          }}
          type="button"
        >
          {runInNewWorktreePending
            ? t("Creating worktree...")
            : t("Run in a new worktree")}
        </button>
      </div>
    );
  }

  if (!onRetry && !usageLimitReached && !headroomProxyError) {
    return null;
  }

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-danger/20 pt-2">
      {onRetry ? (
        <button
          className="rounded-md border border-accent bg-accent px-2.5 py-1 font-mono text-meta font-medium text-accent-contrast transition-colors duration-150 hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-45"
          data-message-action="retry"
          disabled={retryDisabled}
          onClick={onRetry}
          type="button"
        >
          {t("Retry")}
        </button>
      ) : null}
      {headroomProxyError && onRestartProxy ? (
        <button
          className="rounded-md border border-danger/35 bg-danger/10 px-2 py-1 font-mono text-meta font-medium text-danger transition-colors duration-150 hover:bg-danger/15 disabled:cursor-not-allowed disabled:opacity-45"
          disabled={restartPending}
          onClick={onRestartProxy}
          type="button"
        >
          {restartPending ? t("Restarting...") : t("Restart proxy")}
        </button>
      ) : null}
      {onOpenSettings ? (
        <button
          className="rounded-md border border-surface-border/30 px-2 py-1 font-mono text-meta text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary"
          onClick={onOpenSettings}
          type="button"
        >
          {t("Open Settings")}
        </button>
      ) : null}
      {usageLimitReached ? (
        <span className="font-mono text-meta text-content-muted">
          {t("Switch model with /model, or add an API key in Settings.")}
        </span>
      ) : null}
    </div>
  );
}

function MessageMetadata({
  action,
  actionsOnly = false,
  align = "left",
  label,
  message,
  relativeTime,
  timestampTitle,
  usage,
}: {
  action?: ReactNode;
  actionsOnly?: boolean;
  align?: "left" | "right";
  label?: string;
  message: UiMessage;
  relativeTime: string;
  timestampTitle?: string;
  usage: TokenUsage | null;
}) {
  const t = useT();
  if (actionsOnly) return action ? <div className="chat-turn-body flex flex-wrap gap-1.5">{action}</div> : null;
  return (
    <div
      className={`pointer-events-auto absolute -top-5 z-raised-content flex items-center gap-1.5 whitespace-nowrap rounded-md bg-surface-glass/95 px-1.5 py-0.5 font-mono text-meta text-content-muted opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 ${
        align === "right" ? "right-0 justify-end" : "left-0"
      }`}
    >
      {label ? <span>{label}</span> : null}
      <span title={timestampTitle}>{relativeTime}</span>
      {message.streaming ? <span>{t("streaming")}</span> : null}
      {usage ? <TokenUsageChips usage={usage} /> : null}
      {action}
    </div>
  );
}

function TokenUsageChips({ usage }: { usage: TokenUsage }) {
  const t = useT();
  return (
    <>
      <span className="rounded-full border border-surface-border/25 bg-surface-raised/70 px-2 py-0.5 font-mono text-content-secondary">
        {t("{count} in", {
          count: formatCompactNumber(usage.inputTokens),
        })}
      </span>
      <span className="rounded-full border border-surface-border/25 bg-surface-raised/70 px-2 py-0.5 font-mono text-content-secondary">
        {t("{count} out", {
          count: formatCompactNumber(usage.outputTokens),
        })}
      </span>
      {usage.reasoningTokens > 0 ? (
        <span className="rounded-full border border-surface-border/25 bg-surface-raised/70 px-2 py-0.5 font-mono text-content-muted">
          {t("{count} reasoning", {
            count: formatCompactNumber(usage.reasoningTokens),
          })}
        </span>
      ) : null}
    </>
  );
}

function usageForMessage(message: UiMessage): TokenUsage | null {
  if (message.usage) {
    return message.usage;
  }
  if (message.inputTokens == null && message.outputTokens == null) {
    return null;
  }
  const inputTokens = message.inputTokens ?? 0;
  const outputTokens = message.outputTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedTokens: message.cachedTokens ?? 0,
    reasoningTokens: 0,
  };
}

function roleLabelForMessage(message: UiMessage, t: Translate) {
  switch (message.role) {
    case "user":
      return t("You");
    case "assistant":
      return t("Assistant");
    case "developer":
      return t("Developer");
    case "system":
      return t("System");
  }
}

function relativeTimeLabel(value: string, t: Translate) {
  const relativeTime = formatRelativeTime(value);
  if (relativeTime === "unknown") return t("unknown");
  if (relativeTime === "just now") return t("just now");

  const past = /^(\d+)(y|mo|w|d|h|m) ago$/.exec(relativeTime);
  if (past) {
    const amount = past[1];
    switch (past[2]) {
      case "y":
        return t("{amount}y ago", { amount });
      case "mo":
        return t("{amount}mo ago", { amount });
      case "w":
        return t("{amount}w ago", { amount });
      case "d":
        return t("{amount}d ago", { amount });
      case "h":
        return t("{amount}h ago", { amount });
      case "m":
        return t("{amount}m ago", { amount });
    }
  }

  const future = /^in (\d+)(y|mo|w|d|h|m)$/.exec(relativeTime);
  if (future) {
    const amount = future[1];
    switch (future[2]) {
      case "y":
        return t("in {amount}y", { amount });
      case "mo":
        return t("in {amount}mo", { amount });
      case "w":
        return t("in {amount}w", { amount });
      case "d":
        return t("in {amount}d", { amount });
      case "h":
        return t("in {amount}h", { amount });
      case "m":
        return t("in {amount}m", { amount });
    }
  }

  return relativeTime;
}

function translatedReplySavingsLine(
  savings: ReplySavings | null,
  t: Translate,
) {
  if (!savings) return null;
  const compact = (value: number) =>
    formatNumber(value, { notation: "compact", maximumFractionDigits: 1 });
  switch (savings.kind) {
    case "dollars":
      return t("\u2193 {amount} saved \u00b7 {tokens} tokens kept out", {
        amount: formatMoney(savings.amountUsd),
        tokens: compact(savings.tokens),
      });
    case "compressed":
      return t(
        "\u2193 compressed {originalInputTokens} \u2192 {compressedInputTokens} \u00b7 -{percent}%",
        {
          originalInputTokens: formatNumber(savings.originalInputTokens),
          compressedInputTokens: formatNumber(savings.compressedInputTokens),
          percent: formatNumber(savings.percent),
        },
      );
    case "tokens":
      return savings.label === "saved"
        ? t("\u2193 saved {count} tokens", { count: compact(savings.tokens) })
        : t("\u2193 {source} saved {count} tokens", {
            source:
              savings.label === "compressed"
                ? t("compressed")
                : savings.label === "RTK"
                  ? "RTK"
                  : savings.label === "crux (est.)"
                    ? t("crux (est.)")
                    : t("RTK + crux (est.)"),
            count: compact(savings.tokens),
          });
    case "usage":
      return t("\u2193 {input} in \u00b7 {output} out \u00b7 {cached} cached", {
        input: compact(savings.input),
        output: compact(savings.output),
        cached: compact(savings.cached),
      });
  }
}
