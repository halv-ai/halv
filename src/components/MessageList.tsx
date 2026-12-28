import {
  Component,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { parseUnifiedDiffWithLimit } from "../diff";
import {
  formatReviewMessage, pendingInTargetOrder, reviewCommentKey, reviewCommentStore, reviewFeedback,
  turnReviewScope,
} from "../reviewComments";
import { holdForSend } from "../sendReceipt";
import { reviewRows } from "../reviewRows";
import { diffRuns, turnDiffCounts, type DiffCounts, type DiffRun } from "../diffRuns";
import { CommandOutput, CommandText, CommandTime } from "./CommandDetails";
import { ReviewDiffLines } from "./ReviewDiffLines";
import { copyText } from "../clipboard";
import {
  distanceFromTranscriptEnd,
  movedUpInTranscript,
  nextTranscriptFollow,
  shrankToTranscriptEnd,
  showTranscriptJump,
  TASK_FIND_MOVED_EVENT,
  TRANSCRIPT_END_SLACK_PX,
  type TranscriptGeometry,
} from "../transcriptFollow";
import { useT, type Translate } from "../i18n/runtime";
import type {
  ConversationCompaction,
  McpElicitationField,
  McpElicitationValue,
  TaskPlan,
  PatchFileChange,
  SubagentThread,
  ThreadNotice,
  ToolCallUi,
  TurnDiffSummary,
  TurnToolCall,
  UiMessage,
} from "../types";
import { isCompactionBoundaryMessage } from "../compaction";
import { isTabKey } from "../keyboardGuards.ts";
import { rewindDiscardedCount } from "../conversationRewind";
import { ErrorRecoveryActions, MessageBubble } from "./MessageBubble";
import { SubagentActivityPanel } from "./SubagentActivityPanel";
import { isSubagentActivityToolCall } from "../subagents";
import {
  groupTurnToolCalls,
  isOpenToolCallStatus,
  toolCallsForTurn,
} from "../turnToolCalls";
import {
  artifactBelongsToUserTurn,
  indexTranscriptTurns,
  replyIdsForUserMessage,
  shouldShowTaskPlanForUserTurn,
  type TranscriptTurnIndex,
} from "../turnArtifacts";
import {
  readTranscriptScrollState,
  writeTranscriptScrollState,
} from "../conversationWorkspace";

type EmptyStateContent = {
  title: string;
  description: string;
  showConnectChatGpt?: boolean;
  showSuggestions: boolean;
  showRestart: boolean;
};

type MessageListProps = {
  conversationId: string | null;
  compaction: ConversationCompaction | null;
  messages: UiMessage[];
  showTurnGutter?: boolean;
  effortByMessageId?: ReadonlyMap<string, string>;
  streamingEffort?: string;
  sessionBacked?: boolean;
  notices?: ThreadNotice[];
  // The saved calls of all the turns, with the user message of each turn.
  savedToolCalls?: TurnToolCall[];
  toolCalls: ToolCallUi[];
  subagents: SubagentThread[];
  taskPlan: TaskPlan | null;
  pendingApproval: ToolCallUi | null;
  approvalDecisionPending: boolean;
  turnDiffs: TurnDiffSummary[];
  actionsDisabled: boolean;
  onRevertTurnDiff: (turnId: string) => void;
  onSendTurnReview: (conversationId: string, text: string) => Promise<boolean>;
  onEditMessage: (message: UiMessage) => void;
  onForkMessage: (message: UiMessage) => void;
  // Rewind (#1027). Left out where a turn cannot be rewound.
  onRewindMessage?: (message: UiMessage) => void;
  onUndoRewind?: () => void;
  rewoundMessageId?: string | null;
  onConnectChatGpt: () => void;
  onOpenSettings: () => void;
  onRegenerateMessage: (message: UiMessage) => void;
  onRunInNewWorktree?: () => Promise<void> | void;
  onRestartProxy: () => void;
  onApprovalDecision: (
    callId: string,
    decision: "approved" | "approvedForSession" | "denied",
    paths?: string[],
    elicitationContent?: Record<string, McpElicitationValue>,
  ) => void;
  onSuggestion: (text: string) => void;
  onInterruptSubagent: (agentId: string) => void;
  onInterruptAllSubagents: () => void;
  onSendSubagentMessage: (agentId: string, message: string) => Promise<void>;
  chatError: string | null;
  connectPending: boolean;
  restartPending: boolean;
  scrollToBottomSignal: number;
  streaming: boolean;
  turnStartedAt: number | null;
  emptyState: EmptyStateContent;
  // The card of a stopped agent turn (#126). It takes the place of the
  // chat error box, and it shows the error text itself.
  stopCard?: ReactNode;
  continuationNotice?: ReactNode;
};

const EMPTY_TOOL_CALLS: ToolCallUi[] = [];
const EMPTY_SAVED_TOOL_CALLS: TurnToolCall[] = [];
const NO_REWIND = () => {};
const EMPTY_SUBAGENTS: SubagentThread[] = [];
const EMPTY_TURN_DIFFS: TurnDiffSummary[] = [];
// A wheel, touch or key input this recent can still be moving the transcript.
const READER_SCROLL_INPUT_MS = 1000;
// The browser moves the place for a change on the page within some frames.
const PAGE_CHANGE_MS = 250;
// The stored reply and the footer come this soon after the end of the turn.
const TURN_END_MS = 2000;
const READER_SCROLL_INPUTS = new Set([
  " ", "ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp",
]);

export function MessageList({
  conversationId,
  compaction,
  messages,
  effortByMessageId,
  streamingEffort,
  showTurnGutter = false,
  sessionBacked = false,
  notices = [],
  savedToolCalls = EMPTY_SAVED_TOOL_CALLS,
  toolCalls,
  subagents,
  taskPlan,
  pendingApproval,
  approvalDecisionPending,
  turnDiffs,
  actionsDisabled,
  onRevertTurnDiff,
  onSendTurnReview,
  onEditMessage,
  onForkMessage,
  onRewindMessage,
  onUndoRewind,
  rewoundMessageId = null,
  onConnectChatGpt,
  onOpenSettings,
  onRegenerateMessage,
  onRunInNewWorktree,
  onRestartProxy,
  onApprovalDecision,
  onSuggestion,
  onInterruptSubagent,
  onInterruptAllSubagents,
  onSendSubagentMessage,
  chatError,
  connectPending,
  restartPending,
  scrollToBottomSignal,
  streaming,
  turnStartedAt,
  emptyState,
  stopCard = null,
  continuationNotice = null,
}: MessageListProps) {
  const t = useT();
  const handleRevertTurnDiff = useStableCallback(onRevertTurnDiff);
  const handleSendTurnReview = useStableCallback(onSendTurnReview);
  const handleEditMessage = useStableCallback(onEditMessage);
  const handleForkMessage = useStableCallback(onForkMessage);
  const handleRewindMessage = useStableCallback(
    onRewindMessage ?? NO_REWIND,
  );
  const canRewind = Boolean(onRewindMessage);
  const handleOpenSettings = useStableCallback(onOpenSettings);
  const handleRegenerateMessage = useStableCallback(onRegenerateMessage);
  const handleRestartProxy = useStableCallback(onRestartProxy);
  const handleApprovalDecision = useStableCallback(onApprovalDecision);
  const handleInterruptSubagent = useStableCallback(onInterruptSubagent);
  const handleInterruptAllSubagents = useStableCallback(
    onInterruptAllSubagents,
  );
  const handleSendSubagentMessage = useStableCallback(onSendSubagentMessage);
  const hasStopCard = Boolean(stopCard);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // A click on a control in the transcript that can still open a card, or that
  // opened the card the reader now reads. Growth after it is not a follow.
  const readerActed = useRef(false);
  // The click is over, but nothing has looked at what it opened yet.
  const readerActionOpen = useRef(false);
  // The content height at the click. A reply delta can be on the page and not
  // followed yet, so only growth after the click can come from the reader.
  const heightAtReaderAction = useRef(0);
  // The command card of that click, if it still runs.
  const runningCardAtReaderAction = useRef<HTMLDetailsElement | null>(null);
  // The content height that the follow has already handled.
  const contentHeight = useRef(0);
  // The visible height of the transcript that the follow has already handled.
  const viewportHeight = useRef(0);
  // When the reader last used the wheel, a touch, PageUp and the like, or a
  // drag on the transcript, and whether they hold the scrollbar.
  const readerScrollInputAt = useRef(Number.NEGATIVE_INFINITY);
  const readerHoldsScrollbar = useRef(false);
  const beforeTab = useRef<TranscriptGeometry | null>(null);
  // When the page last changed: an update, new content, or a viewport of
  // another height. The browser can then move the place on its own.
  const pageChangedAt = useRef(Number.NEGATIVE_INFINITY);
  // The last update of a running turn, or the one that ended it.
  const turnLiveAt = useRef(Number.NEGATIVE_INFINITY);
  const wasStreaming = useRef(false);
  const pinnedToBottom = useRef(true);
  // Keep the place that Find or Tab chose until the reader moves again.
  const heldPlaceTop = useRef<number | null>(null);
  const persistFrameRef = useRef<number | null>(null);
  const scrollStateRef = useRef({ top: 0, pinnedToBottom: true });
  const geometryRef = useRef<TranscriptGeometry>({
    top: 0,
    scrollHeight: 0,
    clientHeight: 0,
  });
  const [showJump, setShowJump] = useState(false);
  const stableToolCalls = toolCalls.length === 0 ? EMPTY_TOOL_CALLS : toolCalls;
  const savedToolCallsByMessage = useMemo(
    () => groupTurnToolCalls(savedToolCalls),
    [savedToolCalls],
  );
  const stableSubagents = subagents.length === 0 ? EMPTY_SUBAGENTS : subagents;
  const stableTurnDiffs = turnDiffs.length === 0 ? EMPTY_TURN_DIFFS : turnDiffs;
  const showEmptyState =
    messages.length === 0 && notices.length === 0 && pendingApproval === null;
  const hasVisibleStreamingAssistant = messages.some(
    (message) =>
      message.role === "assistant" &&
      message.streaming &&
      message.content.trim().length > 0,
  );
  // A subagent has no card here and can run for minutes, so it must not hide
  // the indicator of the main agent.
  const toolRunning = stableToolCalls.some(
    (toolCall) =>
      toolCall.status === "running" && !isSubagentActivityToolCall(toolCall),
  );
  const showThinkingIndicator =
    streaming &&
    turnStartedAt !== null &&
    !chatError &&
    !hasVisibleStreamingAssistant &&
    !toolRunning;
  const lastMessage = messages[messages.length - 1] ?? null;
  const regenerableAssistantId =
    lastMessage?.role === "assistant" && !lastMessage.streaming && !streaming
      ? lastMessage.id
      : null;
  const laterMessageCountById = useMemo(
    () =>
      new Map(
        messages.map((message, index) => [
          message.id,
          Math.max(0, messages.length - index - 1),
        ]),
      ),
    [messages],
  );
  const groupedTurnDiffs = useMemo(
    () => groupTurnDiffs(stableTurnDiffs),
    [stableTurnDiffs],
  );
  const streamItems = useMemo(
    () =>
      [
        ...messages.map((message) => ({
          kind: "message" as const,
          createdAt: message.createdAt,
          message,
          order: 1,
        })),
        ...notices.map((notice) => ({
          kind: "notice" as const,
          createdAt: notice.createdAt,
          notice,
          order: 0,
        })),
      ].sort((left, right) => {
        const timeDelta =
          Date.parse(left.createdAt) - Date.parse(right.createdAt);
        return timeDelta === 0 ? left.order - right.order : timeDelta;
      }),
    [messages, notices],
  );
  // Only IDs and roles change the turn index. Keep it stable while a reply
  // streams, so memoized rows do not render again for each delta.
  const transcriptTurnSignature = JSON.stringify(
    streamItems.flatMap((item) =>
      item.kind === "message" ? [[item.message.id, item.message.role]] : [],
    ),
  );
  const transcriptTurns = useMemo(
    () =>
      indexTranscriptTurns(
        (JSON.parse(transcriptTurnSignature) as [string, string][]).map(
          ([id, role]) => ({ id, role }),
        ),
      ),
    [transcriptTurnSignature],
  );
  const rewindStart = rewoundMessageId
    ? streamItems.findIndex(
        (item) =>
          item.kind === "message" && item.message.id === rewoundMessageId,
      )
    : -1;
  const rewindDiscarded = rewindDiscardedCount(messages, rewoundMessageId);
  const latestUserMessageId = useMemo(() => {
    for (let index = streamItems.length - 1; index >= 0; index -= 1) {
      const item = streamItems[index];
      if (item.kind === "message" && item.message.role === "user") {
        return item.message.id;
      }
    }
    return null;
  }, [streamItems]);

  // Tab can move the view before the browser sends the scroll event.
  // An update or another key can arrive first.
  function holdTabMove() {
    const previous = beforeTab.current;
    beforeTab.current = null;
    const scroller = scrollerRef.current;
    if (!previous || !scroller || !contentRef.current?.contains(document.activeElement)) {
      return false;
    }
    const current = readGeometry(scroller);
    if (!movedUpInTranscript(previous, current) || distanceFromTranscriptEnd(current) <= 1) {
      return false;
    }
    holdReaderPlace();
    return true;
  }

  const scrollToBottom = useStableCallback((behavior: ScrollBehavior = "smooth") => {
    const scroller = scrollerRef.current;
    if (!scroller) {
      return;
    }
    if (behavior === "auto" && holdTabMove()) return;
    beforeTab.current = null;
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior,
    });
    // A wheel move can share its scroll event with this one. The event must
    // compare the reader's place with the end, not with the place before it.
    geometryRef.current = readGeometry(scroller);
  });

  function noteReaderAction(event: { target: EventTarget }) {
    if (
      event.target instanceof Element &&
      event.target.closest("summary, button, a, [role=button]")
    ) {
      readerActed.current = true;
      readerActionOpen.current = true;
      heightAtReaderAction.current = contentRef.current?.offsetHeight ?? 0;
      runningCardAtReaderAction.current = event.target.closest<HTMLDetailsElement>(
        "details[data-tool-running]",
      );
    }
  }

  // The reader opened the command that runs at the end of the transcript. Its
  // output comes in that card, so the follow keeps the card in view.
  function readerOpenedRunningCardAtEnd() {
    const card = runningCardAtReaderAction.current;
    const content = contentRef.current;
    if (!card?.open || !card.isConnected || !content) return false;
    const below =
      content.getBoundingClientRect().bottom - card.getBoundingClientRect().bottom;
    return below < TRANSCRIPT_END_SLACK_PX;
  }

  // Whether the click opened something that pushed the end out of reach. A
  // press that opens nothing, such as Copy, a link or Allow, adds no height.
  function readerPushedEnd() {
    const height = contentRef.current?.offsetHeight ?? 0;
    return height - heightAtReaderAction.current >= TRANSCRIPT_END_SLACK_PX;
  }

  // An opened card can push the end away with no scroll event. The reader then
  // reads that card, so the next update must not scroll past it.
  function releaseFollowAfterReaderAction() {
    const scroller = scrollerRef.current;
    if (!scroller || !pinnedToBottom.current || !readerActed.current) return;
    if (!readerPushedEnd() || readerOpenedRunningCardAtEnd()) return;
    const current = readGeometry(scroller);
    if (!showTranscriptJump({ following: false, current })) return;
    geometryRef.current = current;
    pinnedToBottom.current = false;
    scrollStateRef.current = { top: current.top, pinnedToBottom: false };
    setShowJump(true);
  }

  // Runs when the click is over and its card, if any, is open: before the next
  // update changes the page, or in a timer when no update comes. With the end
  // still in reach, the next growth comes from the reply, not from the reader.
  function settleReaderAction() {
    if (!readerActionOpen.current) return;
    readerActionOpen.current = false;
    releaseFollowAfterReaderAction();
    if (!pinnedToBottom.current) return;
    readerActed.current = false;
    // The resize observer can still report a small card. It must not move it.
    contentHeight.current = contentRef.current?.offsetHeight ?? 0;
  }

  // An update that makes the transcript shorter, such as an approval card that
  // goes away, moves the place up. Note it now: a longer update can come before
  // the scroll event, and the event would then look like a move by the reader.
  function noteShorterTranscript() {
    const scroller = scrollerRef.current;
    if (!scroller || !pinnedToBottom.current) return;
    const current = readGeometry(scroller);
    if (shrankToTranscriptEnd(geometryRef.current, current)) {
      geometryRef.current = current;
    }
  }

  function noteReaderScrollInput() {
    readerScrollInputAt.current = performance.now();
  }

  function notePageUpdate() {
    pageChangedAt.current = performance.now();
    if (streaming || wasStreaming.current) turnLiveAt.current = pageChangedAt.current;
    wasStreaming.current = streaming;
    noteShorterTranscript();
  }

  // Whether the reader can have made the move of this scroll event. With no
  // reply running, a move up is always theirs.
  function scrollIsByReader() {
    const now = performance.now();
    return (
      (!streaming && now - turnLiveAt.current > TURN_END_MS) ||
      readerHoldsScrollbar.current ||
      now - readerScrollInputAt.current < READER_SCROLL_INPUT_MS ||
      now - pageChangedAt.current > PAGE_CHANGE_MS ||
      readerWentToPlace()
    );
  }

  // The subagent strip scrolls to a place for the reader.
  function readerWentToPlace() {
    const focused = document.activeElement;
    return Boolean(
      contentRef.current?.contains(focused) &&
        focused?.matches('[aria-label="Subagent activity"]'),
    );
  }

  // A pending frame must not take the reader away from a search match or keyboard focus.
  function holdReaderPlace() {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const current = readGeometry(scroller);
    geometryRef.current = current;
    beforeTab.current = null;
    heldPlaceTop.current = current.top;
    pinnedToBottom.current = false;
    scrollStateRef.current = { top: current.top, pinnedToBottom: false };
    setShowJump(showTranscriptJump({ following: false, current }));
  }

  function updatePinnedState() {
    const scroller = scrollerRef.current;
    if (!scroller) {
      return;
    }
    holdTabMove();
    const current = readGeometry(scroller);
    // A late scroll event must not restart the follow near the end.
    const atHeldPlace = current.top === heldPlaceTop.current;
    if (!atHeldPlace) heldPlaceTop.current = null;
    const previous = geometryRef.current;
    const byReader = scrollIsByReader();
    const nextPinned =
      !atHeldPlace &&
      nextTranscriptFollow({
        following: pinnedToBottom.current,
        previous,
        current,
        streaming,
        byReader,
      });
    geometryRef.current = current;
    // The page moved the place up on its own, such as at the end of a turn
    // after a press on Copy. The follow goes on, so go back to the end now:
    // no later update may come to do it.
    if (
      nextPinned &&
      pinnedToBottom.current &&
      !byReader &&
      current.top < previous.top &&
      distanceFromTranscriptEnd(current) > 1
    ) {
      scrollToBottom("auto");
    }
    // The reader is back at the end, so the opened card no longer holds it.
    if (nextPinned && !pinnedToBottom.current) readerActed.current = false;
    pinnedToBottom.current = nextPinned;
    scrollStateRef.current = {
      top: scroller.scrollTop,
      pinnedToBottom: nextPinned,
    };
    setShowJump(showTranscriptJump({ following: nextPinned, current }));
    if (conversationId && persistFrameRef.current === null) {
      persistFrameRef.current = window.requestAnimationFrame(() => {
        persistFrameRef.current = null;
        const currentScroller = scrollerRef.current;
        if (!currentScroller) return;
        writeTranscriptScrollState(
          conversationId,
          scrollStateRef.current,
          window.localStorage,
        );
      });
    }
  }

  useEffect(() => {
    const saved = conversationId
      ? readTranscriptScrollState(conversationId, window.localStorage)
      : null;
    pinnedToBottom.current = saved?.pinnedToBottom ?? true;
    scrollStateRef.current = saved ?? { top: 0, pinnedToBottom: true };
    setShowJump(false);
    const restoreFrame = window.requestAnimationFrame(() => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const following = saved?.pinnedToBottom ?? true;
      scroller.scrollTo({
        // The end can have moved since the reader left it.
        top: saved && !following ? saved.top : scroller.scrollHeight,
        behavior: "auto",
      });
      // A scroll event of the previous conversation can come first.
      pinnedToBottom.current = following;
      beforeTab.current = null;
      heldPlaceTop.current = null;
      readerActed.current = false;
      geometryRef.current = readGeometry(scroller);
      updatePinnedState();
    });
    return () => {
      window.cancelAnimationFrame(restoreFrame);
      if (persistFrameRef.current !== null) {
        window.cancelAnimationFrame(persistFrameRef.current);
        persistFrameRef.current = null;
      }
      if (!conversationId) return;
      writeTranscriptScrollState(
        conversationId,
        scrollStateRef.current,
        window.localStorage,
      );
    };
  }, [conversationId]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      if (pinnedToBottom.current) {
        // No animation: each delta would start a new one, and the text would
        // move behind its own end.
        readerActed.current = false;
        scrollToBottom("auto");
      } else {
        setShowJump(
          showTranscriptJump({
            following: false,
            current: readGeometry(scroller),
          }),
        );
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    scrollToBottom,
    streamItems,
    stableToolCalls,
    stableSubagents,
    taskPlan,
    chatError,
    hasStopCard,
    continuationNotice ? true : false,
    turnDiffs,
    pendingApproval?.callId,
    showThinkingIndicator,
  ]);

  // Code blocks, fonts and images get their final height after the render.
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const scroller = scrollerRef.current;
    const observer = new ResizeObserver(() => {
      // The composer below can grow or shrink, as at the end of a turn. The
      // end then leaves the view with no new content and no scroll event.
      const viewport = scroller?.clientHeight ?? 0;
      if (viewport !== viewportHeight.current) {
        viewportHeight.current = viewport;
        pageChangedAt.current = performance.now();
        if (pinnedToBottom.current && !readerActed.current) scrollToBottom("auto");
      }
      const height = content.offsetHeight;
      if (height === contentHeight.current) return;
      pageChangedAt.current = performance.now();
      const shrank = height < contentHeight.current;
      contentHeight.current = height;
      if (!readerActed.current) {
        if (pinnedToBottom.current) scrollToBottom("auto");
      } else if (pinnedToBottom.current) {
        releaseFollowAfterReaderAction();
      } else if (shrank) {
        // A closed card can bring the end back with no scroll event.
        updatePinnedState();
      }
    });
    observer.observe(content);
    if (scroller) observer.observe(scroller);
    // The scrollbar belongs to the scroller, so a press on it targets the
    // scroller itself. The reader can let go of it anywhere.
    const letGo = () => {
      readerHoldsScrollbar.current = false;
    };
    // PageUp moves the transcript also when the focus is on the page.
    const noteScrollPress = (event: KeyboardEvent) => {
      holdTabMove();
      // Tab moves the focus, and the browser scrolls the focused control into view.
      const tab = isTabKey(event);
      if (!tab && !READER_SCROLL_INPUTS.has(event.key)) return;
      const on = event.target instanceof Element ? event.target : null;
      if (on?.closest("input, textarea, select, [contenteditable], [role=dialog]")) return;
      if (event.code === "Space" && on?.closest("button, summary, a")) return;
      if (tab && scroller && pinnedToBottom.current) {
        beforeTab.current = readGeometry(scroller);
      }
      noteReaderScrollInput();
    };
    content.addEventListener(TASK_FIND_MOVED_EVENT, holdReaderPlace);
    window.addEventListener("keydown", noteScrollPress);
    window.addEventListener("pointerup", letGo);
    window.addEventListener("pointercancel", letGo);
    return () => {
      observer.disconnect();
      content.removeEventListener(TASK_FIND_MOVED_EVENT, holdReaderPlace);
      window.removeEventListener("keydown", noteScrollPress);
      window.removeEventListener("pointerup", letGo);
      window.removeEventListener("pointercancel", letGo);
    };
  }, []);

  useEffect(() => {
    if (scrollToBottomSignal === 0) {
      return;
    }
    pinnedToBottom.current = true;
    beforeTab.current = null;
    heldPlaceTop.current = null;
    setShowJump(false);
    window.requestAnimationFrame(() => scrollToBottom("smooth"));
  }, [scrollToBottom, scrollToBottomSignal]);

  function renderStreamItem(item: (typeof streamItems)[number]) {
    return (
      item.kind === "message" ? (
        <MessageRow
          actionsDisabled={actionsDisabled}
          approvalDecisionPending={approvalDecisionPending}
          canRegenerate={item.message.id === regenerableAssistantId}
          compaction={compaction}
          effort={
            showTurnGutter ? (item.message.streaming ? streamingEffort : effortByMessageId?.get(item.message.id)) : undefined
          }
          groupedTurnDiffs={groupedTurnDiffs}
          key={`stream-message-${item.message.id}`}
          laterMessageCount={
            laterMessageCountById.get(item.message.id) ?? 0
          }
          latestUserMessageId={latestUserMessageId}
          message={item.message}
          onApprovalDecision={handleApprovalDecision}
          onEditMessage={handleEditMessage}
          onForkMessage={handleForkMessage}
          onRewindMessage={canRewind ? handleRewindMessage : undefined}
          onInterruptAllSubagents={handleInterruptAllSubagents}
          onInterruptSubagent={handleInterruptSubagent}
          onOpenSettings={handleOpenSettings}
          onRegenerateMessage={handleRegenerateMessage}
          onRestartProxy={handleRestartProxy}
          onRevertTurnDiff={handleRevertTurnDiff}
          onSendTurnReview={handleSendTurnReview}
          onSendSubagentMessage={handleSendSubagentMessage}
          pendingApproval={pendingApproval}
          restartPending={restartPending}
          savedToolCalls={
            savedToolCallsByMessage.get(item.message.id) ??
            EMPTY_SAVED_TOOL_CALLS
          }
          sessionBacked={sessionBacked}
          showTurnGutter={showTurnGutter}
          showThinkingIndicator={showThinkingIndicator}
          streaming={streaming}
          subagents={stableSubagents}
          taskPlan={taskPlan}
          toolCalls={stableToolCalls}
          turnStartedAt={turnStartedAt}
          transcriptTurns={transcriptTurns}
        />
      ) : (
        <ThreadNoticePill
          key={`stream-notice-${item.notice.id}`}
          notice={item.notice}
        />
      )
    );
  }

  return (
    <div
      className="relative min-h-0 flex-1 overflow-y-auto px-6 py-5"
      onClickCapture={(event) => {
        noteReaderAction(event);
        // The card opens after this event. An update can come before the
        // resize observer sees the new height.
        window.setTimeout(settleReaderAction);
      }}
      onPointerDown={(event) => {
        beforeTab.current = null;
        // The scrollbar, or the middle button that pans on Windows and Linux.
        if (event.target === event.currentTarget || event.button === 1) {
          readerHoldsScrollbar.current = true;
        }
      }}
      onPointerMove={(event) => {
        // A drag that selects text can scroll. A press on a control does not.
        if (event.buttons !== 0 && window.getSelection()?.isCollapsed === false) {
          noteReaderScrollInput();
        }
      }}
      onScroll={updatePinnedState}
      onTouchMove={noteReaderScrollInput}
      onWheel={noteReaderScrollInput}
      ref={scrollerRef}
    >
      {/* `before` ends the press before the update is on the page, so a control
          that opens a card must keep its open state below MessageList. */}
      <AroundUpdate after={notePageUpdate} before={settleReaderAction} />
      <div
        ref={contentRef}
        className={`mx-auto flex max-w-4xl flex-col gap-2.5 ${
          showEmptyState ? "min-h-full justify-center" : ""
        }`}
      >
        {showEmptyState ? (
          <EmptyThreadState
            connectPending={connectPending}
            emptyState={emptyState}
            onConnectChatGpt={onConnectChatGpt}
            onRestart={onRestartProxy}
            onSuggestion={onSuggestion}
            restartPending={restartPending}
          />
        ) : (
          <>
            {(rewindStart < 0 ? streamItems : streamItems.slice(0, rewindStart)).map(renderStreamItem)}
            {rewindStart >= 0 ? (
              <>
                <RewindBanner
                  count={rewindDiscarded}
                  onUndo={onUndoRewind}
                />
                {/* Discarded turns stay readable but take no action until
                    Undo; the next send removes them. */}
                <div
                  className="flex flex-col gap-2.5 opacity-50"
                  data-rewind-discarded=""
                  inert
                >
                  {streamItems.slice(rewindStart).map(renderStreamItem)}
                </div>
              </>
            ) : null}
          </>
        )}

        {continuationNotice}
        {stopCard ? (
          stopCard
        ) : chatError ? (
          <div className="rounded-lg border border-danger/40 bg-danger-surface/55 p-4 text-sm text-danger">
            {chatError}
            <ErrorRecoveryActions
              error={chatError}
              onOpenSettings={onOpenSettings}
              onRunInNewWorktree={onRunInNewWorktree}
              onRestartProxy={onRestartProxy}
              restartPending={restartPending}
            />
          </div>
        ) : null}
      </div>

      {showJump ? (
        // No height of its own: the button must not change the end it goes to.
        <div className="pointer-events-none sticky bottom-4 z-10 flex h-0 items-end justify-center">
          <button
            className="pointer-events-auto shrink-0 rounded-full border border-surface-border/30 bg-surface-raised/95 px-3 py-2 text-sm text-content-primary shadow-lg shadow-[rgb(var(--shadow-color)/0.18)] backdrop-blur-xl transition-colors duration-150 hover:border-accent/60 hover:bg-surface-panel"
            onClick={() => {
              pinnedToBottom.current = true;
              heldPlaceTop.current = null;
              readerActed.current = false;
              setShowJump(false);
              scrollToBottom();
            }}
            type="button"
          >
            {t("Scroll to bottom")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

// Function components have no hook that runs before React changes the page.
class AroundUpdate extends Component<{ after: () => void; before: () => void }> {
  getSnapshotBeforeUpdate() {
    this.props.before();
    return null;
  }

  componentDidUpdate() {
    this.props.after();
  }

  render() {
    return null;
  }
}

function readGeometry(scroller: HTMLElement): TranscriptGeometry {
  return {
    top: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
  };
}

type MessageRowProps = {
  actionsDisabled: boolean;
  approvalDecisionPending: boolean;
  canRegenerate: boolean;
  compaction: ConversationCompaction | null;
  effort?: string;
  groupedTurnDiffs: GroupedTurnDiff[];
  laterMessageCount: number;
  latestUserMessageId: string | null;
  message: UiMessage;
  onApprovalDecision: MessageListProps["onApprovalDecision"];
  onEditMessage: MessageListProps["onEditMessage"];
  onForkMessage: MessageListProps["onForkMessage"];
  onRewindMessage?: (message: UiMessage) => void;
  onInterruptAllSubagents: MessageListProps["onInterruptAllSubagents"];
  onInterruptSubagent: MessageListProps["onInterruptSubagent"];
  onOpenSettings: MessageListProps["onOpenSettings"];
  onRegenerateMessage: MessageListProps["onRegenerateMessage"];
  onRestartProxy: MessageListProps["onRestartProxy"];
  onRevertTurnDiff: MessageListProps["onRevertTurnDiff"];
  onSendTurnReview: MessageListProps["onSendTurnReview"];
  onSendSubagentMessage: MessageListProps["onSendSubagentMessage"];
  pendingApproval: ToolCallUi | null;
  restartPending: boolean;
  sessionBacked: boolean;
  showTurnGutter: boolean;
  showThinkingIndicator: boolean;
  streaming: boolean;
  subagents: SubagentThread[];
  taskPlan: TaskPlan | null;
  savedToolCalls: TurnToolCall[];
  toolCalls: ToolCallUi[];
  transcriptTurns: TranscriptTurnIndex;
  turnStartedAt: number | null;
};

const MessageRow = memo(function MessageRow({
  actionsDisabled,
  approvalDecisionPending,
  canRegenerate,
  compaction,
  effort,
  groupedTurnDiffs,
  laterMessageCount,
  latestUserMessageId,
  message,
  onApprovalDecision,
  onEditMessage,
  onForkMessage,
  onRewindMessage,
  onInterruptAllSubagents,
  onInterruptSubagent,
  onOpenSettings,
  onRegenerateMessage,
  onRestartProxy,
  onRevertTurnDiff,
  onSendTurnReview,
  onSendSubagentMessage,
  pendingApproval,
  restartPending,
  sessionBacked,
  showTurnGutter,
  showThinkingIndicator,
  streaming,
  subagents,
  taskPlan,
  savedToolCalls,
  toolCalls,
  transcriptTurns,
  turnStartedAt,
}: MessageRowProps) {
  const isUser = message.role === "user";
  const isCurrentTurn = message.id === latestUserMessageId;
  const userTurn = useMemo(
    () => ({
      messageId: message.id,
      messageCreatedAt: message.createdAt,
      replyMessageIds: replyIdsForUserMessage(transcriptTurns, message.id),
      latestUserMessageId,
      streaming,
      knownMessageIds: transcriptTurns.knownMessageIds,
    }),
    [
      latestUserMessageId,
      message.createdAt,
      message.id,
      streaming,
      transcriptTurns,
    ],
  );
  const diffsForTurn = useMemo(
    () =>
      isUser
        ? groupedTurnDiffs.filter((turnDiff) =>
            artifactBelongsToUserTurn(turnDiff, userTurn),
          )
        : [],
    [groupedTurnDiffs, isUser, userTurn],
  );
  const subagentsForTurn = useMemo(
    () =>
      isUser
        ? subagents.filter((thread) =>
            artifactBelongsToUserTurn(thread, userTurn),
          )
        : [],
    [isUser, subagents, userTurn],
  );
  // An output event of the current turn must not change the earlier turns.
  const liveToolCalls = isCurrentTurn ? toolCalls : EMPTY_TOOL_CALLS;
  const turnIsRunning = isCurrentTurn && streaming;
  const turnToolCalls = useMemo(
    () =>
      isUser
        ? toolCallsForTurn(savedToolCalls, liveToolCalls, turnIsRunning)
        : EMPTY_TOOL_CALLS,
    [isUser, liveToolCalls, savedToolCalls, turnIsRunning],
  );
  const showTaskPlan =
    isUser &&
    shouldShowTaskPlanForUserTurn(
      message.id,
      latestUserMessageId,
      streaming,
      taskPlan !== null,
    );

  return (
    <>
      <MessageBubble
        actionsDisabled={actionsDisabled}
        canRegenerate={canRegenerate}
        effort={effort}
        laterMessageCount={laterMessageCount}
        message={message}
        sessionBacked={sessionBacked}
        showTurnGutter={showTurnGutter}
        onEdit={onEditMessage}
        onFork={onForkMessage}
        onRewind={onRewindMessage}
        onOpenSettings={onOpenSettings}
        onRegenerate={onRegenerateMessage}
        onRestartProxy={onRestartProxy}
        restartPending={restartPending}
      />

      {isUser ? (
        <>
          {showTaskPlan && taskPlan ? (
            <TaskPlanCard active taskPlan={taskPlan} />
          ) : null}

          <SubagentActivityPanel
            onInterrupt={onInterruptSubagent}
            onSendMessage={onSendSubagentMessage}
            onStopAll={onInterruptAllSubagents}
            threads={subagentsForTurn}
            toolCalls={liveToolCalls}
          />

          <ToolCallGroup
            collapsed={!isCurrentTurn}
            streaming={isCurrentTurn && streaming}
            toolCalls={turnToolCalls}
          />

          {isCurrentTurn && showThinkingIndicator ? (
            <ThinkingIndicator
              label="Thinking"
              turnStartedAt={turnStartedAt}
            />
          ) : null}

          {diffsForTurn.map((turnDiff) => (
            <TurnDiffGroup
              conversationId={message.conversationId}
              disabled={actionsDisabled}
              key={turnDiff.turnId}
              onRevert={() => onRevertTurnDiff(turnDiff.turnId)}
              onSend={onSendTurnReview}
              turnDiff={turnDiff}
            />
          ))}

          {isCurrentTurn && pendingApproval ? (
            <ApprovalCard
              approval={pendingApproval}
              decisionPending={approvalDecisionPending}
              onDecision={onApprovalDecision}
            />
          ) : null}
        </>
      ) : null}

      {isCompactionBoundaryMessage(message, compaction) ? (
        <CompactionDivider />
      ) : null}
    </>
  );
});

function useStableCallback<Arguments extends unknown[], Result>(
  callback: (...args: Arguments) => Result,
) {
  const callbackRef = useRef(callback);
  useLayoutEffect(() => {
    callbackRef.current = callback;
  }, [callback]);
  return useCallback(
    (...args: Arguments) => callbackRef.current(...args),
    [],
  );
}

function CompactionDivider() {
  const t = useT();
  return (
    <div
      aria-label={t("Context compacted")}
      className="my-1 flex items-center gap-3 text-content-muted"
      role="separator"
    >
      <span className="h-px flex-1 bg-surface-border/30" />
      <span className="font-mono text-meta">
        {t("Context compacted, older messages summarized for the model")}
      </span>
      <span className="h-px flex-1 bg-surface-border/30" />
    </div>
  );
}

function TaskPlanCard({
  active,
  taskPlan,
}: {
  active: boolean;
  taskPlan: TaskPlan;
}) {
  const t = useT();
  const completed = taskPlan.plan.filter(
    (item) => item.status === "completed",
  ).length;
  return (
    <div
      className="sticky top-0 z-raised-content -mx-1 bg-surface-base/95 px-1 py-1 backdrop-blur-xl"
      data-task-plan-active={active ? "true" : "false"}
    >
      <section
        aria-label={t("Task progress")}
        className="overflow-hidden rounded-lg border border-surface-border/25 bg-surface-panel/45"
      >
        <div className="flex items-center justify-between gap-3 border-b border-surface-border/20 px-3 py-2">
          <span className="text-xs font-medium text-content-secondary">
            {t("Tasks")}
          </span>
          <span className="font-mono text-meta text-content-muted">
            {t("{completed}/{total}", {
              completed,
              total: taskPlan.plan.length,
            })}
          </span>
        </div>
        {taskPlan.explanation ? (
          <p className="px-3 pt-2 text-xs text-content-muted">
            {taskPlan.explanation}
          </p>
        ) : null}
        <ol className="space-y-1 px-3 py-2.5">
          {taskPlan.plan.map((item, index) => (
            <li className="flex items-start gap-2 text-xs" key={`${index}-${item.step}`}>
              <span
                aria-hidden
                className={`mt-0.5 w-3.5 shrink-0 text-center font-mono ${
                  item.status === "completed"
                    ? "text-accent"
                    : item.status === "in_progress"
                      ? "text-warning"
                      : "text-content-muted"
                }`}
              >
                {item.status === "completed"
                  ? "✓"
                  : item.status === "in_progress"
                    ? "•"
                    : "○"}
              </span>
              <span
                className={
                  item.status === "completed"
                    ? "text-content-muted line-through"
                    : "text-content-secondary"
                }
              >
                {item.step}
              </span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function EmptyThreadState({
  connectPending,
  emptyState,
  onConnectChatGpt,
  onRestart,
  onSuggestion,
  restartPending,
}: {
  connectPending: boolean;
  emptyState: EmptyStateContent;
  onConnectChatGpt: () => void;
  onRestart: () => void;
  onSuggestion: (text: string) => void;
  restartPending: boolean;
}) {
  const t = useT();
  const suggestions = [
    { label: t("Explain this repo"), value: "Explain this repo" },
    { label: t("Review my changes"), value: "Review my uncommitted changes" },
    { label: t("Fix the failing test"), value: "Fix the failing test" },
  ];

  return (
    <div className="flex flex-col items-center text-center">
      <div className="text-mark font-semibold leading-none text-accent opacity-90">
        {"\u00bd"}
      </div>
      <h2 className="mt-5 text-lg font-semibold text-content-primary">
        {emptyState.title}
      </h2>
      <p className="mt-2 max-w-md text-sm leading-6 text-content-secondary">
        {emptyState.description}
      </p>
      {emptyState.showConnectChatGpt ? (
        <button
          className="mt-4 rounded-md bg-accent px-3 py-2 text-sm font-semibold text-accent-contrast transition-colors duration-150 hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-60"
          disabled={connectPending}
          onClick={onConnectChatGpt}
          type="button"
        >
          {connectPending
            ? t("Waiting for ChatGPT...")
            : t("Connect ChatGPT")}
        </button>
      ) : null}
      {emptyState.showRestart ? (
        <button
          className="mt-4 rounded-md border border-danger/35 bg-danger/10 px-3 py-2 text-sm font-medium text-danger transition-colors duration-150 hover:bg-danger/15 disabled:cursor-not-allowed disabled:opacity-45"
          disabled={restartPending}
          onClick={onRestart}
          type="button"
        >
          {restartPending ? t("Restarting...") : t("Restart")}
        </button>
      ) : null}
      {emptyState.showSuggestions ? (
        <div className="mt-5 flex flex-wrap justify-center gap-2">
          {suggestions.map((suggestion) => (
            <button
              className="rounded-full border border-surface-border/30 px-4 py-2 text-sm text-content-secondary transition-colors hover:border-accent/45 hover:bg-surface-raised hover:text-content-primary"
              key={suggestion.label}
              onClick={() => onSuggestion(suggestion.value)}
              type="button"
            >
              {suggestion.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function RewindBanner({
  count,
  onUndo,
}: {
  count: number;
  onUndo?: () => void;
}) {
  const t = useT();
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-accent/30 bg-accent/5 px-3 py-2 font-mono text-meta text-content-secondary"
      data-rewind-banner=""
      role="status"
    >
      <span className="text-accent">
        {count === 1
          ? t("Rewound to here. Sending removes 1 message from this conversation.")
          : t("Rewound to here. Sending removes {count} messages from this conversation.", {
              count,
            })}
      </span>
      <span className="text-content-muted">
        {t("Project files are not changed.")}
      </span>
      {onUndo ? (
        <button
          className="ml-auto rounded-full border border-surface-border/30 px-2 py-0.5 text-meta text-content-primary transition-colors duration-150 hover:bg-surface-raised"
          data-rewind-undo=""
          onClick={onUndo}
          type="button"
        >
          {t("Undo rewind")}
        </button>
      ) : null}
    </div>
  );
}

const ThreadNoticePill = memo(function ThreadNoticePill({
  notice,
}: {
  notice: ThreadNotice;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const copyResetTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    // Clear the reset timer on unmount.
    return () => window.clearTimeout(copyResetTimer.current);
  }, []);

  async function copyNotice() {
    if (await copyText(notice.text)) {
      setCopied(true);
      window.clearTimeout(copyResetTimer.current);
      copyResetTimer.current = window.setTimeout(() => setCopied(false), 1200);
    }
  }

  if (notice.copyable) {
    return (
      <div className="flex justify-center">
        <div className="w-full max-w-2xl rounded-lg border border-accent/30 bg-accent/5 px-3 py-2 font-mono text-meta text-accent">
          <div className="flex items-start gap-3">
            <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono">
              {"\u2691"} {notice.text}
            </pre>
            <button
              className="shrink-0 rounded-full border border-surface-border/30 px-2 py-0.5 text-meta text-content-muted transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary"
              onClick={() => void copyNotice()}
              type="button"
            >
              {copied ? t("Copied") : t("Copy")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-center">
      <span className="rounded-full border border-accent/30 bg-accent/5 px-3 py-1 font-mono text-meta text-accent">
        {"\u2691"} {notice.text}
      </span>
    </div>
  );
});

function ThinkingIndicator({
  label,
  turnStartedAt,
}: {
  label: "Thinking" | "Reasoning";
  turnStartedAt: number | null;
}) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [turnStartedAt]);

  const elapsedSeconds =
    turnStartedAt === null
      ? 0
      : Math.max(0, Math.floor((now - turnStartedAt) / 1000));

  return (
    <div className="flex justify-start">
      <div className="inline-flex items-center gap-2">
        <span className="thinking-dot" aria-hidden />
        <span className="font-mono text-meta text-content-muted">
          {label === "Thinking"
            ? t("Thinking · {seconds}s", { seconds: elapsedSeconds })
            : t("Reasoning · {seconds}s", { seconds: elapsedSeconds })}
        </span>
      </div>
    </div>
  );
}

/** The text that the user approves. A long one scrolls in a box, and the box
 *  always tells that there is more: a macOS scroll bar hides when it is idle,
 *  so a box that ends between two lines looks complete. */
function ApprovalCommand({ text }: { text: string }) {
  const t = useT();
  const boxRef = useRef<HTMLPreElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [fit, setFit] = useState({ overflows: false, moreBelow: false });

  const measure = useCallback(() => {
    const box = boxRef.current;
    if (!box) return;
    const overflows = box.scrollHeight - box.clientHeight > 1;
    const moreBelow =
      box.scrollHeight - box.clientHeight - box.scrollTop > 1;
    setFit((current) =>
      current.overflows === overflows && current.moreBelow === moreBelow
        ? current
        : { overflows, moreBelow },
    );
  }, []);

  useLayoutEffect(() => {
    measure();
    const box = boxRef.current;
    if (!box) return;
    // The width of the card decides how many lines the text has.
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [expanded, measure, text]);

  return (
    <div className="overflow-hidden rounded-lg border border-surface-border/20 bg-code-bg">
      <div className="relative">
        <pre
          className={`${expanded ? "" : "max-h-60 "}overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-xs leading-5 text-content-primary [overflow-wrap:anywhere] focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent`}
          data-approval-command=""
          onScroll={measure}
          ref={boxRef}
          tabIndex={-1}
        >
          {text}
        </pre>
        {fit.moreBelow ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-code-bg to-transparent"
            data-approval-more=""
          />
        ) : null}
      </div>
      {fit.overflows ? (
        <button
          className="block w-full border-t border-surface-border/20 px-3 py-1.5 text-left text-xs font-medium text-content-secondary transition hover:text-content-primary focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          onClick={() => {
            // The button goes away, so the text takes its focus.
            boxRef.current?.focus({ preventScroll: true });
            setExpanded(true);
          }}
          type="button"
        >
          {t("Show the full text")}
        </button>
      ) : null}
    </div>
  );
}

function ApprovalCard({
  approval,
  decisionPending,
  onDecision,
}: {
  approval: ToolCallUi;
  decisionPending: boolean;
  onDecision: (
    callId: string,
    decision: "approved" | "approvedForSession" | "denied",
    paths?: string[],
    elicitationContent?: Record<string, McpElicitationValue>,
  ) => void;
}) {
  const t = useT();
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [approveForSession, setApproveForSession] = useState(false);
  const [elicitationValues, setElicitationValues] = useState<
    Record<string, McpElicitationValue>
  >({});
  const isPatch = approval.toolKind === "apply_patch";
  const isMcp = approval.toolKind === "mcp";
  const isElicitation = approval.toolKind === "mcp_elicitation";
  const isBrowser = approval.toolKind === "browser";
  const requiredChanges = (approval.fileChanges ?? []).filter(
    (change) => change.requiresApproval && !change.approved,
  );
  const approveDisabled = isPatch
    ? requiredChanges.length > 0 && selectedPaths.length < requiredChanges.length
    : isElicitation && approval.elicitationMode === "form"
      ? !elicitationFormIsComplete(approval, elicitationValues)
      : false;

  useEffect(() => {
    setApproveForSession(false);
    setSelectedPaths(
      (approval.fileChanges ?? [])
        .filter((change) => change.requiresApproval && !change.approved)
        .map((change) => change.path),
    );
    setElicitationValues(initialElicitationValues(approval));
  }, [approval.callId, approval.fileChanges, approval.elicitationSchema]);

  return (
    <section
      className="rounded-xl border border-warning/35 bg-warning-surface/35 px-4 py-3"
      data-approval-card="current"
    >
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-content-primary">
            {isPatch
              ? t("Wants to edit files")
              : isElicitation
                ? approval.elicitationMode === "url"
                  ? t("Needs to open an external page")
                  : t("Needs information to continue")
              : isMcp
                ? t("Wants to call an external tool")
                : isBrowser
                  ? t("Wants to control the browser")
                  : t("Wants to run a command")}
          </h3>
          {approval.cwd ? (
            <span className="mt-0.5 block truncate font-mono text-meta text-content-muted">
              {approval.cwd}
            </span>
          ) : null}
        </div>
        {!isMcp && !isElicitation ? (
          <label className="flex shrink-0 items-center gap-1.5 self-center text-xs text-content-muted">
            <input
              checked={approveForSession}
              onChange={(event) => setApproveForSession(event.target.checked)}
              type="checkbox"
            />
            {t("This session")}
          </label>
        ) : null}
        <button
          className="shrink-0 rounded-lg border border-surface-border/30 px-4 py-2 text-sm text-content-secondary transition-colors hover:bg-surface-raised hover:text-content-primary disabled:opacity-50"
          data-approval-action="deny"
          disabled={decisionPending}
          onClick={() =>
            onDecision(
              approval.callId,
              "denied",
              undefined,
              isElicitation ? elicitationValues : undefined,
            )
          }
          type="button"
        >
          {t("Deny")}
        </button>
        <button
          className="shrink-0 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-accent-contrast transition-colors hover:bg-accent-strong disabled:opacity-60"
          data-approval-action="approve"
          disabled={decisionPending || approveDisabled}
          onClick={() =>
            onDecision(
              approval.callId,
              approveForSession && !isMcp && !isElicitation
                ? "approvedForSession"
                : "approved",
              selectedPaths,
              isElicitation
                ? elicitationSubmissionValues(approval, elicitationValues)
                : undefined,
            )
          }
          type="button"
        >
          {isElicitation && approval.elicitationMode === "url"
            ? t("Open & continue")
            : isElicitation
              ? t("Submit")
              : t("Allow")}
        </button>
      </div>

      <div className="mt-3 space-y-2 text-sm text-content-secondary">
        {/* The whole text: a cut command can hide what the user allows. A patch
            has no command, and its files are listed below. */}
        {!isPatch && approval.command ? (
          <ApprovalCommand key={approval.callId} text={approval.command} />
        ) : null}

        {isElicitation && approval.elicitationMode === "form" ? (
          <McpElicitationForm
            approval={approval}
            values={elicitationValues}
            onChange={(name, value) =>
              setElicitationValues((current) => ({ ...current, [name]: value }))
            }
          />
        ) : null}

        {isElicitation && approval.elicitationMode === "url" && approval.elicitationUrl ? (
          <div className="rounded-lg border border-warning/30 bg-surface-raised/45 px-3 py-2">
            <span className="mb-1 block text-xs text-content-muted">
              {t("Review the complete destination before opening it:")}
            </span>
            <code className="block break-all font-mono text-xs text-content-primary">
              {approval.elicitationUrl}
            </code>
          </div>
        ) : null}

        {isPatch ? (
          <div className="max-h-48 space-y-1 overflow-auto rounded-lg border border-surface-border/20 bg-surface-raised/45 p-2">
            {(approval.fileChanges ?? []).map((change) => (
              <label
                className="flex items-start gap-2 rounded-md px-2 py-1.5 text-xs text-content-secondary"
                key={`${change.changeType}-${change.path}`}
              >
                <input
                  checked={
                    !change.requiresApproval ||
                    change.approved ||
                    selectedPaths.includes(change.path)
                  }
                  className="mt-0.5"
                  disabled={!change.requiresApproval || change.approved}
                  onChange={(event) => {
                    setSelectedPaths((current) =>
                      event.target.checked
                        ? [...new Set([...current, change.path])]
                        : current.filter((path) => path !== change.path),
                    );
                  }}
                  type="checkbox"
                />
                <span className="min-w-0 flex-1">
                  <span className="mr-2 rounded-full border border-surface-border/25 px-1.5 py-0.5 font-mono text-meta">
                    {fileChangeTypeLabel(change.changeType, t)}
                  </span>
                  <code className="break-all font-mono">{change.path}</code>
                </span>
              </label>
            ))}
          </div>
        ) : null}

        {approval.justification ? (
          <div className="rounded-lg border border-surface-border/20 bg-surface-raised/45 px-3 py-2 text-content-secondary">
            {approval.justification}
          </div>
        ) : null}

        {approval.warning ? (
          <div className="rounded-lg border border-warning/30 bg-warning-surface/45 px-3 py-2 text-warning">
            {approval.warning}
          </div>
        ) : null}
      </div>

      <div className="mt-2 text-right font-mono text-meta text-content-muted">
        {t("\u23ce allow \u00b7 \u232b deny - when not typing")}
      </div>
    </section>
  );
}

function initialElicitationValues(approval: ToolCallUi) {
  return Object.fromEntries(
    Object.entries(approval.elicitationSchema?.properties ?? {}).map(
      ([name, field]) => [name, initialElicitationValue(field)],
    ),
  ) as Record<string, McpElicitationValue>;
}

function initialElicitationValue(field: McpElicitationField): McpElicitationValue {
  if (field.default !== undefined) {
    return field.default;
  }
  if (field.type === "boolean") {
    return false;
  }
  if (field.type === "array") {
    return [];
  }
  return "";
}

function elicitationFormIsComplete(
  approval: ToolCallUi,
  values: Record<string, McpElicitationValue>,
) {
  return (approval.elicitationSchema?.required ?? []).every((name) => {
    const field = approval.elicitationSchema?.properties[name];
    const value = values[name];
    if (!field || value === undefined) {
      return false;
    }
    if (field.type === "string") {
      return typeof value === "string" && value.trim().length > 0;
    }
    if (field.type === "number" || field.type === "integer") {
      return typeof value === "number" && Number.isFinite(value);
    }
    if (field.type === "array") {
      return Array.isArray(value) && value.length > 0;
    }
    return typeof value === "boolean";
  });
}

function elicitationSubmissionValues(
  approval: ToolCallUi,
  values: Record<string, McpElicitationValue>,
) {
  const output: Record<string, McpElicitationValue> = {};
  for (const [name, field] of Object.entries(
    approval.elicitationSchema?.properties ?? {},
  )) {
    const value = values[name];
    if (value === undefined) {
      continue;
    }
    if (
      (field.type === "number" || field.type === "integer") &&
      typeof value !== "number"
    ) {
      continue;
    }
    output[name] = value;
  }
  return output;
}

function McpElicitationForm({
  approval,
  values,
  onChange,
}: {
  approval: ToolCallUi;
  values: Record<string, McpElicitationValue>;
  onChange: (name: string, value: McpElicitationValue) => void;
}) {
  const t = useT();
  const required = new Set(approval.elicitationSchema?.required ?? []);
  const fields = Object.entries(approval.elicitationSchema?.properties ?? {});
  if (fields.length === 0) {
    return (
      <div className="rounded-lg border border-surface-border/20 bg-surface-raised/45 px-3 py-2 text-xs text-content-secondary">
        {t(
          "This server only needs your confirmation; no information will be sent.",
        )}
      </div>
    );
  }
  return (
    <div className="max-h-72 space-y-3 overflow-auto rounded-lg border border-surface-border/20 bg-surface-raised/45 p-3">
      {fields.map(([name, field]) => (
        <McpElicitationFieldInput
          field={field}
          key={name}
          name={name}
          onChange={(value) => onChange(name, value)}
          required={required.has(name)}
          value={values[name] ?? initialElicitationValue(field)}
        />
      ))}
    </div>
  );
}

function McpElicitationFieldInput({
  field,
  name,
  onChange,
  required,
  value,
}: {
  field: McpElicitationField;
  name: string;
  onChange: (value: McpElicitationValue) => void;
  required: boolean;
  value: McpElicitationValue;
}) {
  const t = useT();
  const label = field.title?.trim() || name;
  const inputClass =
    "mt-1 w-full rounded-md border border-surface-border/30 bg-surface-base px-2.5 py-2 text-sm text-content-primary";
  return (
    <label className="block text-xs text-content-secondary">
      <span className="font-medium text-content-primary">
        {label}
        {required ? <span className="ml-1 text-warning">*</span> : null}
      </span>
      {field.description ? (
        <span className="mt-0.5 block text-meta text-content-muted">
          {field.description}
        </span>
      ) : null}
      {field.type === "boolean" ? (
        <span className="mt-2 flex items-center gap-2">
          <input
            checked={value === true}
            onChange={(event) => onChange(event.target.checked)}
            type="checkbox"
          />
          <span>{value === true ? t("Yes") : t("No")}</span>
        </span>
      ) : field.type === "array" && field.items?.enum ? (
        <span className="mt-2 grid gap-1.5">
          {field.items.enum.map((option) => {
            const selected = Array.isArray(value) && value.includes(option);
            return (
              <span className="flex items-center gap-2" key={option}>
                <input
                  checked={selected}
                  onChange={(event) => {
                    const current = Array.isArray(value) ? value : [];
                    onChange(
                      event.target.checked
                        ? [...new Set([...current, option])]
                        : current.filter((item) => item !== option),
                    );
                  }}
                  type="checkbox"
                />
                {option}
              </span>
            );
          })}
        </span>
      ) : field.enum?.length ? (
        <select
          className={inputClass}
          onChange={(event) => onChange(JSON.parse(event.target.value))}
          required={required}
          value={JSON.stringify(value)}
        >
          <option value={JSON.stringify("")}>{t("Select…")}</option>
          {field.enum.map((option) => (
            <option key={JSON.stringify(option)} value={JSON.stringify(option)}>
              {String(option)}
            </option>
          ))}
        </select>
      ) : field.type === "number" || field.type === "integer" ? (
        <input
          className={inputClass}
          max={field.maximum}
          min={field.minimum}
          onChange={(event) =>
            onChange(event.target.value === "" ? "" : Number(event.target.value))
          }
          required={required}
          step={field.type === "integer" ? 1 : "any"}
          type="number"
          value={typeof value === "number" ? value : ""}
        />
      ) : field.type === "array" ? (
        <input
          className={inputClass}
          onChange={(event) =>
            onChange(
              event.target.value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean),
            )
          }
          placeholder={t("Separate values with commas")}
          required={required}
          type="text"
          value={Array.isArray(value) ? value.join(", ") : ""}
        />
      ) : (
        <input
          className={inputClass}
          maxLength={field.maxLength}
          minLength={field.minLength}
          onChange={(event) => onChange(event.target.value)}
          required={required}
          type={field.format === "email" ? "email" : field.format === "uri" ? "url" : "text"}
          value={typeof value === "string" ? value : ""}
        />
      )}
    </label>
  );
}

// The calls of an earlier turn stay behind one line. Their cards mount when
// the reader opens the line, so a long conversation stays light.
function ToolCallGroup({
  collapsed,
  streaming,
  toolCalls,
}: {
  collapsed: boolean;
  streaming: boolean;
  toolCalls: ToolCallUi[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (toolCalls.length === 0) {
    return null;
  }
  if (!collapsed || toolCalls.length === 1) {
    return <ToolCallCards streaming={streaming} toolCalls={toolCalls} />;
  }
  const failedCount = toolCalls.filter(toolCallFailed).length;
  return (
    <details
      className="group/turn-tools text-sm"
      data-turn-tool-calls
      onToggle={(event) => setOpen(event.currentTarget.open)}
      open={open}
    >
      <summary className="flex w-fit cursor-pointer list-none items-center gap-2 rounded-md px-3 py-1 text-xs text-content-muted transition-colors hover:text-content-secondary">
        <span
          aria-hidden
          className="shrink-0 transition-transform group-open/turn-tools:rotate-90"
        >
          {"\u203a"}
        </span>
        <span>{t("{count} actions", { count: toolCalls.length })}</span>
        {failedCount > 0 ? (
          <span className="text-danger">
            {t("{count} failed", { count: failedCount })}
          </span>
        ) : null}
      </summary>
      {open ? (
        <div className="pt-2">
          <ToolCallCards streaming={streaming} toolCalls={toolCalls} />
        </div>
      ) : null}
    </details>
  );
}

function ToolCallCards({
  streaming,
  toolCalls,
}: {
  streaming: boolean;
  toolCalls: ToolCallUi[];
}) {
  return (
    <div className="space-y-2">
      {toolCalls.map((toolCall) => (
        <ToolCallCard
          key={toolCall.callId}
          streaming={streaming}
          toolCall={toolCall}
        />
      ))}
    </div>
  );
}

function fileChangeTypeLabel(
  changeType: PatchFileChange["changeType"],
  t: Translate,
) {
  switch (changeType) {
    case "add":
      return t("add");
    case "delete":
      return t("delete");
    case "update":
      return t("update");
    case "move_source":
      return t("move_source");
    case "move_target":
      return t("move_target");
  }
}

function toolCallFailed(toolCall: ToolCallUi) {
  const status = toolCall.status.toLowerCase();
  const failedStatus = ["failed", "error", "denied", "cancelled", "interrupted"].some((value) =>
    status.includes(value),
  );
  return failedStatus || (toolCall.exitCode != null && toolCall.exitCode !== 0);
}

// A command stopped by a signal (a kill, Stop, a flag turned off) did not
// fail on its own; the card says so instead of leaving only the ×.
function toolCallInterrupted(toolCall: ToolCallUi) {
  const status = toolCall.status.toLowerCase();
  return ["interrupted", "cancelled", "canceled"].some((value) =>
    status.includes(value),
  );
}

function ToolCallCard({
  streaming,
  toolCall,
}: {
  streaming: boolean;
  toolCall: ToolCallUi;
}) {
  const t = useT();
  const failed = toolCallFailed(toolCall);
  const status = toolCall.status.toLowerCase();
  const running = isOpenToolCallStatus(status);
  return (
    <details
      className="group/tool overflow-hidden rounded-lg border border-surface-border/20 bg-surface-panel/35 text-sm"
      data-acp-tool-call={toolCall.toolKind === "acp" ? toolCall.callId : undefined}
      data-tool-running={running ? "" : undefined}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-content-secondary transition-colors hover:bg-surface-raised/55">
        <span
          className={`w-4 shrink-0 text-center font-mono text-sm ${
            failed ? "text-danger" : running ? "text-warning" : "text-accent"
          }`}
          aria-hidden
        >
          {failed ? "×" : running ? "•" : "✓"}
        </span>
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-content-secondary">
          {toolReceiptLabel(toolCall, t)}
        </code>
        {toolCall.toolKind === "acp" ? (
          <AcpToolCallBadges toolCall={toolCall} />
        ) : null}
        {toolCall.toolKind === "shell" && toolCall.rtkRoute ? (
          <span
            className="shrink-0 rounded-full border border-accent/25 bg-accent/5 px-1.5 py-0.5 text-meta uppercase tracking-wide text-accent"
            title={
              toolCall.rtkRoute === "rewritten"
                ? t(
                    "RTK replaced this command with a token-filtering equivalent.",
                  )
                : t(
                    "RTK tracked this command, but no safe output rewrite was available.",
                  )
            }
          >
            {toolCall.rtkRoute === "rewritten"
              ? t("RTK rewrite")
              : t("RTK tracked")}
          </span>
        ) : null}
        {toolCall.exitCode ? (
          <span className="shrink-0 font-mono text-meta text-danger">
            {t("exit {exitCode}", { exitCode: toolCall.exitCode })}
          </span>
        ) : null}
        {toolCallInterrupted(toolCall) ? (
          <span
            className="shrink-0 font-mono text-meta text-danger"
            data-tool-interrupted=""
          >
            {t("interrupted")}
          </span>
        ) : null}
        <CommandTime
          live={streaming && status === "running"}
          startedAt={toolCall.startedAt}
          wallTimeMs={toolCall.wallTimeMs}
        />
        {toolCall.truncatedOutput ? (
          <span className="shrink-0 font-mono text-meta text-warning">
            {t("truncated")}
          </span>
        ) : null}
        <span className="shrink-0 text-content-muted transition-transform group-open/tool:rotate-90" aria-hidden>
          {"\u203a"}
        </span>
      </summary>
      <div className="space-y-2 px-3 py-3">
        {toolCall.toolKind === "shell" && toolCall.command ? (
          <CommandText command={toolCall.command} />
        ) : null}
        <div className="grid gap-1 text-xs text-content-muted sm:grid-cols-[4rem_1fr]">
          {toolCall.cwd ? <><span>{t("Cwd")}</span><code className="min-w-0 truncate font-mono text-content-secondary">{toolCall.cwd}</code></> : null}
          {toolCall.justification ? (
            <>
              <span>{t("Reason")}</span>
              <span className="text-content-secondary">
                {toolCall.justification}
              </span>
            </>
          ) : null}
          {toolCall.warning ? (
            <>
              <span>{t("Warning")}</span>
              <span className="text-warning">{toolCall.warning}</span>
            </>
          ) : null}
        </div>
        {toolCall.toolKind === "acp" ? (
          <AcpToolCallDetails toolCall={toolCall} />
        ) : toolCall.fileChanges?.length ? (
          <div className="grid gap-1">
            {toolCall.fileChanges.map((change) => (
              <div
                className="flex min-w-0 items-center gap-2 rounded-md border border-surface-border/20 bg-surface-raised px-2 py-1 text-xs text-content-secondary"
                key={`${change.changeType}-${change.path}`}
              >
                <span className="rounded-full border border-surface-border/25 px-1.5 py-0.5 font-mono text-meta">
                  {fileChangeTypeLabel(change.changeType, t)}
                </span>
                <code className="min-w-0 flex-1 truncate font-mono">
                  {change.path}
                </code>
                {change.requiresApproval ? (
                  <span className="text-warning">
                    {change.approved ? t("approved") : t("approval")}
                  </span>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <CommandOutput toolCall={toolCall} />
        )}
      </div>
    </details>
  );
}

function acpToolKindLabel(kind: string | undefined, t: Translate) {
  switch (kind) {
    case "read":
      return t("read");
    case "edit":
      return t("edit");
    case "delete":
      return t("remove");
    case "move":
      return t("move");
    case "search":
      return t("search");
    case "execute":
      return t("execute");
    case "think":
      return t("think");
    case "fetch":
      return t("fetch");
    case "switch_mode":
      return t("switch mode");
    default:
      return t("other");
  }
}

// The kind and, while it is not done, the status of an ACP tool call. The
// icon before the title already marks a completed call.
function AcpToolCallBadges({ toolCall }: { toolCall: ToolCallUi }) {
  const t = useT();
  const status = toolCall.status.toLowerCase();
  const statusLabel =
    status === "pending"
      ? t("pending")
      : status === "running"
        ? t("in progress")
        : status === "failed"
          ? t("failed")
          : null;
  return (
    <>
      <span
        className="shrink-0 rounded-full border border-surface-border/25 px-1.5 py-0.5 font-mono text-meta text-content-muted"
        data-acp-kind={toolCall.acpKind ?? "other"}
      >
        {acpToolKindLabel(toolCall.acpKind, t)}
      </span>
      {statusLabel ? (
        <span
          className={`shrink-0 font-mono text-meta ${
            status === "failed" ? "text-danger" : "text-warning"
          }`}
          data-acp-status={status}
        >
          {statusLabel}
        </span>
      ) : null}
    </>
  );
}

function AcpToolCallDetails({ toolCall }: { toolCall: ToolCallUi }) {
  const t = useT();
  const diffCards = useMemo(
    () =>
      toolCall.diff
        ? splitDiffPayload(toolCall.diff, 0, t).map((card) => {
            const runs = diffRuns(card.diff);
            return { ...card, runs, counts: turnDiffCounts(card.diff, runs) };
          })
        : [],
    [toolCall.diff, t],
  );
  return (
    <>
      {toolCall.locations?.length ? (
        <div className="grid gap-1 text-xs text-content-muted sm:grid-cols-[4rem_1fr]">
          <span>{t("Locations")}</span>
          <div className="grid min-w-0 gap-0.5">
            {toolCall.locations.map((location, index) => (
              // An agent may report the same location twice.
              <code
                className="min-w-0 truncate font-mono text-content-secondary"
                data-acp-location=""
                key={`${index}:${location}`}
              >
                {location}
              </code>
            ))}
          </div>
        </div>
      ) : null}
      {diffCards.map((card) => (
        <FileDiffDetails counts={card.counts} key={card.id} label={card.label}>
          <DiffRunsText runs={card.runs} />
        </FileDiffDetails>
      ))}
      {toolCall.tail || diffCards.length === 0 ? (
        <CommandOutput toolCall={toolCall} />
      ) : null}
    </>
  );
}

function toolReceiptLabel(toolCall: ToolCallUi, t: Translate) {
  if (toolCall.toolKind === "acp") {
    return toolCall.command || acpToolKindLabel(toolCall.acpKind, t);
  }
  if (toolCall.toolKind === "apply_patch" && toolCall.fileChanges?.length) {
    const first = toolCall.fileChanges[0];
    const remainder = toolCall.fileChanges.length - 1;
    switch (first.changeType) {
      case "add":
        return remainder > 0
          ? t("add {path} +{count} more", {
              path: first.path,
              count: remainder,
            })
          : t("add {path}", { path: first.path });
      case "delete":
        return remainder > 0
          ? t("delete {path} +{count} more", {
              path: first.path,
              count: remainder,
            })
          : t("delete {path}", { path: first.path });
      case "move_source":
      case "move_target":
        return remainder > 0
          ? t("move {path} +{count} more", {
              path: first.path,
              count: remainder,
            })
          : t("move {path}", { path: first.path });
      case "update":
        return remainder > 0
          ? t("edit {path} +{count} more", {
              path: first.path,
              count: remainder,
            })
          : t("edit {path}", { path: first.path });
    }
  }
  return toolCall.toolKind === "mcp"
    ? t("mcp {command}", { command: toolCall.command })
    : toolCall.toolKind === "mcp_elicitation"
      ? t("mcp prompt {command}", { command: toolCall.command })
    : toolCall.toolKind === "subagent"
      ? t("agent {command}", { command: toolCall.command })
      : toolCall.toolKind === "browser"
        ? t("browser {command}", { command: toolCall.command })
        : toolCall.toolKind === "web"
          ? t("web {command}", { command: toolCall.command })
          : toolCall.command;
}

type GroupedTurnDiff = {
  turnId: string;
  anchorMessageId: string | null;
  cwd: string;
  createdAt: string;
  revertible: boolean;
  hasOutsideWorkspaceWrites: boolean;
  diffs: string[];
};

type FileDiffCard = {
  id: string;
  label: string;
  diff: string;
};

const NO_CHANGES: DiffCounts = { additions: 0, deletions: 0 };

function groupTurnDiffs(turnDiffs: TurnDiffSummary[]) {
  const grouped: GroupedTurnDiff[] = [];
  const byTurnId = new Map<string, GroupedTurnDiff>();
  for (const turnDiff of turnDiffs) {
    const hasOutsideWorkspaceWrites = turnDiff.hasOutsideWorkspaceWrites === true;
    const existing = byTurnId.get(turnDiff.turnId);
    if (existing) {
      existing.diffs.push(turnDiff.diff);
      existing.revertible = existing.revertible && turnDiff.revertible;
      existing.hasOutsideWorkspaceWrites ||= hasOutsideWorkspaceWrites;
      continue;
    }
    const next: GroupedTurnDiff = {
      turnId: turnDiff.turnId,
      anchorMessageId: turnDiff.anchorMessageId ?? null,
      cwd: turnDiff.cwd,
      createdAt: turnDiff.createdAt,
      revertible: turnDiff.revertible,
      hasOutsideWorkspaceWrites,
      diffs: [turnDiff.diff],
    };
    byTurnId.set(turnDiff.turnId, next);
    grouped.push(next);
  }
  return grouped;
}

function TurnDiffGroup({
  conversationId,
  disabled,
  onRevert,
  onSend,
  turnDiff,
}: {
  conversationId: string;
  disabled: boolean;
  onRevert: () => void;
  onSend: MessageListProps["onSendTurnReview"];
  turnDiff: GroupedTurnDiff;
}) {
  const t = useT();
  const scope = turnReviewScope(conversationId, turnDiff.turnId);
  const getScopeComments = useCallback(
    () => reviewCommentStore.getScopeSnapshot(scope),
    [scope],
  );
  // Only this turn's drafts: typing in another turn's comment does not
  // render this turn again.
  const comments = useSyncExternalStore(
    reviewCommentStore.subscribe,
    getScopeComments,
    reviewCommentStore.getServerSnapshot,
  );
  const hasDrafts = Object.keys(comments).length > 0;
  // A long conversation holds tens of thousands of diff lines. Each file
  // stays one <pre>, with one element per run of changed lines, until the
  // turn is opened for review or has drafts; only then is it parsed into lines.
  const [reviewing, setReviewing] = useState(hasDrafts);
  const lineMode = reviewing || hasDrafts;
  const [selectedLine, setSelectedLine] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const fileCards = useMemo(
    () => turnDiff.diffs
      .flatMap((diff, index) => splitDiffPayload(diff, index, t))
      .map((card) => {
        const runs = diffRuns(card.diff);
        return { ...card, runs, counts: turnDiffCounts(card.diff, runs) };
      }),
    [turnDiff.diffs, t],
  );
  // With one unknown file, the sum would look like the whole turn.
  const turnCounts = useMemo(
    () => fileCards.reduce<DiffCounts | null>((sum, { counts }) => sum && counts && {
      additions: sum.additions + counts.additions,
      deletions: sum.deletions + counts.deletions,
    }, NO_CHANGES),
    [fileCards],
  );
  const reviewable = useMemo(
    () => fileCards.some((card) => /^@@ /m.test(card.diff)),
    [fileCards],
  );
  const fileDiffs = useMemo(
    () => lineMode
      ? fileCards.map((card) => ({ ...card, ...parseUnifiedDiffWithLimit(card.diff) }))
      : null,
    [fileCards, lineMode],
  );
  const targets = useMemo(() => new Map((fileDiffs ?? []).flatMap((card) =>
    card.files.flatMap((file) => file.hunks.flatMap((hunk) => hunk.lines
      .filter((line) => line.kind !== "meta")
      .map((line) => [reviewCommentKey(scope, JSON.stringify([card.id, line.id])), { path: file.path, line }] as const))),
  )), [fileDiffs, scope]);
  const reviewRowsByCard = useMemo(() => new Map((fileDiffs ?? []).map((card) => [
    card.id,
    reviewRows(scope, card.id, card.files.flatMap((file) => file.hunks)),
  ] as const)), [fileDiffs, scope]);
  const pending = useMemo(() => pendingInTargetOrder(comments, targets), [comments, targets]);
  const toggleLine = useCallback(
    (key: string) => setSelectedLine((current) => current === key ? null : key),
    [],
  );

  useEffect(() => {
    if (hasDrafts) setReviewing(true);
  }, [hasDrafts]);

  // The store caches one snapshot per turn. Drop it when the turn or its
  // thread leaves the screen, so the cache does not grow for the session.
  useEffect(() => () => reviewCommentStore.releaseScope(scope), [scope]);

  useEffect(() => {
    if (disabled || !fileDiffs || fileDiffs.some((card) => card.truncated)) return;
    reviewCommentStore.prune((key) => key.startsWith(`${scope}\0`) && !targets.has(key));
  }, [disabled, fileDiffs, scope, targets]);

  async function sendReview() {
    if (sending || pending.length === 0) return;
    const feedback = pending.flatMap(([key, text]) => {
      const { path, line } = targets.get(key)!;
      return reviewFeedback(path, line, text);
    });
    setSending(true);
    setFailed(false);
    const receipt = holdForSend({
      discard() {
        reviewCommentStore.clearSent(Object.fromEntries(pending));
        setSelectedLine(null);
      },
    });
    try {
      const subject = t("turn {id}", { id: turnDiff.turnId });
      const sent = await onSend(conversationId, formatReviewMessage(subject, feedback, t));
      if (sent) {
        receipt.stored();
      } else {
        setFailed(true);
      }
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  }

  return (
    <details
      className="group/turn-diff overflow-hidden rounded-md border border-accent/25 bg-surface-panel/70 text-sm shadow-sm shadow-[rgb(var(--shadow-color)/0.08)]"
      data-turn-diff-id={turnDiff.turnId}
      onToggle={(event) => {
        // Closing a turn opened for comments with no drafts puts its files
        // back to plain text, so open line rows do not slow the composer.
        if (event.target !== event.currentTarget || event.currentTarget.open) return;
        if (!hasDrafts && !sending) {
          setReviewing(false);
          setSelectedLine(null);
        }
      }}
      open={turnDiff.hasOutsideWorkspaceWrites || turnDiff.revertible}
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-3 border-b border-surface-border/20 px-3 py-2 text-content-secondary transition-colors duration-150 hover:bg-surface-raised/45">
        <span className="font-medium text-content-primary">
          {t("Turn Diff")}
          <DiffCountsLabel counts={turnCounts} />
        </span>
        {turnDiff.hasOutsideWorkspaceWrites ? (
          <span className="min-w-0 max-w-2xl text-xs text-content-secondary">
            {t(
              "This turn changed files outside the project. Halv cannot undo these changes.",
            )}
          </span>
        ) : turnDiff.revertible ? (
          <button
            className="rounded-md border border-danger/35 bg-danger/10 px-2 py-1 text-xs font-medium text-danger transition-colors duration-150 hover:bg-danger/15 disabled:cursor-not-allowed disabled:opacity-45"
            disabled={disabled}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onRevert();
            }}
            type="button"
          >
            {t("Revert this turn")}
          </button>
        ) : (
          <span className="max-w-2xl truncate text-right font-mono text-meta leading-4 text-content-muted">
            {findNonRevertibleReason(turnDiff.diffs, t)}
          </span>
        )}
      </summary>
      <div className="space-y-2 p-2">
        {fileDiffs ? fileDiffs.map((fileDiff) => (
          <FileDiffDetails counts={fileDiff.counts} key={fileDiff.id} label={fileDiff.label}>
            {fileDiff.files.some((file) => file.hunks.length > 0) ? (
              <ReviewDiffLines
                comments={comments}
                footer={fileDiff.truncated ? (
                  <p className="p-2 text-content-secondary">{t("This diff is truncated.")}</p>
                ) : null}
                onComment={setReviewComment}
                onToggle={toggleLine}
                rows={reviewRowsByCard.get(fileDiff.id) ?? []}
                selectedLine={selectedLine}
              />
            ) : (
              <DiffRunsText runs={fileDiff.runs} />
            )}
          </FileDiffDetails>
        )) : fileCards.map((fileDiff) => (
          <FileDiffDetails counts={fileDiff.counts} key={fileDiff.id} label={fileDiff.label}>
            <DiffRunsText runs={fileDiff.runs} />
          </FileDiffDetails>
        ))}
        {lineMode && targets.size > 0 ? (
          <button
            className="diff-rail-button diff-rail-button-primary"
            disabled={sending || pending.length === 0}
            onClick={() => void sendReview()}
            type="button"
          >
            {sending ? t("Sending…") : t("Send review ({count})", { count: pending.length })}
          </button>
        ) : !lineMode && reviewable ? (
          <button
            className="diff-rail-button"
            onClick={() => setReviewing(true)}
            type="button"
          >
            {t("Comment on lines")}
          </button>
        ) : null}
        {failed ? <p className="text-danger" role="alert">{t("Could not send review feedback.")}</p> : null}
      </div>
    </details>
  );
}

const DiffRunsText = memo(function DiffRunsText({ runs }: { runs: readonly DiffRun[] }) {
  return (
    <pre className="diff-runs max-h-80 overflow-auto bg-code-bg py-3 font-mono text-xs leading-5 text-content-primary">
      <code>
        {runs.map((run, index) => (
          // A block with no text has no height, so an empty line gets a space.
          <span className={`diff-run-${run.kind}`} key={index}>
            {run.text.replace(/^$/gm, " ")}
          </span>
        ))}
      </code>
    </pre>
  );
});

function DiffCountsLabel({ counts }: { counts: DiffCounts | null }) {
  if (!counts || (counts.additions === 0 && counts.deletions === 0)) return null;
  return (
    <span className="ml-2 whitespace-nowrap font-mono text-meta font-normal" data-diff-counts="">
      <span className="diff-count-add">+{counts.additions}</span>{" "}
      <span className="diff-count-delete">−{counts.deletions}</span>
    </span>
  );
}

function FileDiffDetails({ children, counts, label }: {
  children: ReactNode;
  counts: DiffCounts | null;
  label: string;
}) {
  return (
    <details className="group/file-diff overflow-hidden rounded-md border border-surface-border/25 bg-surface-raised/45" open>
      <summary className="cursor-pointer list-none border-b border-surface-border/20 px-3 py-2 font-mono text-meta text-content-secondary transition-colors duration-150 hover:bg-surface-raised">
        {label}
        <DiffCountsLabel counts={counts} />
      </summary>
      {children}
    </details>
  );
}

function setReviewComment(key: string, text: string) {
  reviewCommentStore.set(key, text);
}

function splitDiffPayload(
  diff: string,
  payloadIndex: number,
  t: Translate,
): FileDiffCard[] {
  const gitMatches = [...diff.matchAll(/^diff --git .+$/gm)];
  if (gitMatches.length > 0) {
    return cardsFromDiffMarkers(
      diff,
      payloadIndex,
      gitMatches.map((match, index) => ({
        index: match.index ?? 0,
        label: diffCardLabel(match[0], index, t),
      })),
      t,
    );
  }

  const simpleMatches = [
    ...diff.matchAll(
      /^--- (a\/[^\r\n]+|\/dev\/null)\r?\n\+\+\+ (b\/[^\r\n]+|\/dev\/null)$/gm,
    ),
  ];
  if (simpleMatches.length > 0) {
    return cardsFromDiffMarkers(
      diff,
      payloadIndex,
      simpleMatches.map((match, index) => ({
        index: match.index ?? 0,
        label: simpleDiffCardLabel(match[1], match[2], index, t),
      })),
      t,
    );
  }

  return [
    {
      id: `${payloadIndex}-details`,
      label: t("Details"),
      diff,
    },
  ];
}

function cardsFromDiffMarkers(
  diff: string,
  payloadIndex: number,
  markers: Array<{ index: number; label: string }>,
  t: Translate,
) {
  if (markers.length === 0) {
    return [
      {
        id: `${payloadIndex}-details`,
        label: t("Details"),
        diff,
      },
    ];
  }

  const cards: FileDiffCard[] = [];
  const firstIndex = markers[0].index;
  const preface = diff.slice(0, firstIndex).trim();
  if (preface) {
    cards.push({
      id: `${payloadIndex}-details`,
      label: t("Details"),
      diff: preface,
    });
  }
  for (let index = 0; index < markers.length; index += 1) {
    const marker = markers[index];
    const start = marker.index;
    const end = markers[index + 1]?.index ?? diff.length;
    cards.push({
      id: `${payloadIndex}-${start}`,
      label: marker.label,
      diff: diff.slice(start, end).trimEnd(),
    });
  }
  return cards;
}

function diffCardLabel(header: string, index: number, t: Translate) {
  const match = header.match(
    /^diff --git (?:"?a\/)(.+?)"? (?:"?b\/)(.+?)"?$/,
  );
  return match?.[2] ?? t("File {number}", { number: index + 1 });
}

function simpleDiffCardLabel(
  before: string,
  after: string,
  index: number,
  t: Translate,
) {
  if (after.startsWith("b/")) {
    return after.slice(2);
  }
  if (before.startsWith("a/")) {
    return before.slice(2);
  }
  return t("File {number}", { number: index + 1 });
}

function findNonRevertibleReason(diffs: string[], t: Translate) {
  const lines = diffs.flatMap((diff) => diff.split(/\r?\n/));
  return (
    lines.find((line) =>
      /cannot be reverted|not revertible|could not safely capture|snapshot safety/i.test(
        line,
      ),
    )?.trim() ??
    t(
      "This turn is not revertible because Halv could not safely capture its preimage.",
    )
  );
}
