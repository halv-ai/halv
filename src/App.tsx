import { canReference, conversationContext, referencedText, textWithoutReferences } from "./conversationMentions";
import { DotPanel } from "./components/DotPanel";
import { acpComposerModes, afterAcpSave, chatBannerMessage, liveAcpSessions } from "./acpConversation";
import { stopTerminalSessionForTabClose } from "./terminalClose";
import { dismissSignInTerminal } from "./signInTerminal";
import {
  clearPreviousPanelLogins,
  isPanelLoginTerminal,
  resolvePanelLoginIds,
} from "./signInTerminalOwnership";
import { terminalDraftBridge, TerminalDraftError } from "./terminalDraft";
import {
  ConsentAskBanner,
  ConsentNoticeBanner,
  useAnonymousUsagePreference,
} from "./components/AnonymousUsagePreference";
import {
  ipc,
  setAgentLaunchGate,
  type ImportableSession,
  type ImportableSessionList,
  type PendingHandoff,
  type UnlistenFn,
} from "./ipc.ts";
import { briefSharingGate } from "./briefSharingGate.ts";
import { BRIEF_SHARING_NEEDED_EVENT } from "./briefSharing.ts";
import { openExternalLink } from "./externalLinks.ts";
import { dotShortcutVisible } from "./preferences.ts";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode, SetStateAction } from "react";
import { flushSync } from "react-dom";
import { getVersion } from "@tauri-apps/api/app";
import { open } from "@tauri-apps/plugin-dialog";
import { exit } from "@tauri-apps/plugin-process";
import { AccountGate } from "./components/AccountGate";
import { measuredTurnDollars } from "./messageSavings";
import "./components/chatConsole.css";
import { AgentSessionsPanel } from "./components/AgentSessionsPanel";
import { AgentSessionView } from "./components/AgentSessionView";
import {
  agentSessionAgentLabel,
  agentSessionModeDecision,
  agentSessionStore,
  agentSupportsInitialPrompt,
  currentTurnSavingsTokens,
  agentSessionConversationTag,
  agentSessionTitle,
  forgetAgentSession,
  probeForAgent,
  probeForGhostty,
  restartLaneForAgentSession,
  resolvedAgentSessionModelForConversation,
  type AgentKind,
  type AgentSessionCreateLane,
  type AgentSessionEventPayload,
  type AgentSessionLaneOptions,
  type AgentSessionProbe,
} from "./agentSessions";
import {
  agentPaneViewFor,
  terminalActivityStore,
} from "./terminalActivityStore";
import {
  agentPaneNotificationText,
  unreportedAgentPaneView,
  type AgentStatusEntry,
} from "./agentPaneStatus";
import { terminalLimitStore } from "./terminalLimitContinue";
import { createAgentStatusNotifier } from "./agentStatusNotifications";
import { terminalFocusBridge } from "./terminalFocusBridge";
import { sanitizeTerminalPaste } from "./terminalPaste";
import {
  resolveTerminalSplitAgentLane,
  terminalSplitAgentChoice,
} from "./terminalSplit";
import { requestTerminalShell } from "./terminalShellRequest";
import {
  effectiveTerminalStatus,
  guidedTerminalTurnCompleted,
  type TerminalActivityStatus,
} from "./terminalActivity";
import {
  withAcpChatModel,
  agentBackendForModel,
  composerModelsWithAgentSessions,
  firstRunComposerModel,
  isSessionBackend,
  requestModelForChatModel,
  visibleComposerModels,
} from "./claudeComposerModels";
import { agentTerminalAppStore, agentTerminalMode } from "./agentTerminalApp";
import { newConversationTools, settleNewConversationTools } from "./retiredProMode";
import {
  agentKindForBackend,
  agentSessionForConversationMode,
  conversationAgentKind,
  conversationDisplayTitle,
  conversationNamingTitle,
  conversationTerminalStatus,
  conversationUsesAgentSurface,
  modeForComposerDraft,
  modeForConversationSelection,
  terminalBackendForConversation,
  type ConversationMode,
} from "./conversationMode";
import { appUpdateStore } from "./appUpdateStore";
import {
  analyticsEventProps,
  analyticsEventsWithConsent,
  analyticsSignIns,
  analyticsSignInsKnown,
  flushAnalytics,
  recordAnalyticsEvent,
  recordTrialPrompted,
  setAnalyticsLocale,
  type AnalyticsState,
} from "./analytics";
import { AutomationsPanel } from "./components/AutomationsPanel";
import { BrowserPanel } from "./components/BrowserPanel";
import { ChatComposer } from "./components/ChatComposer";
import { CommandPaletteDialog } from "./components/CommandPaletteDialog";
import { AppDialogHost, useRestoreDialogFocus } from "./components/AppDialogHost";
import { BriefSharingPrompt } from "./components/BriefSharingPrompt";
import { ConnectGate } from "./components/ConnectGate";
import { copyText } from "./clipboard";
import { ExtensionsPanel } from "./components/ExtensionsPanel";
import { LocalEnvironmentsPanel } from "./components/LocalEnvironmentsPanel";
import { WorktreeScriptNotice } from "./components/WorktreeScriptNotice";
import { ImportSessionsDialog } from "./components/ImportSessionsDialog";
import {
  browserOfferedStorage,
  importSessionsWorthOffering,
  markProjectOffered,
  projectOffered,
  resumeAccountId,
} from "./sessionImport.ts";
import { KeyboardShortcutsPanel } from "./components/KeyboardShortcutsPanel";
import { MessageList } from "./components/MessageList";
import { composerPrimaryAction } from "./composerPresentation";
import {
  isConversationReviewComment, reviewCommentKey, reviewCommentStore, deliverTurnReview, turnReviewScope,
} from "./reviewComments";
import { ReasoningSummary } from "./components/ReasoningSummary";
import { SubagentOverviewStrip } from "./components/SubagentOverviewStrip";
import {
  FirstRunCard,
  GuidedTaskStatus,
  PreparedFirstTask,
} from "./components/FirstRunCard";
import { WelcomeScreen } from "./components/WelcomeScreen";
import { HalvCloudCard } from "./components/HalvCloudCard";
import { TrialGoalCard } from "./components/TrialGoalCard";
import { createNotificationThrottle } from "./chatNotificationThrottle";
import { matchesChatSubscriptionRoute, readChatRouteHold, writeChatRouteHold, type ChatSubscriptionRouteExpectation } from "./chatSubscriptionRoute";
import { notify, notifyTerminalPane } from "./notifications";
import { confirmDialog, promptDialog } from "./dialogs";
import { offerCruxIndexApproval } from "./cruxIndexApproval";
import { mergePersistedMessagesWithStream } from "./messageStream";
import { withoutToolCallsOfMessage } from "./turnToolCalls";
import { completedTurnCount } from "./compaction";
import { promptHistory } from "./promptHistory";
import {
  conversationHandoffNotice,
  conversationSendRoute,
} from "./conversationTurnRouting";
import { clearConversationUnviewed } from "./conversationUnviewed";
import {
  createConversationTurnStore,
  isTerminalDelta,
  type NewDraftSettings,
  type PendingNewTurn,
  type TurnState,
} from "./conversationTurnStore";
import { sortConversations } from "./conversationOrdering";
import { nextPinnedConversation } from "./pinnedConversations";
import {
  approvalPolicyForMode,
  chatModeFor,
  safeGuidedTourChatMode,
  effectivePolicy,
  type ChatMode,
} from "./modes";
import { Paywall } from "./components/Paywall";
import { SettingsPanel } from "./components/SettingsPanel";
import { MobileHeaderButton, MobileRemoteHost } from "./components/MobileConnect";
import { mobileConnectStore } from "./mobileConnect";
import { TerminalPanel } from "./components/TerminalPanel";
import { DiffRail } from "./components/DiffRail";
import { DiffRailErrorBoundary } from "./components/DiffRailErrorBoundary";
import { TaskBoard } from "./components/TaskBoard";
import {
  diffRailStore,
  type DiffRailPaneDescriptor,
} from "./diffRail";
import {
  ThreadSidebar,
  type SidebarTerminalSession,
  type ThreadSidebarProjectTree,
} from "./components/ThreadSidebar";
import { SavingsPanel } from "./components/SavingsPanel";
import { StatusBar } from "./components/StatusBar";
import {
  AttentionQueueChip,
  AttentionQueueDock,
} from "./components/AttentionQueue";
import { attentionFinished, nextQueueItem } from "./attentionQueue";
import {
  NEXT_IN_QUEUE_SHORTCUT,
  useAttentionQueue,
  useQueueNextShortcut,
  useWindowFocused,
  type AttentionQueueRow,
} from "./useAttentionQueue";
import type { SettingsConnectionsRequest } from "./components/SettingsConnections";
import {
  WALLET_PROVIDERS,
  walletAccountsKey,
  walletProviderName,
  type WalletAccount,
  type WalletProvider,
  walletStore,
} from "./accountWallet";
import {
  buildHandoffMessage,
  buildReturnMessage,
  conversationAccountOverride,
  handoffLaunch,
  handoffTargets,
  parseTurnStop,
  setConversationAccountOverride,
  stoppedAccountEmail,
  SYSTEM_ACCOUNT_ID,
  type ConversationAccountOverrides,
  type TurnStop,
} from "./agentHandoff";
import { createChatDispatch, recoverStoppedDraft } from "./chatDispatch";
import { createHandoffReleaseWatcher, createHandoffStop } from "./handoffRelease";
import { automaticTargets, autoContinueSetting, connectTerminalAutoContinue, mayOffer, mayReplay, nextAutomaticStop, parsePreSubmitRejection, routeKey, subscriptionStop, targetProvider, usageLimitMemory, type HandoffOutcome } from "./agentAutoContinue";
import { AgentStopCard, type AgentStopTarget } from "./components/AgentStopCard";
import { useWalletSnapshot } from "./components/AccountWallet";
import { WalletReconnectNotice } from "./components/WalletReconnectNotice";
import { reconnectTargetForAgent } from "./walletReconnect";
import { TaskFindBar } from "./components/TaskFindBar";
import { WorkspaceSwitcher } from "./components/WorkspaceSwitcher";
import {
  commandDescriptionLabel,
  commandErrorLabel,
  commandRegistryWithCustomPrompts,
  commandsForFlags,
  commandUnavailableReasonLabel,
  type CommandHandlerContext,
  type CommandRegistryEntry,
} from "./commands";
import type { CustomPrompt } from "./customPrompts";
import { hasProviderCredentials } from "./format";
import { engineReadyForSend } from "./engine";
import {
  CONNECT_GATE_DISMISSED_STORAGE_KEY,
  connectGateConnections,
  nextConnectGateState,
  type ConnectGateConnections,
  type ConnectGateState,
} from "./connectGate";
import { planProviderConnections } from "./providerPlanWindows";
import {
  appLooksFresh as resolveAppLooksFresh,
  firstRunVariant,
  shouldShowFirstRunCard,
} from "./firstRun";
import {
  latestUserForkSequence as resolveLatestUserForkSequence,
  userMessageForkSequence,
} from "./forkConversation";
import {
  activeRewind,
  canRewindMessage,
  endRewind,
  startRewind,
  type ConversationRewind,
  type ConversationRewinds,
} from "./conversationRewind";
import { accountStatusStore, gateDecision } from "./gate";
import { cloudAccess } from "./halvCloud.ts";
import {
  lastTurnSavingsPercent,
  readFirstResultSeen,
  trialGoalProgress,
  valueDelivered,
  writeFirstResultSeen,
} from "./activation";
import { mergeAllTimeSavings } from "./savingsTotals";
import {
  OPEN_SAVINGS_METHOD_EVENT,
  routingSavingsFromTotals,
} from "./savingsMethod";
import {
  firstTaskPrompt,
  firstTaskFollowUp,
  type FirstTaskGoal,
  conversationIdToRestore,
  onboardingReplayEnabled,
  onboardingPayoff,
  readWelcomeSeen,
  readCloudInfoSeen,
  readConsentBannerShown,
  readOnboardingPreference,
  shouldShowConsentBanner,
  shouldShowConsentNotice,
  shouldShowWelcomeScreen,
  writeCloudInfoSeen,
  writeConsentBannerShown,
  writeWelcomeSeen,
  writeOnboardingPreference,
  type OnboardingPreference,
} from "./onboarding";
import {
  cloudPitchVisible,
  readCloudPitchDismissed,
  readCloudPitchShown,
  writeCloudPitchDismissed,
  writeCloudPitchShown,
} from "./trialPrompt";
import {
  requestProjectIdForInput,
  resolveInputRoute,
} from "./shell";
import {
  formatShortcut,
  shortcutDefinitionsForFlags,
  shortcutForAction,
  shortcutIsAssigned,
  shortcutMatchesEvent,
  type KeyboardShortcutOverrides,
} from "./shortcuts";
import { usePaneKeyboardNav } from "./usePaneKeyboardNav";
import {
  IDLE_TERMINAL_OPENING,
  moveTerminalOpeningState,
  readReturnedMessage,
  reduceTerminalOpening,
  settleTerminalOpening,
  terminalAnswered,
  terminalLeftMessage,
  terminalOpeningNotice,
  terminalOpeningSessionIsCurrent,
  terminalTookMessage,
  TerminalAttachTimeout,
  TERMINAL_OPENING_DEADLINE_MS,
  writeReturnedMessage,
  type TerminalOpeningEvent,
  type TerminalOpeningState,
} from "./terminalOpening";
import { readThemes, writeThemes, type ThemeLibrary } from "./customThemes";
import {
  APP_THEME,
  isUsableProjectPalette,
  projectThemeChoice,
  readProjectThemes,
  resolveProjectTheme,
  visibleProjectThemeChoice,
  withProjectTheme,
  writeProjectThemes,
  type ProjectThemes,
} from "./projectThemes";
import type { CustomTheme } from "./customThemes";
import type { ProjectTreeSettings } from "./components/ProjectTree";
import { featureFlagStore } from "./featureFlags";
import {
  REMOTE_FLAGS_MANIFEST_EVENT,
  startRemoteFlagChecks,
  type RemoteManifestFetch,
} from "./remoteFeatureFlags";
import {
  agentLaunchCwd,
  effectiveWorkspaceId,
  primaryWorkspaceId,
  readLastActiveConversationId,
  resolveLastActiveConversationId,
  terminalPanelStorageKey,
  writeLastActiveConversationId,
} from "./conversationWorkspace";
import {
  INITIAL_NAVIGATION,
  legacyNavigation,
  looseNavigation,
  navigationConversationId,
  navigationTabKey,
  readStoredNavigation,
  sameNavigation,
  workspaceNavigation,
  writeStoredNavigation,
  type Navigation,
  type OpenConversationOptions,
} from "./appNavigation";
import { workspaceTabsStore } from "./workspaceTabsStore";
import {
  bulkCloseConfirm,
  closeSuccessor,
  conversationHome,
  conversationTabKey,
  homeWorkspaceId,
  parseTabKey,
  plusMenuItems,
  shellTabKey,
  shellTabTitle,
  stripView,
  tabCloseNeedsConfirm,
  tabCloseReasons,
  tabFacts,
  tabState,
  type ClosePaneFact,
  type TabKey,
  type TabRow,
} from "./workspaceTabs";
import {
  conversationBodyKind,
  liveConversationIds as liveConversationIdsOf,
  liveShellTabIds as liveShellTabIdsOf,
  mountedTabKeys,
} from "./workspaceTabBodies";
import { terminalPanelRegistry, type TerminalPanelPaneFact } from "./terminalPanelRegistry";
import {
  closeChainStep,
  useWorkspaceTabKeys,
  type CloseChainFocus,
} from "./useWorkspaceTabKeys";
import { WorkspaceTabStrip, type WorkspaceStripTab } from "./components/WorkspaceTabStrip";
import { moveIndexBefore } from "./workspaceTabStrip";
import {
  cycledWorkspaceId,
  hasClosedTab,
  pushClosedTab,
  recentTabOrder,
  takeClosedTab,
  type ClosedTabEntry,
} from "./workspaceTabHistory";
import { RecentTabSwitcher, type RecentTabItem } from "./components/RecentTabSwitcher";
import type { WorkspaceTabMenuAction } from "./components/WorkspaceTabContextMenu";
import { WorkspaceRunButton } from "./components/WorkspaceRunButton";
import { WorkspaceLauncher } from "./components/WorkspaceLauncher";
import { ProjectLauncher } from "./components/ProjectLauncher";
import {
  launcherItems,
  newTaskChoosesProject,
  projectChoiceOrder,
  workspaceLauncherShown,
} from "./workspaceLauncher";
import {
  adoptionPlan,
  adoptionWorkspace,
  readAdoptionMemory,
  withAdopted,
  workspaceForAdoptionRoot,
  writeAdoptionMemory,
  type AdoptionMemory,
  type AdoptionStep,
} from "./terminalAdoption";
import { tabbedShellSessionIds } from "./sidebarTerminals";
import { pathIsInside, projectAvatar } from "./projectTree";
import { treeOperationsStore } from "./projectTreeOperations";
import {
  importNestedRepos,
  scanFolderProjectsOnce,
  type FolderScanDeps,
} from "./folderProjects";
import { projectTreeStateStore, withProjectInGroup } from "./projectTreeState";
import {
  readLocalEnvironmentSelection,
  resolveLocalEnvironmentSelection,
  resolveWorktreeEnvironment,
  runWithLocalEnvironmentApproval,
  withWorktreeScriptNotice,
  cleanupFailedDialog,
  withoutRemovedWorktree,
  withoutUnusableFile,
  worktreeSetupNotice,
  type WorktreeScriptNotice as WorktreeScriptNoticeState,
  writeLocalEnvironmentSelection,
} from "./localEnvironments";
import {
  applyDocumentTheme,
  readThemePreference,
  resolveThemePreference,
  THEME_STORAGE_KEY,
  type ResolvedTheme,
  type ThemePreference,
} from "./theme";
import { getLocaleDefinition } from "./i18n/config";
import {
  readLanguagePreference,
  readSystemLanguageTags,
  resolveLanguagePreference,
  writeLanguagePreference,
  type LanguagePreference,
} from "./i18n/language";
import {
  formatMoney,
  formatTokens,
  getActiveLocale,
  setActiveLocale,
  subscribeActiveLocale,
  useT,
  type Translate,
} from "./i18n/runtime";
import { mergeStatus } from "./statusState";
import { applyUiFontSize, readUiFontSize } from "./uiFontSize";
import {
  createHeldQueueWriter,
  queuedAdmission as createQueuedAdmission,
  queuedMessageIsSaved,
  markFailedHead,
  parseHeldQueue,
  emptyHeldQueueState,
  restoredQueueAppends,
  restoreHeldQueues as restoreHeldQueuesFromStorage,
  queueWaitReason,
  setConversationHeld,
  syncHeldQueues,
  type HeldQueueState,
  type HeldQueueStep,
  withFailedFirst,
  withMessageAfterFailedFirst,
} from "./heldQueue";
import { holdForSend, takeBackFailure } from "./sendReceipt";
import {
  browserDraftStashStorage, draftStashScope, mentionPathsInText, movedReferences, readDraftStash, recoverWaitingDrafts,
  referenceScope, waitingDraftScope, writeDraftStash,
} from "./draftStash";
import {
  addNoticeSession,
  AGENT_RESUME_ID_IGNORED_EVENT,
  AGENT_RESUME_UNCAPTURED_EVENT,
  type NoticeSession,
  noticeSessionsInView,
  subscribeSessionNotice,
  syncNoticeSessions,
} from "./agentResumeNotices";
import {
  readAgentAccounts,
  readFocusRefresh,
  readModelInputs,
  readStatusState,
  type AgentAccountsRead,
  type ModelInputsRead,
} from "./focusRefresh";
import {
  NEW_THREAD,
  type AgentBackend,
  type Automation,
  type AgentCapabilities,
  type AccountAuthStatus,
  type ApprovalPolicy,
  type AppPreferences,
  type AnthropicCredentialStatus,
  type AuthStatus,
  type BranchStatus,
  type ChatDeltaPayload,
  type ChatModel,
  type ChatSendResponse,
  type ConversationExportFormat,
  type ConversationSummary,
  type CredentialProfile,
  type DailyTokenActivity,
  type ExtensionsSnapshot,
  type ImageAttachment,
  type LocalEnvironmentAction,
  type LocalEnvironmentDescriptor,
  type McpElicitationValue,
  type McpConnectionResult,
  type PersonalityPreference,
  type PonytailMode,
  type Project,
  type QueuedMessage,
  type SavingsToday,
  type SavingsTotals,
  type SavingsTotalsPayload,
  type SidecarStats,
  type SidecarStatus,
  type StatusState,
  type StoredMessage,
  type SubagentThread,
  type TerminalAttach,
  type TerminalEvent,
  type TerminalSession,
  type ThreadNotice,
  type ToolCallUi,
  type UiMessage,
  type WorkflowMode,
  type WorkspaceHandoffResult,
  type WorkspaceOverview,
  type WorkspaceStatus,
  type TurnToolCall,
} from "./types";

const ONBOARDING_REPLAY_ENABLED = onboardingReplayEnabled();

type GuidedTaskPhase = "idle" | "prepared" | "waiting" | "success";

const defaultModels: ChatModel[] = [
  {
    id: "gpt-5.5",
    label: "gpt-5.5",
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "medium",
    provider: "openai",
    supportsFastMode: false,
  },
];

const GOAL_KICKOFF_TEXT = "Start working toward the goal.";
const APPROVED_RETRY_TEXT =
  "The previously denied action is now approved — retry it.";
const APP_MENU_CHECK_FOR_UPDATES_EVENT = "halv://menu/check-for-updates";
const APP_MENU_SETTINGS_EVENT = "halv://menu/settings";
const TRAY_NEW_CHAT_EVENT = "halv://tray/new-chat";
const GOAL_CONTINUE_TEXT =
  "Continue working toward the standing goal. Do not stop until it is fully accomplished.";
const WORKSPACE_BUSY_ERROR_TEXT =
  "workspace is busy in another conversation";
const EMPTY_NOTICES: ThreadNotice[] = [];
const PROJECT_SELECTION_STORAGE_KEY = "halv.selectedProject";

type ReattachedHandoff = {
  pending: PendingHandoff | null;
  stopRequested: "pending" | "sent" | null;
  refreshing: boolean;
};

// The manual continue of a stopped agent turn (#126). It replaces the
// model and the backend of one send, and it always starts a new native
// session in the GUI, never in a terminal.
type HandoffSend = {
  agentBackend: AgentBackend;
  // The model id of the agent session.
  model: string;
  // The id of the composer model.
  modelId: string;
  effort: string;
  // A wallet account for this conversation only.
  accountId?: string;
  // Filled by sendMessage: `sent` when the request went to Rust, `failed`
  // when it ended with an error.
  outcome: HandoffOutcome;
  automatic?: boolean;
  returning?: boolean;
};

type QueuedAdmission = ReturnType<typeof createQueuedAdmission>;

type SendMessageOptions = {
  handoff?: HandoffSend;
  guidedTask?: boolean;
  origin?: "user" | "goal";
  queueIfPending?: boolean;
  clearComposerDraft?: boolean;
  waitForDelivery?: boolean;
  mentions?: string[];
  referenceIds?: string[];
  attachments?: ImageAttachment[];
  pinnedProjectId?: number | null;
  pinnedWorkspaceId?: string | null;
  /** The new-conversation modes saved with a queued message. */
  pinnedApprovalPolicy?: ApprovalPolicy | null;
  pinnedWorkflowMode?: WorkflowMode;
  /** The composer text of a queued message, for a failed first send to keep. */
  editableText?: string;
  /** The user left the view of this new conversation. The send does not touch the screen. */
  background?: boolean;
  /** Filled by sendMessage, because a background send does not show its error. */
  outcome?: BackgroundSendOutcome;
};

type BackgroundSendOutcome = { accepted: boolean; error: string | null };

type WorkspaceBusyRetryRequest = {
  conversationId: string;
  projectId: number;
  text: string;
  options: SendMessageOptions;
  /** The queued message that this request sends. Its queue keeps it until storage accepts it. */
  queuedMessageId?: string;
  /** The draft that the failed send put back in the composer. */
  restoredDraft?: string;
};

type ProjectSelectionPreference = number | null | undefined;

const NO_CUSTOM_PALETTES: readonly CustomTheme[] = [];

function currentActionPlatform(): LocalEnvironmentAction["platform"] {
  const platform = navigator.platform.toLowerCase();
  if (platform.includes("mac")) return "darwin";
  if (platform.includes("win")) return "win32";
  return "linux";
}

function readProjectSelectionPreference(): ProjectSelectionPreference {
  try {
    const stored = window.localStorage.getItem(PROJECT_SELECTION_STORAGE_KEY);
    if (stored === null) {
      return undefined;
    }
    if (stored === "none") {
      return null;
    }
    const projectId = Number(stored);
    return Number.isInteger(projectId) && projectId > 0 ? projectId : undefined;
  } catch {
    return undefined;
  }
}

function writeProjectSelectionPreference(projectId: number | null) {
  try {
    window.localStorage.setItem(
      PROJECT_SELECTION_STORAGE_KEY,
      projectId === null ? "none" : String(projectId),
    );
  } catch {
    // Project selection persistence is optional.
  }
}

type ConversationRequestSettings = {
  model: string;
  effort: string;
  agentBackend?: import("./types").AgentBackend | null;
  agentSessionModel?: string | null;
};

type PendingConversationNavigation = {
  conversationId: string;
  generation: number;
};

type TurnRevertResult = {
  revertedFiles: number;
};

type StorageTruncateError = {
  code: "messageNotFound" | "storage";
  message: string;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function closeParentDetails(element: HTMLElement) {
  element.closest("details")?.removeAttribute("open");
}

function closeMenuForPanel(element: HTMLElement) {
  element.closest("details")?.querySelector("summary")?.focus();
  closeParentDetails(element);
}

function storageTruncateErrorMessage(error: unknown) {
  return isStorageTruncateError(error) ? error.message : errorMessage(error);
}

function isStorageTruncateError(error: unknown): error is StorageTruncateError {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    "message" in error &&
    typeof (error as StorageTruncateError).message === "string"
  );
}

function isMissingEditMessageError(error: unknown) {
  if (isStorageTruncateError(error)) {
    return error.code === "messageNotFound";
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return (
    message.includes("Query returned no rows") ||
    message.includes("was not found in conversation")
  );
}

function findEditRetryMessage(message: UiMessage, rows: StoredMessage[]) {
  const exact = rows.find(
    (row) => row.conversationId === message.conversationId && row.id === message.id,
  );
  if (exact) {
    return exact;
  }

  const messageCreatedAt = Date.parse(message.createdAt);
  if (!Number.isFinite(messageCreatedAt)) {
    return null;
  }
  const candidates = rows.filter(
    (row) =>
      row.conversationId === message.conversationId &&
      row.role === "user" &&
      row.content === message.content &&
      (row.model ?? null) === (message.model ?? null) &&
      Math.abs(Date.parse(row.createdAt) - messageCreatedAt) <= 60_000,
  );
  return candidates.length === 1 ? candidates[0] : null;
}

function mergeStatusState(current: StatusState, next: StatusState): StatusState {
  return mergeStatus(current, next);
}

async function readSavingsTotals(): Promise<SavingsTotals> {
  const [local, account] = await Promise.all([
    ipc.storage.totalSavings(),
    ipc.auth.status().catch(() => null),
  ]);
  return mergeAllTimeSavings(local, account);
}

async function readSavingsToday(): Promise<SavingsToday> {
  return ipc.storage.savingsToday();
}

async function readSavingsWeek(): Promise<SavingsToday> {
  return ipc.storage.savingsWeek();
}

async function readDailyTokenActivity(
  sinceIso: string,
): Promise<DailyTokenActivity[]> {
  return ipc.storage.dailyTokenActivity({
    sinceIso,
  });
}

// A brand-new agent conversation has no live session and no saved terminals, so
// it must show the task composer instead of an empty terminal surface. Saved
// terminals live in localStorage keyed by conversation id.
function conversationHasSavedTerminals(
  conversationId: string | null,
): boolean {
  if (!conversationId || typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem(
      terminalPanelStorageKey({
        conversationId,
        workspaceId: null,
        projectId: null,
      }),
    );
    if (!raw) return false;
    // The stored blob is a layout snapshot; its tabs list one entry per saved
    // terminal.
    const parsed = JSON.parse(raw) as { tabs?: unknown } | null;
    return Boolean(
      parsed &&
        Array.isArray(parsed.tabs) &&
        parsed.tabs.length > 0,
    );
  } catch {
    return false;
  }
}

// The seed of the workspace tabs reads the saved conversation panels. A
// layout in localStorage names its conversation. The conversation update
// time stands for the save time.
function savedConversationPanelScopes(conversations: ConversationSummary[]) {
  return conversations.flatMap((conversation) =>
    conversationHasSavedTerminals(conversation.id)
      ? [{ conversationId: conversation.id, updatedAt: Date.parse(conversation.updatedAt) || 0 }]
      : [],
  );
}

function localDateKey() {
  const date = new Date();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function tokenActivitySinceIso() {
  const date = new Date();
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() - date.getDay() - 53 * 7);
  date.setHours(0, 0, 0, 0);
  return date.toISOString();
}

function isInteractiveElementFocused() {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement)) {
    return false;
  }
  if (active.isContentEditable) {
    return true;
  }

  return [
    "a",
    "button",
    "input",
    "option",
    "select",
    "summary",
    "textarea",
  ].includes(active.tagName.toLowerCase());
}

// A click in a dialog can move the focus to the body. The app behind the
// dialog must not approve, deny or stop anything with the next key.
function isModalDialogOpen() {
  return document.querySelector('[aria-modal="true"]') !== null;
}

function elementIntersectsViewport(element: Element) {
  const rect = element.getBoundingClientRect();
  return (
    rect.bottom > 0 &&
    rect.right > 0 &&
    rect.top < window.innerHeight &&
    rect.left < window.innerWidth
  );
}

const EMPTY_SAVED_TOOL_CALLS: TurnToolCall[] = [];

function removeTrailingAssistantMessages(messages: UiMessage[]) {
  const next = [...messages];
  while (next.length > 0 && next[next.length - 1]?.role === "assistant") {
    next.pop();
  }
  return next;
}

function removePendingApprovalByCallId(
  approvals: Record<string, ToolCallUi>,
  callId: string,
) {
  let changed = false;
  const next: Record<string, ToolCallUi> = {};
  for (const [conversationId, approval] of Object.entries(approvals)) {
    if (approval.callId === callId) {
      changed = true;
    } else {
      next[conversationId] = approval;
    }
  }
  return changed ? next : approvals;
}

function truncateNotificationText(text: string, maxLength = 80) {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxLength - 3)}...`;
}

function upsertConversation(
  conversations: ConversationSummary[],
  conversation: ConversationSummary,
) {
  const withoutCurrent = conversations.filter((item) => item.id !== conversation.id);
  return sortConversations([conversation, ...withoutCurrent]);
}

type ConversationDefaults = {
  model: string;
  effort: string;
  agentMode: boolean;
  approvalPolicy: ApprovalPolicy | null;
  fastMode: boolean;
};

function resolveConversationDefaults(
  preferences: Partial<AppPreferences> | null,
  models: ChatModel[],
  firstRunConnections: ConnectGateConnections,
  firstRunAuth: AuthStatus | null = null,
): ConversationDefaults | null {
  const model = firstRunComposerModel(
    models,
    preferences?.defaultModel,
    firstRunConnections,
    firstRunAuth,
  );
  if (!model) return null;
  const effort = model.reasoningEfforts.includes(preferences?.defaultEffort ?? "")
    ? preferences!.defaultEffort!
    : model.defaultEffort;
  return {
    model: model.id,
    effort,
    agentMode: preferences?.defaultAgentMode ?? true,
    approvalPolicy: preferences?.defaultApprovalPolicy ?? null,
    fastMode: preferences?.defaultFastMode ?? false,
  };
}

function browserStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// With workspace tabs, the app starts on the workspace of the last session.
// Its strip shows the right tab as soon as the tab facts load.
function initialNavigation(): Navigation {
  if (!featureFlagStore.getSnapshot().workspaceTabs) return INITIAL_NAVIGATION;
  return readStoredNavigation(browserStorage()) ?? INITIAL_NAVIGATION;
}

function emptyStateForStatus(
  status: StatusState,
  provider: "openai" | "anthropic" | "session",
  t: Translate,
) {
  if (provider === "anthropic" && !status.anthropic?.configured) {
    return {
      title: t("Claude is not connected"),
      description: t("Set an Anthropic API key in Settings to use this Claude model."),
      showSuggestions: false,
      showRestart: false,
    };
  }
  if (
    provider === "openai" &&
    status.auth &&
    ("signedOut" in status.auth || "anthropicApiKey" in status.auth)
  ) {
    return {
      title: t("Not connected"),
      description: t("Connect ChatGPT or set an API key to start chatting."),
      showConnectChatGpt: true,
      showSuggestions: false,
      showRestart: false,
    };
  }

  if (status.sidecar?.state === "notInstalled") {
    return {
      title: t("Proxy is not installed"),
      description: t("Open Settings for the install command, then restart the proxy."),
      showSuggestions: false,
      showRestart: false,
    };
  }

  if (status.sidecar?.state === "error") {
    return {
      title: t("Proxy not running"),
      description: t("Halv couldn't start its local proxy. Restart it to try again."),
      showSuggestions: false,
      showRestart: true,
    };
  }

  if (status.sidecar?.state === "installing") {
    return {
      title: t("Proxy is installing"),
      description:
        t("Halv is setting up its proxy. This happens automatically on first launch."),
      showSuggestions: false,
      showRestart: false,
    };
  }

  if (status.sidecar?.state === "starting") {
    return {
      title: t("Proxy is starting"),
      description:
        t("The proxy is warming up. You can queue a message once it is ready."),
      showSuggestions: false,
      showRestart: false,
    };
  }

  return {
    title: t("Start a conversation"),
    description: t("Ask anything, or pin a standing goal with /goal"),
    showSuggestions: true,
    showRestart: false,
  };
}

function publishDiffRailPanes(panes: DiffRailPaneDescriptor[]) {
  diffRailStore.publishPanes(panes);
}

// The active pane of the visible terminal panel drives the diff rail and
// tells the agent status which pane the user looks at.
function reportActiveTerminalPane(sessionId: string | null) {
  diffRailStore.setActivePane(sessionId);
  terminalActivityStore.setVisiblePane(sessionId);
}

// The IPC calls of the folder scan (ADR 0019).
function folderScanDeps(): FolderScanDeps {
  return {
    scan: (path) => ipc.project.scanNestedRepos({ path }),
    addLocal: (path) => ipc.project.addLocal({ path }),
    updateState: projectTreeStateStore.update,
    newGroupId: () => window.crypto.randomUUID(),
  };
}

function App() {
  const t = useT();
  // One-shot listener effects read the live translate function here.
  const tRef = useRef(t);
  tRef.current = t;
  const [status, setStatus] = useState<StatusState>({
    account: null,
    auth: null,
    anthropic: null,
    sidecar: null,
    sidecarStats: null,
    error: null,
  });
  const [sidecarRestartPending, setSidecarRestartPending] = useState(false);
  const [loginPending, setLoginPending] = useState(false);
  const [accountFlowOpen, setAccountFlowOpen] = useState<
    "account" | "paywall" | null
  >(null);
  const analyticsPreviousStateRef = useRef<AnalyticsState | null>(null);
  // Latches when the agent lanes and the credential status have both answered.
  const analyticsSignInsKnownRef = useRef(false);
  const [gateNowMs, setGateNowMs] = useState(() => Date.now());
  const [connectGateState, setConnectGateState] =
    useState<ConnectGateState>("resolving");
  const [connectGateDismissed, setConnectGateDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(CONNECT_GATE_DISMISSED_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [connectGateLaneOptions, setConnectGateLaneOptions] =
    useState<AgentSessionLaneOptions>([]);
  const [connectGateProbe, setConnectGateProbe] =
    useState<AgentSessionProbe | null>(null);
  const [connectGateAccountsResolved, setConnectGateAccountsResolved] =
    useState(false);
  const connectionReads = agentSessionStore.connectionReads;
  const pendingModelReadRef = useRef<number | null>(null);
  const pendingModelHydrationRef = useRef(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsMemoriesFocusSignal, setSettingsMemoriesFocusSignal] =
    useState(0);
  const [settingsSavingsMethodFocusSignal, setSettingsSavingsMethodFocusSignal] =
    useState(0);
  const [settingsPrivacyFocusSignal, setSettingsPrivacyFocusSignal] =
    useState(0);
  const [
    settingsCredentialProfilesFocusSignal,
    setSettingsCredentialProfilesFocusSignal,
  ] = useState(0);
  const [settingsConnectionsRequest, setSettingsConnectionsRequest] =
    useState<SettingsConnectionsRequest | null>(null);
  const [keyboardShortcutsOpen, setKeyboardShortcutsOpen] = useState(false);
  const [shortcutOverrides, setShortcutOverrides] =
    useState<KeyboardShortcutOverrides>({});
  const [browserSettingsRequested, setBrowserSettingsRequested] =
    useState(false);
  const [extensionsOpen, setExtensionsOpen] = useState(false);
  const [localEnvironmentsOpen, setLocalEnvironmentsOpen] = useState(false);
  // Import sessions (#834): the workspace whose CLI sessions the dialog lists.
  const [importSessions, setImportSessions] = useState<{
    workspaceId: string;
    cwd: string;
    projectName: string;
    firstUse: boolean;
    list: ImportableSessionList | null;
  } | null>(null);
  const [automationsOpen, setAutomationsOpen] = useState(false);
  const [agentSessionsOpen, setAgentSessionsOpen] = useState(false);
  const [automationUnreadCount, setAutomationUnreadCount] = useState(0);
  const [legacyTerminalOpen, setLegacyTerminalOpen] = useState(false);
  // With workspace tabs, each conversation (and each new-task composer)
  // keeps its own bottom panel state. A panel opened for one conversation
  // never stays half open over the next one.
  const [openBottomPanels, setOpenBottomPanels] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const bottomPanelKeyRef = useRef("composer");
  const setTerminalOpen = useCallback((next: SetStateAction<boolean>) => {
    if (!featureFlagStore.getSnapshot().workspaceTabs) {
      setLegacyTerminalOpen(next);
      return;
    }
    const key = bottomPanelKeyRef.current;
    setOpenBottomPanels((current) => {
      const open = typeof next === "function" ? next(current.has(key)) : next;
      if (open === current.has(key)) return current;
      const updated = new Set(current);
      if (open) updated.add(key);
      else updated.delete(key);
      return updated;
    });
  }, []);
  const [terminalFocusSessionId, setTerminalFocusSessionId] = useState<
    string | null
  >(null);
  const [terminalSessions, setTerminalSessions] = useState<TerminalSession[]>([]);
  const terminalSessionsRef = useRef(terminalSessions);
  terminalSessionsRef.current = terminalSessions;
  const terminalActivitySnapshot = useSyncExternalStore(
    terminalActivityStore.subscribe,
    terminalActivityStore.getSnapshot,
  );
  const terminalActivityBySession = terminalActivitySnapshot.statuses;
  const [terminalPromptSubmitSignals, setTerminalPromptSubmitSignals] =
    useState<Record<string, number>>({});
  const signalTerminalPromptSubmitted = useCallback((sessionId: string) => {
    terminalActivityStore.trackerForSession(sessionId).notePromptSubmitted();
    setTerminalPromptSubmitSignals((current) => ({
      ...current,
      [sessionId]: (current[sessionId] ?? 0) + 1,
    }));
  }, []);
  const acknowledgeTerminalPromptSubmitSignal = useCallback(
    (sessionId: string, signal: number) => {
      setTerminalPromptSubmitSignals((current) => {
        if (current[sessionId] !== signal) return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
    },
    [],
  );
  const handleTerminalActivityChange = useCallback(
    (sessionId: string, status: TerminalActivityStatus | null) => {
      if (
        status === "responding" &&
        guidedTerminalTrackingArmedRef.current &&
        guidedTerminalSessionIdRef.current === sessionId
      ) {
        guidedTerminalSawSustainedOutputRef.current = true;
      }
    },
    [],
  );
  useEffect(
    () => terminalActivityStore.subscribeStatus(handleTerminalActivityChange),
    [handleTerminalActivityChange],
  );
  useEffect(
    () =>
      terminalActivityStore.subscribePanes((sessionId, view, previous) => {
        // A turn that rests or waits can have changed files.
        if (previous?.status === "working" && view?.status !== "working") {
          diffRailStore.markStaleBySession(sessionId);
        }
      }),
    [],
  );
  useEffect(() => {
    // Rust reads the agent signals. Listen before the snapshot read, so no
    // change can fall between the two.
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    const received = new Set<string>();
    terminalActivityStore.setAgentStatusBridge({
      markViewed: (sessionId) => {
        void ipc.agent.statusMarkViewed({ sessionId }).catch(() => undefined);
      },
      setFocus: (sessionId) => {
        void ipc.agent.statusSetFocus({ sessionId }).catch(() => undefined);
      },
    });
    void ipc.events
      .listen<AgentStatusEntry>("agent-status", (entry) => {
        if (disposed) return;
        received.add(entry.sessionId);
        terminalActivityStore.noteAgentStatus(entry);
        terminalLimitStore.noteAgentStatus(entry);
      })
      .then(async (cleanup) => {
        if (disposed) {
          cleanup();
          return;
        }
        unlisten = cleanup;
        const entries = await ipc.agent.statusSnapshot();
        if (!disposed) {
          terminalActivityStore.hydrateAgentStatuses(entries, received);
          for (const entry of entries) {
            if (!received.has(entry.sessionId)) terminalLimitStore.noteAgentStatus(entry);
          }
        }
      })
      .catch((error) => console.error("Agent status subscription failed", error));
    const updateWindowFocus = () =>
      terminalActivityStore.setWindowFocused(
        document.hasFocus() && document.visibilityState === "visible",
      );
    updateWindowFocus();
    window.addEventListener("focus", updateWindowFocus);
    window.addEventListener("blur", updateWindowFocus);
    document.addEventListener("visibilitychange", updateWindowFocus);
    return () => {
      disposed = true;
      unlisten?.();
      terminalActivityStore.setAgentStatusBridge(null);
      terminalActivityStore.invalidateAgentStatusSnapshot();
      window.removeEventListener("focus", updateWindowFocus);
      window.removeEventListener("blur", updateWindowFocus);
      document.removeEventListener("visibilitychange", updateWindowFocus);
    };
  }, []);
  const trackedTerminalSessionIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const sessionIds = new Set(terminalSessions.map((session) => session.id));
    for (const id of trackedTerminalSessionIdsRef.current) {
      if (!sessionIds.has(id)) terminalActivityStore.forget(id);
    }
    for (const session of terminalSessions) {
      if (session.agentKind && session.status === "running") {
        terminalActivityStore.trackerForSession(session.id);
      } else if (session.status !== "running") {
        terminalActivityStore.forget(session.id);
      }
    }
    trackedTerminalSessionIdsRef.current = sessionIds;
  }, [terminalSessions]);
  const [workspaceView, setWorkspaceView] = useState<"chat" | "browser">(
    "chat",
  );
  const [dotOpen, setDotOpen] = useState(false);
  // The Dot pin is off until the user turns it on in Settings.
  const [showDotShortcut, setShowDotShortcut] = useState(false);
  // The Halv Engine switch. Off by default since 1.0.1.
  const [headroomEnabled, setHeadroomEnabled] = useState(false);
  const [diffRailFocusSignal, setDiffRailFocusSignal] = useState(0);
  const [themePreference, setThemePreferenceState] =
    useState<ThemePreference>(readThemePreference);
  const [languagePreference, setLanguagePreferenceState] =
    useState<LanguagePreference>(readLanguagePreference);
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>(() =>
    resolveThemePreference(
      readThemePreference(),
      window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ?? true,
    ),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() =>
    window.matchMedia("(max-width: 767px)").matches,
  );
  const [savingsDrawerOpen, setSavingsDrawerOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  // A panel launched from the palette inherits its trigger when the search box disappears.
  useRestoreDialogFocus(commandPaletteOpen || keyboardShortcutsOpen || importSessions !== null);
  useRestoreDialogFocus(agentSessionsOpen);
  const headerMenuRef = useRef<HTMLDetailsElement>(null);
  const localEnvironmentsOpenerRef = useRef<HTMLElement | null>(null);
  // The read behind Run › More can remove the last action, and Run with it.
  const focusWorkspaceMenu = useCallback(
    () => headerMenuRef.current?.querySelector("summary") ?? null,
    [],
  );
  useRestoreDialogFocus(localEnvironmentsOpen, localEnvironmentsOpenerRef, focusWorkspaceMenu);
  const [onboardingPreference, setOnboardingPreference] =
    useState<OnboardingPreference>(readOnboardingPreference);
  const [welcomeSeen, setWelcomeSeen] = useState(readWelcomeSeen);
  // The Halv Cloud pitch after the first result (ADR 0021). Its dismissal
  // is permanent.
  const [cloudPitchDismissed, setCloudPitchDismissed] = useState(() =>
    ONBOARDING_REPLAY_ENABLED ? false : readCloudPitchDismissed(),
  );
  // The pitch card and the consent banner each show on one launch only.
  // App reads the flags once at launch, so a card that shows in this
  // launch stays until the user answers or the launch ends.
  const [cloudPitchShownOnEarlierLaunch] = useState(() =>
    ONBOARDING_REPLAY_ENABLED ? false : readCloudPitchShown(),
  );
  const [consentBannerShownOnEarlierLaunch] = useState(() =>
    ONBOARDING_REPLAY_ENABLED ? false : readConsentBannerShown(),
  );
  // The Halv Cloud information block shows once: on the welcome screen, or
  // in the first-run card when the welcome screen did not show.
  const [cloudInfoSeenOnEarlierLaunch] = useState(() =>
    ONBOARDING_REPLAY_ENABLED ? false : readCloudInfoSeen(),
  );
  const [welcomeShownThisLaunch, setWelcomeShownThisLaunch] = useState(false);
  const [guidedTaskPhase, setGuidedTaskPhase] =
    useState<GuidedTaskPhase>("idle");
  const [guidedTaskCancelled, setGuidedTaskCancelled] = useState(false);
  const [guidedTaskRunMode, setGuidedTaskRunMode] = useState<
    "chat" | "terminal" | null
  >(null);
  const guidedTerminalConversationIdRef = useRef<string | null>(null);
  const guidedTerminalSessionIdRef = useRef<string | null>(null);
  const guidedTerminalSawActiveRef = useRef(false);
  const guidedTerminalSawSustainedOutputRef = useRef(false);
  const guidedTerminalTrackingArmedRef = useRef(false);
  const firstRunProjectPickPendingRef = useRef(false);
  const newProjectPickPendingRef = useRef(false);
  const [firstRunProjectPending, setFirstRunProjectPending] = useState(false);
  const [firstTaskGoal, setFirstTaskGoal] = useState<FirstTaskGoal>("quick-win");
  const guidedTaskPromptRef = useRef("");
  const guidedChatConversationIdRef = useRef<string | null>(null);
  const preparedTaskModeChangePendingRef = useRef<boolean | null>(null);
  const [customPrompts, setCustomPrompts] = useState<CustomPrompt[]>([]);
  const customPromptRequestRef = useRef(0);
  const [searchFocusSignal, setSearchFocusSignal] = useState(0);
  const [composerFocusSignal, setComposerFocusSignal] = useState(0);
  const [dictationSignal, setDictationSignal] = useState(0);
  // A stash request from /stash, the palette or the shortcut (#833). An
  // empty text stashes the composer draft, or opens the stash list.
  const [draftStashRequest, setDraftStashRequest] = useState({
    signal: 0,
    text: "",
  });
  const [taskFindOpen, setTaskFindOpen] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [initialDataLoaded, setInitialDataLoaded] = useState(false);
  // The first completed task on any lane (ADR 0018). It persists, so a
  // relaunch keeps the trial card instead of a launch wall.
  const [firstResultSeen, setFirstResultSeen] = useState(() =>
    ONBOARDING_REPLAY_ENABLED ? false : readFirstResultSeen(),
  );
  const firstResultSeenRef = useRef(firstResultSeen);
  const [projects, setProjects] = useState<Project[]>([]);
  // The Projects tree shows its empty state only after the first load.
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const projectSelectionPreferenceRef = useRef<ProjectSelectionPreference>(
    readProjectSelectionPreference(),
  );
  const [selectedProjectId, setSelectedProjectId] = useState<number | null>(() => {
    const preference = projectSelectionPreferenceRef.current;
    return typeof preference === "number" ? preference : null;
  });
  // The tray listener registers once and reads the current pick here.
  const selectedProjectIdRef = useRef(selectedProjectId);
  useEffect(() => {
    selectedProjectIdRef.current = selectedProjectId;
  }, [selectedProjectId]);
  const [projectSwitcherOpen, setProjectSwitcherOpen] = useState(false);
  const [projectModal, setProjectModal] = useState<
    "add-folder" | "clone-github" | null
  >(null);
  const [projectPathDraft, setProjectPathDraft] = useState("");
  const [cloneUrlDraft, setCloneUrlDraft] = useState("");
  const [cloneDestParentDraft, setCloneDestParentDraft] = useState("~/programming");
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceStatus[]>([]);
  // The Projects tree lists the workspaces of every project (ADR 0010).
  const featureFlags = useSyncExternalStore(
    featureFlagStore.subscribe,
    featureFlagStore.getSnapshot,
  );
  useEffect(() => {
    void ipc.cli.setEnabled({ enabled: featureFlags.halvCli }).catch(() => undefined);
  }, [featureFlags.halvCli]);
  useEffect(() => {
    void ipc.agent.acpSetClientFs({ enabled: featureFlags.acpClientFs }).catch(() => undefined);
  }, [featureFlags.acpClientFs]);
  useEffect(() => {
    void ipc.agent.acpSetClientTerminal({ enabled: featureFlags.acpClientTerminal }).catch(() => undefined);
  }, [featureFlags.acpClientTerminal]);
  const [themeLibrary, setThemeLibrary] = useState<ThemeLibrary>(() => readThemes(featureFlags.customThemes));
  const [themeSaveFailed, setThemeSaveFailed] = useState(false);
  const activeTheme = featureFlags.customThemes
    ? themeLibrary.themes.find(theme => theme.id === themeLibrary.activeId)
    : undefined;

  const themesEnabled = useRef(featureFlags.customThemes);
  useLayoutEffect(() => {
    if (featureFlags.customThemes && !themesEnabled.current) {
      setThemeLibrary(readThemes(true));
      setThemeSaveFailed(false);
    }
    themesEnabled.current = featureFlags.customThemes;
  }, [featureFlags.customThemes]);

  function updateThemes(next: ThemeLibrary) {
    setThemeLibrary(next);
    setThemeSaveFailed(!writeThemes(next));
  }

  // The theme of each project (flag perProjectTheme). The choice stays when
  // the flag goes off, so it applies again when the flag comes back.
  const [projectThemes, setProjectThemes] = useState<ProjectThemes>(() => readProjectThemes());
  const customPalettes = useMemo(
    () => (featureFlags.customThemes ? themeLibrary.themes : NO_CUSTOM_PALETTES),
    [featureFlags.customThemes, themeLibrary.themes],
  );
  const projectThemesRef = useRef(projectThemes);
  projectThemesRef.current = projectThemes;
  function updateProjectThemes(change: (themes: ProjectThemes) => ProjectThemes) {
    const next = change(projectThemesRef.current);
    if (next === projectThemesRef.current) return;
    projectThemesRef.current = next;
    setProjectThemes(next);
    // Best effort, as the app theme: the palette applies now in any case.
    writeProjectThemes(next);
  }
  const updateProjectThemesRef = useRef(updateProjectThemes);
  updateProjectThemesRef.current = updateProjectThemes;
  const projectTreeSettings = useMemo<ProjectTreeSettings | null>(
    () =>
      featureFlags.perProjectTheme
        ? {
            customThemes: customPalettes
              .filter(isUsableProjectPalette)
              .map(({ id, name }) => ({ id, name })),
            themeOf: (project) => {
              const stored = projectThemeChoice(projectThemesRef.current, project);
              const theme = visibleProjectThemeChoice(stored, customPalettes);
              return { theme, missingPalette: stored !== theme };
            },
            setTheme: (project, choice) =>
              updateProjectThemesRef.current((themes) => withProjectTheme(themes, project, choice)),
          }
        : null,
    [customPalettes, featureFlags.perProjectTheme],
  );

  function chooseBuiltIn(preference: ThemePreference) {
    if (activeTheme) updateThemes({ ...themeLibrary, activeId: null });
    setThemePreferenceState(preference);
  }

  // The remote off switch of the flags (src/remoteFeatureFlags.ts).
  useEffect(
    () =>
      startRemoteFlagChecks(
        () => ipc.feature.flagManifestFetch(),
        (handler) => ipc.events.listen<RemoteManifestFetch>(REMOTE_FLAGS_MANIFEST_EVENT, handler),
        featureFlagStore.applyRemote,
      ),
    [],
  );
  const [workspaceOverview, setWorkspaceOverview] = useState<WorkspaceOverview[]>([]);
  const [workspaceBaseRefs, setWorkspaceBaseRefs] = useState<string[]>(["HEAD"]);
  const [selectedWorktreeBaseRef, setSelectedWorktreeBaseRef] = useState("HEAD");
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  // The notice belongs to one workspace and shows only there.
  const [workspaceNotice, setWorkspaceNotice] = useState<{
    text: string;
    workspaceId: string;
  } | null>(null);
  const [workspaceSwitcherOpen, setWorkspaceSwitcherOpen] = useState(false);
  const localEnvironmentsRequestRef = useRef(0);
  const [worktreeScriptNotices, setWorktreeScriptNotices] = useState<
    WorktreeScriptNoticeState[]
  >([]);
  const [localEnvironments, setLocalEnvironments] = useState<
    LocalEnvironmentDescriptor[]
  >([]);
  const [selectedEnvironmentConfigPath, setSelectedEnvironmentConfigPath] =
    useState<string | null>(null);
  const [environmentActionBusy, setEnvironmentActionBusy] = useState(false);
  const [trustPrompt, setTrustPrompt] = useState<Project | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const [branchStatus, setBranchStatus] = useState<BranchStatus | null>(null);
  const [chatBranchStatus, setChatBranchStatus] = useState<{ projectId: number; workspaceId: string | null; branch: string | null } | null>(null);
  const branchReadRef = useRef(0);
  const replyEffortsRef = useRef(new Map<string, string>());
  const [prBusy, setPrBusy] = useState(false);
  const [prMessage, setPrMessage] = useState<string | null>(null);
  const [savingsTotals, setSavingsTotals] = useState<SavingsTotals | null>(null);
  const [todaySavings, setTodaySavings] = useState<SavingsToday | null>(null);
  const [weeklySavings, setWeeklySavings] = useState<SavingsToday | null>(null);
  const [dailyTokenActivity, setDailyTokenActivity] = useState<
    DailyTokenActivity[]
  >([]);
  const [agentCapabilities, setAgentCapabilities] =
    useState<AgentCapabilities | null>(null);
  const [draftAgentMode, setDraftAgentMode] = useState(() => newConversationTools(true));
  // "Text conversation" of the launcher or the "+" menu (ADR 0020): the
  // composer starts a chat conversation instead of the launcher. It holds only
  // while the draft composes.
  const [textDraft, setTextDraft] = useState(false);
  const textDraftRef = useRef(false);
  // The draft row of a New task failed to save: its composer stays with
  // the error instead of going back to the launcher. It holds only while
  // the draft composes.
  const [draftSaveFailed, setDraftSaveFailed] = useState(false);
  // "New task" without a project asks for the project first (#855). It
  // holds while the loose view composes a new task.
  const [projectChoice, setProjectChoice] = useState(false);
  const projectChoiceRef = useRef(false);
  // Drafts created from "Text conversation": removing one restores that
  // origin, so an agent draft stays an agent draft (#759).
  const textDraftConversationIdsRef = useRef(new Set<string>());
  const [draftApprovalPolicy, setDraftApprovalPolicy] =
    useState<ApprovalPolicy | null>(null);
  const [draftWorkflowMode, setDraftWorkflowMode] =
    useState<WorkflowMode>("default");
  const [subagentsByConversation, setSubagentsByConversation] = useState<
    Record<string, SubagentThread[]>
  >({});
  const [noticesByConversation, setNoticesByConversation] = useState<
    Record<string, ThreadNotice[]>
  >({});
  const [terminalOpeningByConversation, setTerminalOpeningByConversation] =
    useState<Record<string, TerminalOpeningState>>({});
  // Sessions whose opening a watcher already follows.
  const terminalOpeningWatchesRef = useRef(new Map<string, Promise<boolean>>());
  const terminalOpeningRef = useRef(terminalOpeningByConversation);
  terminalOpeningRef.current = terminalOpeningByConversation;
  const [approvalDecisionsPending, setApprovalDecisionsPending] = useState<
    Set<string>
  >(() => new Set());
  // navigate() is the one writer. The current conversation is derived from
  // navigation and, with workspace tabs, from the active tab of the strip.
  const workspaceTabsSnapshot = useSyncExternalStore(
    workspaceTabsStore.subscribe,
    workspaceTabsStore.getSnapshot,
  );
  const [navigation, setNavigation] = useState<Navigation>(initialNavigation);
  const navigationRef = useRef(navigation);
  // The restore keeps a choice that the user made before the facts loaded.
  const startNavigationRef = useRef(navigation);
  const currentConversationId = navigationConversationId(
    navigation,
    workspaceTabsSnapshot,
  );
  // Each conversation, and each new-task composer, has its own bottom panel
  // state with workspace tabs.
  const bottomPanelKey = currentConversationId ?? `composer:${
    navigation.kind === "workspace" ? navigation.workspaceId : "none"
  }`;
  bottomPanelKeyRef.current = bottomPanelKey;
  const terminalOpen = featureFlags.workspaceTabs
    ? openBottomPanels.has(bottomPanelKey)
    : legacyTerminalOpen;
  // The conversation that `messages` belongs to. A tab switch shows a
  // loading state until it matches, never the previous messages.
  const [messagesConversationId, setMessagesConversationId] = useState<
    string | null
  >(null);
  const messagesConversationIdRef = useRef<string | null>(null);
  function markMessagesConversation(conversationId: string | null) {
    messagesConversationIdRef.current = conversationId;
    setMessagesConversationId(conversationId);
  }
  // True once the first conversation list arrived. The tab facts are
  // incomplete before it.
  const initialConversationsLoadedRef = useRef(false);
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [models, setModels] = useState<ChatModel[]>(defaultModels);
  const [credentialProfiles, setCredentialProfiles] = useState<
    CredentialProfile[]
  >([]);
  const [credentialProfilesLoaded, setCredentialProfilesLoaded] =
    useState(false);
  // The last credential profiles that a read gave. A failed profile read
  // keeps them.
  const credentialProfilesRef = useRef(credentialProfiles);
  const writeCredentialProfiles = useCallback((
    ticket: number,
    profiles: CredentialProfile[] | null,
  ) => {
    if (!connectionReads.isLatest("profiles", ticket)) return;
    if (profiles !== null) {
      credentialProfilesRef.current = profiles;
      setCredentialProfiles(profiles);
    }
    setCredentialProfilesLoaded(true);
  }, [connectionReads]);
  const writeAgentAccounts = useCallback((
    ticket: number,
    laneOptions: AgentSessionLaneOptions | null,
    probe: AgentSessionProbe | null,
    profiles: CredentialProfile[] | null,
  ) => {
    if (!connectionReads.isLatest("accounts", ticket)) return false;
    setConnectGateLaneOptions(laneOptions ?? []);
    if (laneOptions) {
      agentSessionStore.applyLaneOptions(laneOptions, ticket);
    }
    setConnectGateProbe(probe);
    writeCredentialProfiles(ticket, profiles);
    setConnectGateAccountsResolved(true);
    return true;
  }, [connectionReads, writeCredentialProfiles]);
  async function publishAgentAccounts(ticket: number, read: Promise<AgentAccountsRead>) {
    const { laneOptions, probe, profiles } = await read;
    writeAgentAccounts(
      ticket,
      laneOptions.status === "fulfilled" ? laneOptions.value : null,
      probe.status === "fulfilled" ? probe.value : null,
      profiles.status === "fulfilled" ? profiles.value : null,
    );
  }
  // A wallet switch changes which login each CLI lane reports.
  const walletSnapshot = useWalletSnapshot();
  const walletVersion = walletSnapshot.version;
  const walletVersionSeenRef = useRef(walletVersion);
  const walletAccounts = walletAccountsKey(walletSnapshot.state);
  const walletAccountsSeenRef = useRef(walletAccounts);
  useEffect(() => {
    // The first load of the wallet keeps the version. It sets the accounts
    // to compare with, so the first switch after it is not a new account.
    const accountsChanged = walletAccountsSeenRef.current !== walletAccounts;
    walletAccountsSeenRef.current = walletAccounts;
    if (walletVersionSeenRef.current === walletVersion) return;
    walletVersionSeenRef.current = walletVersion;
    // A new account or a sign-in (Add account, the sign-in to a listed
    // account) can connect an agent. A switch alone only refreshes
    // accounts. If it overtakes a model read, carry that refresh forward
    // with the new lanes instead of losing it.
    if (accountsChanged || pendingModelReadRef.current !== null) {
      void refreshConnectGateAndModels(accountsChanged ? "connections" : "account-switch");
    } else {
      const ticket = connectionReads.start("accounts", "profiles", "terminalLanes");
      void publishAgentAccounts(ticket, readAgentAccounts());
    }
    // Only a new wallet version should trigger the read.
  }, [walletAccounts, walletVersion]);
  const [draftCredentialProfileId, setDraftCredentialProfileId] = useState<
    string | null
  >(null);
  const [selectedModel, setSelectedModelState] = useState(defaultModels[0].id);
  const [selectedEffort, setSelectedEffortState] = useState(
    defaultModels[0].defaultEffort,
  );
  const [draftFastMode, setDraftFastMode] = useState(false);
  const [draft, setDraftState] = useState("");
  const [draftAttachments, setDraftAttachmentsState] = useState<
    ImageAttachment[]
  >([]);
  const [composerMentionSeed, setComposerMentionSeed] = useState<{
    signal: number;
    mentions: string[];
  }>({ signal: 0, mentions: [] });
  // Rewinds waiting for their send, by conversation (#1027).
  const [conversationRewinds, setConversationRewinds] =
    useState<ConversationRewinds>(() => new Map());
  const conversationRewindsRef = useRef<ConversationRewinds>(conversationRewinds);
  const rewindSendsPendingRef = useRef(new Set<string>());
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);
  const [heldQueueConversationIds, setHeldQueueConversationIds] =
    useState<ReadonlySet<string>>(() => new Set());
  // A visit ends when the user leaves the chat, even if they return to it
  // before an IPC call finishes. The transcript owns the persisted error.
  function chatViewKey(nav: Navigation, tabs: typeof workspaceTabsSnapshot) {
    const conversationId = navigationConversationId(nav, tabs);
    if (conversationId !== null) return `chat:${conversationId}`;
    const tabKey = navigationTabKey(nav, tabs);
    if (tabKey !== null) return `tab:${tabKey}`;
    return nav.kind === "workspace" ? `draft:${nav.workspaceId}` : "draft";
  }
  const visibleChatView = chatViewKey(navigation, workspaceTabsSnapshot);
  const chatVisitRef = useRef({ key: visibleChatView, visit: 0 });
  const workspaceBusyRetryRef = useRef<WorkspaceBusyRetryRequest | null>(null);
  const [chatBanner, setChatBanner] = useState<{
    visit: number;
    message: string | null;
  }>({ visit: 0, message: null });
  const chatError =
    chatBanner.visit === chatVisitRef.current.visit &&
    chatVisitRef.current.key === visibleChatView
      ? chatBannerMessage(chatBanner.message, messages[messages.length - 1])
      : null;

  function resetChatVisit(key: string) {
    const visit = chatVisitRef.current.visit + 1;
    chatVisitRef.current = { key, visit };
    workspaceBusyRetryRef.current = null;
    // Refresh the handlers even when the old visit had no banner.
    setChatBanner({ visit, message: null });
  }

  function updateChatVisit(key: string, preserve = false) {
    const current = chatVisitRef.current;
    if (current.key === key) return;
    if (preserve) chatVisitRef.current = { key, visit: current.visit };
    else resetChatVisit(key);
  }

  function currentChatVisit() {
    updateChatVisit(chatViewKey(navigationRef.current, workspaceTabsStore.getSnapshot()));
    return chatVisitRef.current.visit;
  }

  function publishChatError(visit: number | undefined, message: string | null) {
    if (visit === undefined || visit !== currentChatVisit()) return;
    if (message === null) workspaceBusyRetryRef.current = null;
    setChatBanner((current) =>
      current.visit === visit && current.message === message ? current : { visit, message },
    );
  }

  function captureChatError(conversationId?: string | null) {
    const visit = currentChatVisit();
    const target = navigationConversationId(navigationRef.current, workspaceTabsStore.getSnapshot());
    const owner = conversationId === undefined || target === conversationId ? visit : undefined;
    return (message: string | null) => publishChatError(owner, message);
  }

  // Most UI handlers start from this render. Long-lived callbacks and turn
  // dispatch capture their visit when the operation starts instead.
  const renderedChatVisit = chatBanner.visit;
  const setChatError = (message: string | null) => publishChatError(renderedChatVisit, message);

  useLayoutEffect(() => {
    currentChatVisit();
  }, [visibleChatView]);
  const [transcriptScrollSignal, setTranscriptScrollSignal] = useState(0);

  useEffect(() => {
    if (!savingsDrawerOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat) return;
      if (document.querySelector('[aria-modal="true"]:not(#savings-drawer)')) return;
      setSavingsDrawerOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [savingsDrawerOpen]);

  useEffect(() => {
    if (currentConversationId) {
      writeLastActiveConversationId(currentConversationId, window.localStorage);
    }
  }, [currentConversationId]);
  const conversationsRef = useRef<ConversationSummary[]>([]);
  const currentConversationIdRef = useRef<string | null>(null);
  const navigationGenerationRef = useRef(0);
  const pendingConversationNavigationRef =
    useRef<PendingConversationNavigation | null>(null);
  // The conversation whose messages load now.
  const pendingConversationLoadRef = useRef<string | null>(null);
  const sendMessageRef = useRef<
    (
      text: string,
      targetConversationId?: string | null,
      options?: SendMessageOptions,
      queuedAdmission?: QueuedAdmission,
    ) => Promise<boolean | undefined>
  >(() => Promise.resolve(undefined));
  const startNewConversationForProjectRef = useRef<
    (projectId: number | null) => void
  >(() => undefined);
  const selectedModelRef = useRef(defaultModels[0].id);
  const selectedEffortRef = useRef(defaultModels[0].defaultEffort);
  const modelsRef = useRef(defaultModels);
  const modelContextRef = useRef<Pick<ModelInputsRead, "laneOptions" | "auth"> | null>(null);
  // Set when a model read publishes its catalog. Until then the list is
  // the fallback list, which can lack the saved model of a conversation.
  const modelCatalogAcceptedRef = useRef(false);
  // The open conversation whose settings came from the fallback list. The
  // first published catalog resolves its saved model again.
  const provisionalConversationSettingsRef = useRef<string | null>(null);
  const conversationRequestSettingsRef = useRef(
    new Map<string, ConversationRequestSettings>(),
  );
  const firstSubscriptionAttempts = useRef(new Map<string, Promise<void>>());
  const settledSubscriptionRoutes = useRef(new Map<string, {
    expected: ChatSubscriptionRouteExpectation;
    settings: ConversationRequestSettings;
    afterRead: number;
  }>());
  const explicitRouteWrites = useRef(new Map<string, Promise<void>>());
  const conversationReadClock = useRef(0);
  const chatRoutePublications = useRef(new Map<string, number>());
  // The wallet account that a manual continue chose for one conversation
  // (#126), per agent session backend: a Codex account never goes to a
  // Claude launch. It never changes the active account. It lives until
  // restart.
  const conversationAccountOverridesRef = useRef<ConversationAccountOverrides>(new Map());
  // The typed stop of the last agent turn of each conversation (#126).
  const [turnStops, setTurnStops] = useState<Record<string, TurnStop>>({});
  const turnStopsRef = useRef(new Map<string, TurnStop>());
  // The Claude usage limits of each conversation in this app session. An
  // account that stopped there is not offered again (#126).
  const usageLimitStopsRef = useRef(new Map<string, TurnStop[]>());
  const liveHandoffStops = useRef(new Map<string | PendingNewTurn, ReturnType<typeof createHandoffStop>>());
  const [liveHandoffs, setLiveHandoffs] = useState<ReadonlySet<string>>(() => new Set());
  const handoffPending = liveHandoffs.size > 0;
  const replaying = useRef(new Set<string>());
  const seenStops = useRef(new Set<string>());
  const [offeredStop, setOfferedStop] = useState<TurnStop | null>(null);
  const [exhaustedStops, setExhaustedStops] = useState<Record<string, TurnStop>>({});
  const [continued, setContinued] = useState<Record<string, {
    origin: TurnStop; account: string; target: AgentStopTarget; originModel: string; anchor: string; automatic: boolean;
  }>>({});
  const [limitClock, setLimitClock] = useState(Date.now);
  const autoContinue = useSyncExternalStore(autoContinueSetting.subscribe, autoContinueSetting.getSnapshot, autoContinueSetting.getSnapshot);
  useEffect(() => {
    connectTerminalAutoContinue((enabled) => ipc.preferences.setConversationDefaults({ autoContinueAtUsageLimit: enabled }));
  }, []);
  const [reattachedHandoffState, setReattachedHandoffState] = useState(new Map<string, ReattachedHandoff>());
  const reattachedHandoffs = useRef(reattachedHandoffState);
  const setReattachedHandoff = (conversationId: string, handoff: ReattachedHandoff | null) => {
    const next = new Map(reattachedHandoffs.current);
    if (handoff) next.set(conversationId, handoff);
    else next.delete(conversationId);
    reattachedHandoffs.current = next;
    setReattachedHandoffState(next);
  };
  const handoffErrors = useRef(new Map<string, string | null>());
  const handoffRelease = useMemo(() => createHandoffReleaseWatcher({
    readPending: (conversationId) => ipc.agent.sessionPendingHandoff({ conversationId }),
    schedule: (callback, delayMs) => { window.setTimeout(callback, delayMs); },
  }), []);
  const watchReattachedHandoff = (conversationId: string) => handoffRelease.watch(
    conversationId,
    () => reattachedHandoffs.current.has(conversationId),
    async (confirmRelease) => {
      const handoff = reattachedHandoffs.current.get(conversationId)!;
      if (!handoff.refreshing) setReattachedHandoff(conversationId, { ...handoff, refreshing: true });
      const getCurrent = () => {
        const current = reattachedHandoffs.current.get(conversationId);
        return current?.refreshing && current.pending?.attemptId === handoff.pending?.attemptId
          ? current : null;
      };
      const isCurrent = () => getCurrent() !== null;
      // A commit can pin a new route. Stage the summary before the transcript.
      // Publish neither if the claim changed during those reads.
      const summaries = await ipc.storage.listConversations();
      if (!isCurrent() || pendingConversationLoadRef.current === conversationId) return false;
      const summary = summaries.find((row) => row.id === conversationId);
      const applyRoute = () => {
        if (!isCurrent()) return false;
        if (summary && !deletedConversationIdsRef.current.has(conversationId)) {
          replaceConversations(upsertConversation(conversationsRef.current, summary));
        }
        conversationRequestSettingsRef.current.delete(conversationId);
        return true;
      };
      const viewed = currentConversationIdRef.current === conversationId;
      const confirm = () => confirmRelease(isCurrent);
      if (viewed) {
        if (pendingConversationNavigationRef.current) return false;
        const generation = navigationGenerationRef.current;
        const visit = currentChatVisit();
        const rows = await loadMessages(conversationId, {
          navigationGeneration: generation,
          handoffRefresh: { confirm, applyRoute },
        });
        if (!rows || !navigationIsCurrent(generation) || visit !== currentChatVisit()) return false;
      } else {
        if (!await confirm() || currentConversationIdRef.current === conversationId || !applyRoute()) return false;
      }
      const released = getCurrent();
      if (!released) return false;
      const ended = handoffErrors.current.has(conversationId);
      const error = handoffErrors.current.get(conversationId);
      handoffErrors.current.delete(conversationId);
      setReattachedHandoff(conversationId, null);
      if (viewed && error) {
        captureChatError(conversationId)(error);
      } else if (released.stopRequested && (error || (!ended && released.stopRequested === "sent"))) {
        // Keep the result if the user left the chat or missed the event.
        appendNotice(conversationId, error || tRef.current("Turn stopped"));
      }
      return true;
    },
    (pending) => {
      const handoff = reattachedHandoffs.current.get(conversationId)!;
      const isReplacement = handoff.pending?.attemptId !== pending.attemptId;
      if (isReplacement) handoffErrors.current.delete(conversationId);
      if (isReplacement || handoff.refreshing) {
        setReattachedHandoff(conversationId, {
          pending,
          stopRequested: isReplacement ? null : handoff.stopRequested,
          refreshing: false,
        });
      }
    },
  );
  const conversationDefaultsRef = useRef<ConversationDefaults>({
    model: defaultModels[0].id,
    effort: defaultModels[0].defaultEffort,
    agentMode: newConversationTools(true),
    approvalPolicy: null,
    fastMode: false,
  });
  const hasExplicitDefaultModelRef = useRef(false);
  const conversationDefaultsSaveRef = useRef<Promise<void>>(Promise.resolve());
  const lastServiceTierByConversationRef = useRef(new Map<string, string>());
  const selectedWorkspaceIdRef = useRef<string | null>(null);
  // A tree click can name a workspace of another project. That project's
  // workspace list loads later, so the choice waits here.
  const pendingWorkspaceSelectionRef = useRef<{
    projectId: number;
    workspaceId: string;
  } | null>(null);
  const queuedRef = useRef<QueuedMessage[]>([]);
  const queuedReviewResults = useRef(new Map<string, (sent: boolean) => void>());
  const pendingTurnReviews = useRef(new Map<string, Promise<boolean>>());
  // By item ID, because a queue change can replace the item object.
  const queuedAdmissionsRef = useRef(new Map<string, string | null>());
  // By queue owner: the queued message that another conversation sends now.
  const lentAdmissionsRef = useRef(new Map<string, QueuedAdmission>());
  const deletedConversationIdsRef = useRef(new Set<string>());
  const lastTodayDateRef = useRef(localDateKey());
  // One window for each conversation and kind of chat banner.
  const chatNotificationThrottleRef = useRef(createNotificationThrottle(60_000));
  const approvalDecisionsPendingRef = useRef(new Set<string>());
  const sidecarRestartPendingRef = useRef(false);
  const draftRef = useRef("");
  const draftsByConversationRef = useRef(new Map<string, string>());
  const draftSaveTimersRef = useRef(new Map<string, number>());
  const draftSavePromisesRef = useRef(
    new Map<string, Promise<ConversationSummary | null>>(),
  );
  // Conversations whose last draft save was refused. The saved draft is older.
  const unsavedDraftsRef = useRef(new Set<string>());
  // Conversations whose Send waits for the draft save, with the text still in the composer.
  const composerSendsRef = useRef(new Set<string>());
  // Conversations whose message can still clear newer text from the saved draft.
  const draftClearsRef = useRef(new Set<string>());
  // The queue item of a stopped message by conversation. The saved draft keeps
  // the message too, until the saved queue has it.
  const returnedDraftsRef = useRef(new Map<string, string>());
  // Draft conversations whose first message is on its way, until the send
  // settles.
  const firstSendsInFlightRef = useRef(new Map<string, Promise<void>>());
  // Draft conversations whose first message failed. Their queue waits until
  // the user sends again, so it never goes out before that message.
  // Keep the saved order while a released message waits for the transport.
  const heldQueueStateRef = useRef<HeldQueueState>(emptyHeldQueueState);
  const [heldQueueWriter] = useState(() => createHeldQueueWriter(
    (change) => ipc.storage.setHeldQueue(change),
    () => ipc.storage.listHeldQueues(),
  ));
  // The IDs of the messages in transfer. The queue on screen hides them.
  const sendingHeldRef = useRef(new Set<string>());
  // Held queues that are older than the next message: an added message was not
  // saved, or the app started again. The next message goes to the end and
  // releases the queue.
  const heldQueuesToAppendRef = useRef(new Set<string>());
  // Conversations whose queue could not go out when its turn ended, because
  // the route was held or a message was still being saved.
  const missedDrainsRef = useRef(new Set<string>());
  // Empty draft saves that wait for a first send. Newer input ends the wait.
  const waitingDraftSavesRef = useRef(new Map<string, () => void>());
  const draftAttachmentsRef = useRef<ImageAttachment[]>([]);
  const draftAttachmentsByConversationRef = useRef(
    new Map<string, ImageAttachment[]>(),
  );
  const conversationTurnStoreRef = useRef<ReturnType<
    typeof createConversationTurnStore
  > | null>(null);
  if (!conversationTurnStoreRef.current) {
    conversationTurnStoreRef.current = createConversationTurnStore({
      subscribe: (handler) =>
        ipc.events.listen<ChatDeltaPayload>("chat_delta", handler),
      context: () => ({
        currentConversationId: navigationConversationId(navigationRef.current, workspaceTabsStore.getSnapshot()),
        deletedConversationIds: deletedConversationIdsRef.current,
        navigationGeneration: navigationGenerationRef.current,
        chatErrorVisit: currentChatVisit(),
        chatRequestFailedText: tRef.current("Chat request failed"),
        now: new Date().toISOString(),
      }),
      effects: {
        setMessages,
        openConversation: (conversationId) => {
          void openConversation(conversationId, { load: false, preserveChatVisit: true });
        },
        setChatError: (message) => publishChatError(chatVisitRef.current.visit, message),
        setBranchStatus,
        setConversationRunning,
        loadConversations() {
          void loadConversations().catch((error) =>
            console.error("chat_delta: conversation refresh failed", error),
          );
        },
        refreshStatus() {
          void refreshStatus();
        },
        refreshSavingsTotals() {
          void refreshSavingsTotals();
        },
        loadSubagents(conversationId) {
          void loadSubagents(conversationId).catch(() => undefined);
        },
        loadProjects() {
          void loadProjects().catch((error) =>
            console.error("chat_delta: project refresh failed", error),
          );
        },
        refreshAgentSessions() {
          void agentSessionStore.refreshSessions().catch(() => undefined);
        },
        notifyTerminal,
        notifyApproval,
        handleGoalSignal,
        migrateConversationTurnState(
          fromConversationId,
          toConversationId,
          pendingNewTurn,
        ) {
          pendingNewTurn.conversationId = toConversationId;
          applyConversationTurnStateMigration(
            fromConversationId,
            toConversationId,
          );
          giveNewTurnInput(pendingNewTurn);
        },
        switchComposerDraft,
        requestChatCancel(conversationId) {
          void requestChatCancel(
            conversationId,
            conversationTurnState(conversationId)?.pendingNewTurn ?? null,
          );
        },
        requestChatCancelAndRevert(conversationId) {
          void requestChatCancelAndRevert(
            conversationId,
            conversationTurnState(conversationId)?.pendingNewTurn ?? null,
          );
        },
        dispatchQueuedNewThreadMessage,
      },
    });
  }
  const conversationTurnStore = conversationTurnStoreRef.current;
  const conversationTurnSnapshot = useSyncExternalStore(
    conversationTurnStore.subscribe,
    conversationTurnStore.getSnapshot,
  );
  const {
    compactionsByConversation,
    conversationTurnStates,
    nativeContextResetConversationIds,
    pendingApprovals,
    reasoningByConversation,
    runningConversationIds,
    taskPlansByConversation,
    savedToolCallsByConversation,
    toolCallsByConversation,
    turnDiffsByConversation,
    unviewedConversationIds,
  } = conversationTurnSnapshot;
  const {
    setCompactionsByConversation,
    setPendingApprovals,
    setReasoningByConversation,
    setSavedToolCallsByConversation,
    setTaskPlansByConversation,
    setToolCallsByConversation,
    setTurnDiffsByConversation,
    setUnviewedConversationIds,
  } = conversationTurnStore;

  function conversationTurnKey(conversationId: string | null) {
    return conversationId ?? NEW_THREAD;
  }

  function setConversationRunning(conversationId: string | null, running: boolean) {
    conversationTurnStore.setConversationRunning(conversationId, running);
  }

  function conversationTurnState(conversationId: string | null) {
    return conversationTurnStore.getConversationTurnState(conversationId);
  }

  function updateConversationTurnState(
    conversationId: string | null,
    patch: Partial<TurnState>,
  ) {
    return conversationTurnStore.updateConversationTurnState(
      conversationId,
      patch,
    );
  }

  function applyConversationTurnStateMigration(
    fromConversationId: string | null,
    toConversationId: string,
  ) {
    const fromKey = conversationTurnKey(fromConversationId);
    const state = conversationTurnState(toConversationId);
    if (!state) {
      return null;
    }
    const settings = conversationRequestSettingsRef.current.get(fromKey);
    if (settings) {
      conversationRequestSettingsRef.current.delete(fromKey);
      conversationRequestSettingsRef.current.set(toConversationId, settings);
    }
    // Presentation state keyed by the draft turn moves with it. Left behind,
    // the "Opening terminal…" card and its notices leak into the next fresh
    // draft as if they belonged to the new chat.
    moveTerminalOpening(fromKey, toConversationId);
    setNoticesByConversation((current) => {
      const pendingNotices = current[fromKey];
      if (!pendingNotices || pendingNotices.length === 0 || fromKey === toConversationId) {
        return current;
      }
      const next = { ...current };
      delete next[fromKey];
      next[toConversationId] = [
        ...(current[toConversationId] ?? []),
        ...pendingNotices,
      ];
      return next;
    });
    return state;
  }

  function migrateConversationTurnState(
    fromConversationId: string | null,
    toConversationId: string,
    expectedPendingNewTurn?: PendingNewTurn,
  ) {
    const fromKey = conversationTurnKey(fromConversationId);
    if (fromKey === toConversationId) {
      return conversationTurnState(toConversationId) ?? null;
    }
    const sourceState = conversationTurnState(fromConversationId);
    if (
      !sourceState ||
      (expectedPendingNewTurn &&
        sourceState.pendingNewTurn !== expectedPendingNewTurn)
    ) {
      return null;
    }
    const state = conversationTurnStore.migrateConversationTurnState(
      fromConversationId,
      toConversationId,
      currentConversationIdRef.current,
    );
    if (!state) {
      return null;
    }
    return applyConversationTurnStateMigration(
      fromConversationId,
      toConversationId,
    );
  }

  function liveHandoffStopFor(conversationId: string | null) {
    const turn = conversationTurnState(conversationId);
    return liveHandoffStops.current.get(turn?.pendingNewTurn ?? conversationTurnKey(conversationId));
  }

  function runningTurnKeyForView(conversationId: string | null) {
    // A done delta can arrive before the send returns and refreshes storage.
    return conversationTurnStore.runningTurnKeyForView(conversationId) ??
      (liveHandoffStopFor(conversationId) ? conversationTurnKey(conversationId) : null);
  }

  function resolvePendingNewTurnConversation(
    pendingNewTurn: PendingNewTurn,
    resolvedConversationId: string,
  ) {
    const adoptedConversationId = pendingNewTurn.conversationId;
    if (adoptedConversationId === null) {
      pendingNewTurn.conversationId = resolvedConversationId;
      migrateConversationTurnState(null, resolvedConversationId);
      giveNewTurnInput(pendingNewTurn);
      return;
    }
    if (adoptedConversationId === resolvedConversationId) {
      return;
    }

    const migrated = migrateConversationTurnState(
      adoptedConversationId,
      resolvedConversationId,
      pendingNewTurn,
    );
    pendingNewTurn.conversationId = resolvedConversationId;
    conversationTurnStore.deleteStreamBuffer(adoptedConversationId);
    if (
      !conversationTurnStore
        .getSnapshot()
        .streamBuffersByConversation.has(resolvedConversationId)
    ) {
      conversationTurnStore.setStreamBuffer(resolvedConversationId, "");
    }
    console.error("Corrected a mismatched new-thread conversation route", {
      adoptedConversationId,
      resolvedConversationId,
      turnStateMoved: migrated !== null,
    });
  }

  function clearConversationTurnState(conversationId: string | null) {
    conversationTurnStore.clearConversationTurnState(conversationId);
  }

  function removeDraftConversation(conversationId: string) {
    const wasTextDraft = textDraftConversationIdsRef.current.delete(conversationId);
    const timer = draftSaveTimersRef.current.get(conversationId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      draftSaveTimersRef.current.delete(conversationId);
    }
    const row = conversationsRef.current.find((conversation) => conversation.id === conversationId);
    // Clearing the text deletes the draft. Its references go back to the new conversation of the project.
    const projectId = row ? row.projectId ?? null : selectedProjectIdRef.current;
    moveReferences(referenceScope(conversationId, projectId), referenceScope(null, projectId));
    const next = conversationsRef.current.filter(
      (conversation) => conversation.id !== conversationId,
    );
    conversationsRef.current = next;
    setConversations(next);
    if (pendingTabSummariesRef.current.delete(conversationId)) syncTabFacts();
    // A foreign key cascade removed its tab row in Rust.
    if (featureFlagStore.getSnapshot().workspaceTabs) workspaceTabsStore.refresh();
    draftsByConversationRef.current.delete(conversationId);
    draftAttachmentsByConversationRef.current.delete(conversationId);
    conversationRequestSettingsRef.current.delete(conversationId);
    // The restricted send can still use this ID. Removing a draft is not
    // evidence that the hold is resolved, even after a renderer reload.
    if (currentConversationIdRef.current === conversationId) {
      // The user cleared the text in the composer: keep composing there
      // with the draft's own origin. A text draft keeps the chat composer
      // instead of falling back to the launcher (#759).
      textDraftRef.current = wasTextDraft;
      setTextDraft(wasTextDraft);
      startComposing();
      setMessages([]);
      setDraftAgentMode(conversationDefaultsRef.current.agentMode);
    }
  }

  function applyDraftSaveResult(
    conversationId: string,
    summary: ConversationSummary | null,
  ) {
    if (summary) {
      const current = conversationsRef.current.find((row) => row.id === conversationId);
      // Saving text does not authorize a route change. Keep the route from
      // the current row even if the draft reply contains older route fields.
      const next = upsertConversation(conversationsRef.current, current ? {
        ...summary,
        model: current.model,
        agentBackend: current.agentBackend,
        agentSessionModel: current.agentSessionModel,
        subscriptionAccountId: current.subscriptionAccountId,
      } : summary);
      conversationsRef.current = next;
      setConversations(next);
      return;
    }
    removeDraftConversation(conversationId);
  }

  function trackDraftSave(
    conversationId: string,
    operation: Promise<ConversationSummary | null>,
    reportChatError = captureChatError(conversationId),
  ) {
    const routePublication = chatRoutePublications.current.get(conversationId);
    draftSavePromisesRef.current.set(conversationId, operation);
    const unsaved = [...newTurnInputsRef.current].map((input) => input.unsaved)
      .filter((text) => text?.conversationId === conversationId);
    if (unsaved.length > 0) {
      void operation.then(() => {
        for (const input of newTurnInputsRef.current) {
          if (unsaved.includes(input.unsaved)) input.unsaved = undefined;
        }
        copyNewTurnInputs();
      }, () => undefined);
    }
    void operation
      .then((summary) => {
        if (draftSavePromisesRef.current.get(conversationId) !== operation ||
            deletedConversationIdsRef.current.has(conversationId) ||
            routePublication !== chatRoutePublications.current.get(conversationId)) return;
        applyDraftSaveResult(conversationId, summary);
      })
      .catch((error) => reportChatError(errorMessage(error)))
      .finally(() => {
        if (draftSavePromisesRef.current.get(conversationId) === operation) {
          draftSavePromisesRef.current.delete(conversationId);
        }
      });
    return operation;
  }

  /** The draft to save. It starts with a stopped message that only the draft has in storage. */
  function draftWithReturnedMessage(conversationId: string, value: string) {
    const itemId = returnedDraftsRef.current.get(conversationId);
    const returned = itemId && queuedRef.current.find((item) => item.id === itemId);
    if (!returned) return value;
    return [returned.editableText || returned.text, value].filter((text) => text.trim()).join("\n\n");
  }

  /** When the saved queue has the stopped message, the draft keeps only the text of the composer. */
  async function releaseReturnedDraft(conversationId: string) {
    const itemId = returnedDraftsRef.current.get(conversationId);
    // The end of a transfer changes the queue, and that change calls this function again.
    if (!itemId || heldQueueWriter.savingDraft.has(conversationId)) return;
    const saved = await heldQueueWriter.flush(conversationId);
    if (!saved || heldQueueWriter.savingDraft.has(conversationId) ||
        returnedDraftsRef.current.get(conversationId) !== itemId) return;
    returnedDraftsRef.current.delete(conversationId);
    if (deletedConversationIdsRef.current.has(conversationId)) return;
    scheduleConversationDraftSave(conversationId, draftsByConversationRef.current.get(conversationId) ?? "");
  }

  function persistConversationDraft(
    conversationId: string,
    value: string,
    reportChatError = captureChatError(conversationId),
  ) {
    const previous = draftSavePromisesRef.current.get(conversationId);
    // An empty draft deletes a draft conversation, and with it the modes its
    // first message is about to use. Wait for that send, then save what the
    // composer holds by then.
    const firstSend = value.trim()
      ? undefined
      : firstSendsInFlightRef.current.get(conversationId);
    if (value.trim()) waitingDraftSavesRef.current.get(conversationId)?.();
    const operation = (previous ?? Promise.resolve(null)).then(async () => {
      let draft = value;
      // Messages still queued for this conversation need it, while its first
      // send runs or after that send failed.
      const queueKeepsConversation = () => heldQueueWriter.savingDraft.has(conversationId) ||
        composerSendsRef.current.has(conversationId) ||
        queuedRef.current.some((item) => item.conversationId === conversationId);
      if (firstSend) {
        if (!queueKeepsConversation() && !draftsByConversationRef.current.get(conversationId)?.trim()) {
          await new Promise<void>((resolve) => {
            waitingDraftSavesRef.current.set(conversationId, resolve);
            void firstSend.then(resolve);
          });
          waitingDraftSavesRef.current.delete(conversationId);
        }
        if (deletedConversationIdsRef.current.has(conversationId)) return null;
        draft = draftsByConversationRef.current.get(conversationId) ?? value;
      }
      draft = draftWithReturnedMessage(conversationId, draft);
      const keepConversation = !draft.trim() && queueKeepsConversation();
      return ipc.storage.setConversationDraft({
        conversationId,
        draft,
        ...(keepConversation ? { keepConversation } : {}),
      });
    });
    operation.then(
      () => unsavedDraftsRef.current.delete(conversationId),
      () => unsavedDraftsRef.current.add(conversationId),
    );
    return trackDraftSave(conversationId, operation, reportChatError);
  }

  function scheduleConversationDraftSave(
    conversationId: string,
    value: string,
  ) {
    const existingTimer = draftSaveTimersRef.current.get(conversationId);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
    }
    const reportChatError = captureChatError(conversationId);
    const timer = window.setTimeout(() => {
      draftSaveTimersRef.current.delete(conversationId);
      void persistConversationDraft(conversationId, value, reportChatError);
    }, 300);
    draftSaveTimersRef.current.set(conversationId, timer);
  }

  function newDraftSettings(guidedTask = guidedTaskPhase === "prepared"): NewDraftSettings {
    const projectId = selectedProjectIdRef.current;
    const hasProject = projectId !== null;
    const mode = modeForComposerDraft(guidedTask, draftAgentMode && hasProject);
    const model = selectedModelRef.current;
    const modelInfo = modelsRef.current.find((item) => item.id === model);
    const agentBackend = agentBackendForModel(modelInfo, mode === "agent");
    return {
      effort: selectedEffortRef.current,
      row: {
        model,
        projectId,
        workspaceId: featureFlagStore.getSnapshot().workspaceTabs
          ? composingWorkspaceId(projectId)
          : selectedWorkspaceIdRef.current,
        mode,
        agentMode: draftAgentMode && hasProject,
        workflowMode: draftWorkflowMode,
        credentialProfileId: draftCredentialProfileId,
        agentBackend,
        agentSessionModel: agentBackend ? requestModelForChatModel(modelInfo, model) : null,
        approvalPolicy: draftApprovalPolicy,
        fastMode: draftFastMode,
      },
    };
  }

  function rememberDraftSettings(conversationId: string, { effort, row }: NewDraftSettings) {
    conversationRequestSettingsRef.current.set(conversationId, {
      model: row.model,
      effort,
      agentBackend: row.agentBackend,
      agentSessionModel: row.agentSessionModel,
    });
  }

  function createConversationDraft(
    value: string,
    options: { guidedTask?: boolean } = {},
  ) {
    const conversationId = window.crypto.randomUUID();
    // A new attempt: clearing its text goes back to the launcher again.
    setDraftSaveFailed(false);
    const settings = newDraftSettings(options.guidedTask);
    const { projectId, workspaceId: draftWorkspaceId } = settings.row;
    if (textDraftRef.current) textDraftConversationIdsRef.current.add(conversationId);
    const turn = composerTurnRef.current;
    composerTurnRef.current = null;
    if (turn?.input) {
      turn.input.unsaved = { conversationId, text: value };
      // The text goes to another project. The references of the first one stay with its conversation.
      if (turn.input.projectId !== projectId) parkNewTurnInput(turn, "", []);
      copyNewTurnInputs();
    }

    if (featureFlagStore.getSnapshot().workspaceTabs) {
      // The draft tab stays while the row is created. Typing goes to the
      // new conversation at once.
      composerDraftOwnerRef.current = conversationId;
      markMessagesConversation(conversationId);
      navigate(
        draftWorkspaceId
          ? workspaceNavigation(draftWorkspaceId, true, conversationId)
          : looseNavigation(conversationId),
        true,
      );
    } else {
      void openConversation(conversationId, { load: false, preserveChatVisit: true });
    }
    draftsByConversationRef.current.set(conversationId, value);
    moveReferences(referenceScope(null, projectId), referenceScope(conversationId, projectId));
    rememberDraftSettings(conversationId, settings);

    const draftVisit = currentChatVisit();
    const operation = ipc.storage.createConversationDraft({
        conversationId,
        draft: value,
        ...settings.row,
      }).catch((error) => {
      const draftIsVisible = currentConversationIdRef.current === conversationId &&
        draftVisit === currentChatVisit();
      // Keep the composer, its text and the error on screen (#855).
      if (draftIsVisible) setDraftSaveFailed(true);
      removeDraftConversation(conversationId);
      if (draftIsVisible && turn?.input) {
        turn.input.unsaved = undefined;
        composerTurnRef.current = turn;
        copyNewTurnInputs();
      }
      // Report a failed creation in the composer that initiated it. A normal
      // draft removal does not carry the draft's banner into that composer.
      if (draftIsVisible) publishChatError(currentChatVisit(), errorMessage(error));
      throw error;
    });
    trackDraftSave(conversationId, operation);
    if (featureFlagStore.getSnapshot().workspaceTabs) {
      // The row exists now: the draft tab becomes the conversation tab in
      // place. A user who left the draft gets the tab in the background.
      void operation
        .then((summary) => {
          if (!summary) return;
          const stillDraft = currentConversationIdRef.current === conversationId;
          void openConversation(conversationId, {
            summary,
            load: false,
            activate: stillDraft,
          });
        })
        .catch(() => undefined);
    }
  }

  async function flushConversationDraft(conversationId: string, retryRefused = true) {
    const timer = draftSaveTimersRef.current.get(conversationId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      draftSaveTimersRef.current.delete(conversationId);
      return persistConversationDraft(
        conversationId,
        draftsByConversationRef.current.get(conversationId) ?? "",
      );
    }
    const pending = draftSavePromisesRef.current.get(conversationId);
    if (pending) {
      return pending;
    }
    if (retryRefused && unsavedDraftsRef.current.has(conversationId)) {
      const rewind = activeRewind(conversationRewindsRef.current, conversationId, messages);
      try {
        return await persistConversationDraft(
          conversationId,
          (rewind ? rewind.restoreDraft : draftsByConversationRef.current.get(conversationId)) ?? "",
        );
      } catch {
        // Storage can refuse a draft that is too long and still accept the message.
      }
    }
    return (
      conversationsRef.current.find(
        (conversation) => conversation.id === conversationId,
      ) ?? null
    );
  }

  /** Storage clears the saved draft when it gets a message. Text typed after Send is saved again. */
  function saveDraftAfterMessage(conversationId: string) {
    if (!draftClearsRef.current.delete(conversationId)) return;
    const newerText = draftsByConversationRef.current.get(conversationId);
    if (newerText) scheduleConversationDraftSave(conversationId, newerText);
  }

  function clearComposerDraftLocally(conversationId: string | null) {
    if (conversationId) {
      draftsByConversationRef.current.set(conversationId, "");
      draftAttachmentsByConversationRef.current.set(conversationId, []);
      if (unsavedDraftsRef.current.has(conversationId)) scheduleConversationDraftSave(conversationId, "");
    }
    if (currentConversationIdRef.current !== conversationId) {
      return;
    }
    draftRef.current = "";
    draftAttachmentsRef.current = [];
    setDraftState("");
    setDraftAttachmentsState([]);
    copyNewTurnInputs();
  }

  function restoreComposerDraftLocally(
    conversationId: string | null,
    value: string,
    attachments: ImageAttachment[],
  ) {
    if (conversationId) {
      draftsByConversationRef.current.set(conversationId, value);
      draftAttachmentsByConversationRef.current.set(conversationId, attachments);
    }
    if (currentConversationIdRef.current !== conversationId) {
      return;
    }
    draftRef.current = value;
    draftAttachmentsRef.current = attachments;
    setDraftState(value);
    setDraftAttachmentsState(attachments);
    copyNewTurnInputs();
  }

  // `guidedTask` is for prepareGuidedFirstTask: it creates the draft in the
  // same call that sets the "prepared" phase, before React renders it.
  function setDraft(
    next: SetStateAction<string>,
    options: { guidedTask?: boolean } = {},
  ) {
    const resolved =
      typeof next === "function" ? next(draftRef.current) : next;
    const startsEmpty = !draftRef.current.trim();
    draftRef.current = resolved;
    const conversationId = currentConversationIdRef.current;
    if (conversationId) {
      // Text that starts in a composer without a terminal is an ordinary draft.
      if (startsEmpty && !showProTerminalSurface) forgetReturnedMessage(conversationId);
      const transfer = heldQueueWriter.savingDraft.get(conversationId);
      if (transfer) {
        transfer.edited = true;
        if (!resolved.startsWith(transfer.submitted)) transfer.submitted = "";
      }
      draftsByConversationRef.current.set(conversationId, resolved);
      // Rewind is temporary. A restart should reopen the draft from before it.
      if (!activeRewind(conversationRewindsRef.current, conversationId, messages)) {
        scheduleConversationDraftSave(conversationId, resolved);
      }
    } else if (resolved.trim() && (options.guidedTask || !newTurnKeepsInput())) {
      createConversationDraft(resolved, options);
    } else {
      // The text kept after a failed save was cleared: nothing is left to
      // save, so the composer goes back to the launcher (#855).
      setDraftSaveFailed(false);
      const input = composerTurnRef.current?.input;
      if (input) input.typedWith = resolved.trim() ? newDraftSettings() : undefined;
      copyNewTurnInputs();
    }
    setDraftState(resolved);
  }

  function setDraftAttachments(next: SetStateAction<ImageAttachment[]>) {
    const resolved =
      typeof next === "function" ? next(draftAttachmentsRef.current) : next;
    draftAttachmentsRef.current = resolved;
    const conversationId = currentConversationIdRef.current;
    if (conversationId) {
      const transfer = heldQueueWriter.savingDraft.get(conversationId);
      if (transfer) transfer.edited = true;
      draftAttachmentsByConversationRef.current.set(conversationId, resolved);
    }
    setDraftAttachmentsState(resolved);
  }

  // The new conversation whose first reply is pending in the empty composer.
  // What the user adds there belongs to it, although it has no row yet.
  const composerTurnRef = useRef<PendingNewTurn | null>(null);

  function newTurnKeepsInput() {
    const input = composerTurnRef.current?.input;
    return input !== undefined && !input.ended && input.projectId === selectedProjectIdRef.current;
  }

  // Each pending input, until storage has all of its text.
  const newTurnInputsRef = useRef(new Set<NonNullable<PendingNewTurn["input"]>>());
  useState(() => {
    try {
      recoverWaitingDrafts(browserDraftStashStorage());
    } catch {
      // The copies stay in their scopes until the next start.
    }
  });

  /** Keeps a copy of the text that only memory has. A copy without text goes away. */
  function copyNewTurnInputs() {
    for (const input of newTurnInputsRef.current) {
      const typed = composerTurnRef.current?.input === input ? draftRef.current : "";
      const queued = queuedRef.current
        .filter((item) => item.conversationId === NEW_THREAD && input.queuedIds.has(item.id))
        .map((item) => item.editableText || item.text);
      const texts = [typed, input.left?.text ?? "", input.unsaved?.text ?? "", ...queued]
        .filter((text) => text.trim());
      try {
        writeDraftStash(browserDraftStashStorage(), input.copy, texts.map(newStashedDraft));
      } catch {
        // A full storage must not stop the user. The text is still in memory.
      }
      if (input.ended && texts.length === 0 && composerTurnRef.current?.input !== input) {
        newTurnInputsRef.current.delete(input);
      }
    }
  }

  function newStashedDraft(text: string) {
    return { id: window.crypto.randomUUID(), text, mentions: mentionPathsInText(text), stashedAt: Date.now() };
  }

  /** Typed text stays with its conversation when the user chooses another project. */
  function projectChoiceStartsConversation() {
    return currentConversationIdRef.current !== null ||
      Boolean(composerTurnRef.current?.input?.typedWith && draftRef.current.trim());
  }

  /** The user opens another view. The input waits for the row of its conversation. */
  function leaveNewTurnComposer() {
    const turn = composerTurnRef.current;
    composerTurnRef.current = null;
    if (!turn?.input) return;
    const [text, attachments] = [draftRef.current, draftAttachmentsRef.current];
    parkNewTurnInput(turn, text, attachments);
    restoreComposerDraftLocally(null, "", []);
  }

  function parkNewTurnInput(turn: PendingNewTurn, text: string, attachments: ImageAttachment[]) {
    if (!turn.input) return;
    const references = `turn:${window.crypto.randomUUID()}`;
    moveReferences(referenceScope(null, turn.input.projectId), references);
    turn.input.left = { text, attachments, references };
    giveNewTurnInput(turn);
  }

  function giveNewTurnInput({ conversationId, input }: PendingNewTurn) {
    if (!input?.left || (!conversationId && !input.ended)) return;
    const { text, attachments, references } = input.left;
    input.left = undefined;
    moveReferences(references, referenceScope(conversationId, input.projectId));
    if (conversationId) {
      if (text || attachments.length > 0) {
        input.unsaved = { conversationId, text };
        restoreComposerDraftLocally(conversationId, text, attachments);
        scheduleConversationDraftSave(conversationId, text);
      }
    } else if (text.trim()) {
      // The turn ended without a conversation. The stash of the project cannot hold images.
      if (attachments.length > 0 && input.typedWith) {
        keepNewTurnDraft(input, input.typedWith, text, attachments);
      } else {
        stashNewTurnText(input, text);
      }
    }
    copyNewTurnInputs();
  }

  function stashNewTurnText(input: NonNullable<PendingNewTurn["input"]>, text: string) {
    const storage = browserDraftStashStorage();
    const scope = referenceScope(null, input.projectId);
    writeDraftStash(storage, scope, [newStashedDraft(text), ...readDraftStash(storage, scope)]);
  }

  /** Makes a draft conversation, and the view on screen does not change. */
  function keepNewTurnDraft(
    input: NonNullable<PendingNewTurn["input"]>,
    settings: NewDraftSettings,
    text: string,
    attachments: ImageAttachment[],
  ) {
    const conversationId = window.crypto.randomUUID();
    const [composer, draft] = [null, conversationId].map((id) => referenceScope(id, input.projectId));
    moveReferences(composer, draft);
    draftsByConversationRef.current.set(conversationId, text);
    draftAttachmentsByConversationRef.current.set(conversationId, attachments);
    rememberDraftSettings(conversationId, settings);
    input.unsaved = { conversationId, text };
    const operation = ipc.storage.createConversationDraft({ conversationId, draft: text, ...settings.row });
    void trackDraftSave(conversationId, operation);
    void operation.then((summary) => {
      if (summary && featureFlagStore.getSnapshot().workspaceTabs) {
        void openConversation(conversationId, { summary, load: false, activate: false });
      }
    }, () => {
      moveReferences(draft, composer);
      removeDraftConversation(conversationId);
      stashNewTurnText(input, text);
      input.unsaved = undefined;
      copyNewTurnInputs();
    });
  }

  /** Nothing sends these messages, and the new-conversation view that shows them is closed. */
  function moveNewTurnQueue({ conversationId, input }: PendingNewTurn) {
    if (!conversationId || !input || currentConversationIdRef.current === null ||
        deletedConversationIdsRef.current.has(conversationId)) return;
    const moves = (item: QueuedMessage) => item.conversationId === NEW_THREAD &&
      input.queuedIds.has(item.id) && item.pinnedProjectId === input.projectId;
    if (!queuedRef.current.some(moves)) return;
    setQueueHeld(conversationId, true);
    replaceQueuedMessages(queuedRef.current.map((item) => moves(item)
      ? { ...item, conversationId, pinnedWorkspaceId: null, pinnedApprovalPolicy: undefined, pinnedWorkflowMode: undefined }
      : item));
  }

  // The conversation whose draft the composer holds. With workspace tabs
  // the current conversation can change before the composer switches.
  const composerDraftOwnerRef = useRef<string | null>(null);
  function switchComposerDraft(
    conversationId: string | null,
    carryNewConversationDraft = false,
  ) {
    const carriedInput = carryNewConversationDraft ? composerTurnRef.current?.input : undefined;
    if (!carryNewConversationDraft) leaveNewTurnComposer();
    composerTurnRef.current = null;
    const previousConversationId = featureFlagStore.getSnapshot().workspaceTabs
      ? composerDraftOwnerRef.current
      : currentConversationIdRef.current;
    composerDraftOwnerRef.current = conversationId;
    if (previousConversationId === conversationId) {
      return;
    }
    if (previousConversationId) {
      draftsByConversationRef.current.set(
        previousConversationId,
        draftRef.current,
      );
      draftAttachmentsByConversationRef.current.set(
        previousConversationId,
        draftAttachmentsRef.current,
      );
    }
    const nextDraft = conversationId
      ? previousConversationId === null && carryNewConversationDraft
        ? draftRef.current
        : (draftsByConversationRef.current.get(conversationId) ??
          conversationsRef.current.find(
            (conversation) => conversation.id === conversationId,
          )?.draft ??
          "")
      : "";
    const nextAttachments = conversationId
      ? previousConversationId === null && carryNewConversationDraft
        ? draftAttachmentsRef.current
        : (draftAttachmentsByConversationRef.current.get(conversationId) ?? [])
      : [];
    if (conversationId && previousConversationId === null && carryNewConversationDraft) {
      const projectId = carriedInput ? carriedInput.projectId : selectedProjectIdRef.current;
      moveReferences(referenceScope(null, projectId), referenceScope(conversationId, projectId));
    }
    if (conversationId && carryNewConversationDraft) {
      draftsByConversationRef.current.set(conversationId, nextDraft);
      draftAttachmentsByConversationRef.current.set(
        conversationId,
        nextAttachments,
      );
      // Until now, only the composer had the text.
      if (carriedInput && nextDraft) {
        carriedInput.unsaved = { conversationId, text: nextDraft };
        scheduleConversationDraftSave(conversationId, nextDraft);
      }
    }
    if (conversationId && !draftsByConversationRef.current.has(conversationId)) {
      draftsByConversationRef.current.set(conversationId, nextDraft);
    }
    draftRef.current = nextDraft;
    draftAttachmentsRef.current = nextAttachments;
    setDraftState(nextDraft);
    setDraftAttachmentsState(nextAttachments);
    copyNewTurnInputs();
  }

  function beginNavigation() {
    navigationGenerationRef.current += 1;
    return navigationGenerationRef.current;
  }

  function navigationIsCurrent(generation: number) {
    return navigationGenerationRef.current === generation;
  }

  // The one writer of navigation. The ref changes at once, so code that runs
  // before the next render reads the new conversation.
  function navigate(next: Navigation, preserveChatVisit = false) {
    updateChatVisit(chatViewKey(next, workspaceTabsStore.getSnapshot()), preserveChatVisit);
    navigationRef.current = next;
    currentConversationIdRef.current = navigationConversationId(
      next,
      workspaceTabsStore.getSnapshot(),
    );
    setNavigation((current) => (sameNavigation(current, next) ? current : next));
    writeStoredNavigation(next, browserStorage());
  }

  // The one entry point that shows a conversation. It loads the messages and
  // shows the conversation in the same render as its messages. With
  // workspace tabs, it opens the tab of the conversation (an explicit
  // intent) and shows it at once. The messages load behind it.
  async function openConversation(
    conversationId: string,
    options: OpenConversationOptions = {},
  ) {
    if (featureFlagStore.getSnapshot().workspaceTabs) {
      return openConversationTab(conversationId, options);
    }
    if (options.activate === false) return null;
    const show = () => navigate(legacyNavigation(conversationId), options.preserveChatVisit);
    if (options.load === false) {
      show();
      return null;
    }
    return loadMessages(conversationId, {
      navigationGeneration: options.navigationGeneration,
      onApplied: show,
    });
  }

  // The tab facts of the store. A conversation that the caller just created
  // can be missing from the list, so its summary stays until the list has it.
  const pendingTabSummariesRef = useRef(new Map<string, ConversationSummary>());
  const workspaceOverviewRef = useRef<WorkspaceOverview[] | null>(null);
  function currentTabFacts(extra?: ConversationSummary) {
    if (extra) pendingTabSummariesRef.current.set(extra.id, extra);
    const listed = conversationsRef.current;
    const listedIds = new Set(listed.map((conversation) => conversation.id));
    for (const id of [...pendingTabSummariesRef.current.keys()]) {
      if (listedIds.has(id) && id !== extra?.id) pendingTabSummariesRef.current.delete(id);
    }
    const merged = [
      ...listed.filter((conversation) => conversation.id !== extra?.id),
      ...[...pendingTabSummariesRef.current.values()].filter(
        (conversation) => !listedIds.has(conversation.id) || conversation.id === extra?.id,
      ),
    ];
    return tabFacts({
      conversations: initialConversationsLoadedRef.current ? merged : null,
      workspaces: workspaceOverviewRef.current,
    });
  }

  function syncTabFacts(extra?: ConversationSummary) {
    workspaceTabsStore.setFacts(currentTabFacts(extra));
  }

  // The workspace for a new task: the strip on screen, else the selected
  // workspace, else the primary workspace of the selected project.
  function composingWorkspaceId(projectId = selectedProjectIdRef.current) {
    const nav = navigationRef.current;
    if (nav.kind === "workspace" && nav.workspaceId) {
      const facts = workspaceTabsStore.getSnapshot().facts;
      const workspace = facts.workspaces.get(nav.workspaceId);
      if (!workspace || workspace.projectId === projectId) return nav.workspaceId;
    }
    if (projectId === null) return null;
    const selected = selectedWorkspaceIdRef.current;
    const facts = workspaceTabsStore.getSnapshot().facts;
    if (selected && facts.workspaces.get(selected)?.projectId === projectId) return selected;
    return `primary-${projectId}`;
  }

  // The new-task composer: no conversation is current. With workspace tabs
  // this is the draft tab of a strip, or the loose view without a project.
  function startComposing(projectId: number | null = selectedProjectIdRef.current) {
    if (!featureFlagStore.getSnapshot().workspaceTabs) {
      navigate(legacyNavigation(null));
      return;
    }
    const workspaceId = composingWorkspaceId(projectId);
    markMessagesConversation(null);
    navigate(workspaceId ? workspaceNavigation(workspaceId, true) : looseNavigation(null));
  }

  // The scope of the conversation panel in the mount registry.
  function conversationPanelScope(conversationId: string) {
    return terminalPanelStorageKey({ conversationId, workspaceId: null, projectId: null });
  }

  // The scope of a tab body panel in the mount registry.
  function tabPanelScope(key: TabKey) {
    const parsed = parseTabKey(key);
    return parsed?.kind === "shell"
      ? terminalPanelStorageKey({
          conversationId: null,
          shellTabId: parsed.id,
          workspaceId: null,
          projectId: null,
        })
      : conversationPanelScope(parsed?.id ?? "");
  }

  // The tab whose body shows now: the visible tab of the strip, else the
  // conversation of the loose view.
  function shownTabKey(): TabKey | null {
    const visible = navigationTabKey(navigationRef.current, workspaceTabsStore.getSnapshot());
    if (visible) return visible;
    const conversationId = currentConversationIdRef.current;
    return conversationId ? conversationTabKey(conversationId) : null;
  }

  function shellTabsEnabled() {
    const flags = featureFlagStore.getSnapshot();
    return flags.workspaceTabs && flags.shellTabs;
  }

  // Focus goes where the user expects after a tab change: the active pane
  // of a terminal tab, else the composer. The panel can mount a few frames
  // later, so the request retries for a short time.
  const tabFocusRequestRef = useRef(0);
  function focusVisibleTab() {
    const request = ++tabFocusRequestRef.current;
    let attempts = 0;
    const attempt = () => {
      if (request !== tabFocusRequestRef.current) return;
      // A menu, a dialog or a tab rename that the user opened since the
      // request keeps the focus.
      if (
        document.activeElement?.closest(
          '[role="menu"], [role="dialog"], [data-tab-rename-input="true"]',
        )
      ) {
        return;
      }
      const key = shownTabKey();
      const handle = key ? terminalPanelRegistry.request(tabPanelScope(key)) : null;
      const body = key
        ? document.querySelector<HTMLElement>(
            `[data-workspace-tab-body="${CSS.escape(key)}"]`,
          )
        : null;
      if (body && body.dataset.active === "true") {
        if (handle?.focusActivePane()) return;
      } else if (!body) {
        setComposerFocusSignal((current) => current + 1);
        return;
      }
      attempts += 1;
      if (attempts < 90) window.requestAnimationFrame(attempt);
    };
    window.requestAnimationFrame(attempt);
  }

  // A workspace row or chip: show the strip and its active tab. It writes
  // no tab row.
  function showWorkspace(workspaceId: string) {
    const snapshot = workspaceTabsStore.getSnapshot();
    const view = stripView(snapshot.tabs, snapshot.facts, workspaceId);
    const parsed = parseTabKey(view.activeKey);
    const target = parsed?.kind === "conversation" ? parsed.id : null;
    setDotOpen(false);
    switchComposerDraft(target);
    navigate(workspaceNavigation(workspaceId));
    if (!target) {
      markMessagesConversation(null);
      setMessages([]);
    } else if (messagesConversationIdRef.current !== target) {
      void loadMessages(target, { navigationGeneration: beginNavigation() });
    }
    focusVisibleTab();
  }

  // A strip tab click, a number chord or a cycle: show that tab.
  function activateWorkspaceTab(key: TabKey) {
    const parsed = parseTabKey(key);
    if (parsed?.kind === "shell") {
      if (!shellTabsEnabled()) return;
      for (const terminal of terminalSessionsRef.current) {
        if (terminal.shellTabId === parsed.id) terminalActivityStore.markViewed(terminal.id);
      }
      const snapshot = workspaceTabsStore.getSnapshot();
      const row = snapshot.tabs.rows[key];
      const home = row ? homeWorkspaceId(row, snapshot.facts) : null;
      if (!home) return;
      workspaceTabsStore.activate(key);
      showShellTab(home);
      return;
    }
    if (parsed?.kind !== "conversation") return;
    for (const terminal of terminalSessionsRef.current) {
      if (terminal.conversationId === parsed.id) terminalActivityStore.markViewed(terminal.id);
    }
    void openConversation(parsed.id);
  }

  // Shows the active tab of a strip after a shell tab became active. A
  // shell tab has no conversation, so the chat surface and the composer
  // hide.
  function showShellTab(workspaceId: string) {
    setDotOpen(false);
    switchComposerDraft(null);
    markMessagesConversation(null);
    setMessages([]);
    navigate(workspaceNavigation(workspaceId));
    focusVisibleTab();
  }

  // The first shell of a new shell tab, and the command that a Run action
  // types into it. The panel opens the shell when it mounts.
  const firstShellRequestsRef = useRef(new Map<TabKey, { input: string | null }>());

  // Cmd+T, Ctrl+Shift+T and "+" > New Terminal: a shell tab after the
  // visible tab. A Run action names the tab and types its command.
  function openShellTab(
    options: { title?: string | null; input?: string | null } = {},
  ): TabKey | null {
    if (!shellTabsEnabled()) return null;
    const nav = navigationRef.current;
    if (nav.kind !== "workspace") return null;
    const key = shellTabKey(window.crypto.randomUUID());
    const view = visibleStrip();
    firstShellRequestsRef.current.set(key, { input: options.input ?? null });
    const outcome = workspaceTabsStore.open({
      key,
      shellWorkspaceId: nav.workspaceId,
      afterKey: nav.composing ? null : (view?.activeKey ?? null),
      title: options.title ?? null,
    });
    if (!outcome.queued) {
      firstShellRequestsRef.current.delete(key);
      setTabCloseError(t("The terminal tab could not open."));
      return null;
    }
    setTabCloseError(null);
    showShellTab(nav.workspaceId);
    return key;
  }

  // Moves a terminal without an owner into a new shell tab of a workspace
  // (ADR 0010 "Open in tab", ADR 0020 adoption). The tab never becomes
  // active here. It exists only after Rust accepted the owner, so its panel
  // lists the terminal. A failure removes the empty tab and throws.
  async function moveTerminalIntoShellTab(sessionId: string, workspaceId: string) {
    const terminal = terminalSessionsRef.current.find((item) => item.id === sessionId);
    if (!terminal) throw new Error(t("The terminal tab could not open."));
    const shellTabId = window.crypto.randomUUID();
    const key = shellTabKey(shellTabId);
    const outcome = workspaceTabsStore.open({
      key,
      shellWorkspaceId: workspaceId,
      title: terminal.title?.trim() || null,
      activate: false,
    });
    if (!outcome.queued) throw new Error(t("The terminal tab could not open."));
    await workspaceTabsStore.whenIdle();
    try {
      if (!workspaceTabsStore.getSnapshot().tabs.rows[key]) {
        throw new Error(t("The terminal tab could not open."));
      }
      await ipc.terminal.setShellTab({ sessionId, shellTabId });
    } catch (error) {
      if (workspaceTabsStore.getSnapshot().tabs.rows[key]) workspaceTabsStore.close(key);
      throw error;
    }
    await refreshTerminalSessions().catch(() => undefined);
    return key;
  }

  // "Open in tab" of a terminal row in the Chats area (ADR 0020): the tab
  // goes to the workspace that holds the terminal folder, else to the
  // strip on screen, and it shows at once.
  async function openShellInTab(sessionId: string) {
    if (!shellTabsEnabled()) return;
    // An adoption step of this terminal runs now. Its tab shows when it
    // ends, and no second move starts.
    const running = adoptionStepsRef.current.get(sessionId);
    if (running) {
      const key = await running;
      const row = key ? workspaceTabsStore.getSnapshot().tabs.rows[key] : null;
      if (key && row?.shellWorkspaceId) {
        setTabCloseError(null);
        workspaceTabsStore.activate(key);
        showShellTab(row.shellWorkspaceId);
        return;
      }
    }
    const terminal = terminalSessionsRef.current.find((item) => item.id === sessionId);
    if (!terminal) return;
    const nav = navigationRef.current;
    const workspaceId =
      adoptionWorkspace(terminal, workspaceOverviewRef.current ?? [])?.id ??
      (nav.kind === "workspace" ? nav.workspaceId : null);
    if (!workspaceId) {
      setTabCloseError(t("Open a project before you open a terminal tab."));
      return;
    }
    // A manual move counts as the adoption of the terminal.
    rememberAdoption({ terminals: [sessionId] });
    let key: TabKey;
    try {
      key = await moveTerminalIntoShellTab(sessionId, workspaceId);
    } catch (error) {
      setTabCloseError(errorMessage(error));
      return;
    }
    setTabCloseError(null);
    workspaceTabsStore.activate(key);
    showShellTab(workspaceId);
  }

  // Terminal adoption (ADR 0020). Each live terminal and each live agent
  // conversation without a tab gets one, at most once per viewer. The
  // decisions live in terminalAdoption.ts. A new tab never becomes active.
  const adoptionMemoryRef = useRef<AdoptionMemory | null>(null);
  function rememberAdoption(ids: { terminals?: string[]; conversations?: string[] }) {
    const current = (adoptionMemoryRef.current ??= readAdoptionMemory(browserStorage()));
    const next = withAdopted(current, ids);
    if (next === current) return;
    adoptionMemoryRef.current = next;
    writeAdoptionMemory(next, browserStorage());
  }
  const adoptionPendingRef = useRef(new Set<string>());
  // Terminals whose folder has no adoptable git root. They stay in the
  // Chats area until the next start.
  const adoptionUnresolvableRef = useRef(new Set<string>());
  // The adoptable git roots that Rust gave in this run. A known root skips
  // a second git call.
  const adoptionRootsRef = useRef(new Map<string, string>());
  // The steps that run now, by terminal or conversation id. A manual
  // "Open in tab" waits for the step of its terminal.
  const adoptionStepsRef = useRef(new Map<string, Promise<TabKey | null>>());
  const adoptionRunningRef = useRef(false);
  const adoptionAgainRef = useRef(false);
  const adoptionInputRef = useRef<{
    terminals: TerminalSession[];
    workspaces: WorkspaceOverview[];
    shellTabs: boolean;
    conversationHomes: Map<string, string | null>;
    liveConversationIds: ReadonlySet<string>;
    tabbedConversationIds: Set<string>;
    paused: boolean;
  } | null>(null);

  // The visible workspace while its strip has no tab. Its first tab would
  // replace the launcher or the composer, so adoption waits there.
  function adoptionWaitWorkspaceId() {
    const nav = navigationRef.current;
    if (nav.kind !== "workspace" || nav.composing) return null;
    return (visibleStrip()?.keys.length ?? 0) === 0 ? nav.workspaceId : null;
  }

  async function runTerminalAdoption() {
    if (adoptionRunningRef.current) {
      adoptionAgainRef.current = true;
      return;
    }
    adoptionRunningRef.current = true;
    try {
      do {
        adoptionAgainRef.current = false;
        const input = adoptionInputRef.current;
        if (!input || input.paused) break;
        const steps = adoptionPlan({
          ...input,
          memory: (adoptionMemoryRef.current ??= readAdoptionMemory(browserStorage())),
          pending: adoptionPendingRef.current,
          unresolvable: adoptionUnresolvableRef.current,
          resolvedRoots: adoptionRootsRef.current,
          waitWorkspaceId: adoptionWaitWorkspaceId(),
        });
        for (const step of steps) {
          if (!adoptionInputRef.current || adoptionInputRef.current.paused) break;
          const id = step.kind === "conversation" ? step.conversationId : step.sessionId;
          const run = runAdoptionStep(step);
          adoptionStepsRef.current.set(id, run);
          try {
            await run;
          } finally {
            adoptionStepsRef.current.delete(id);
          }
        }
      } while (adoptionAgainRef.current);
    } finally {
      adoptionRunningRef.current = false;
    }
  }

  // Runs one adoption step. It gives the key of the new shell tab, if any.
  async function runAdoptionStep(step: AdoptionStep): Promise<TabKey | null> {
    const id = step.kind === "conversation" ? step.conversationId : step.sessionId;
    const pending = adoptionPendingRef.current;
    // The plan can be older than a manual "Open in tab" of the same id.
    const memory = (adoptionMemoryRef.current ??= readAdoptionMemory(browserStorage()));
    const handled = step.kind === "conversation" ? memory.conversations : memory.terminals;
    if (handled.includes(id)) return null;
    pending.add(id);
    try {
      if (step.kind === "conversation") {
        if (step.workspaceId === adoptionWaitWorkspaceId()) return null;
        rememberAdoption({ conversations: [id] });
        workspaceTabsStore.open({ key: conversationTabKey(id), activate: false });
        await workspaceTabsStore.whenIdle();
        return null;
      }
      let workspaceId = step.kind === "shell" ? step.workspaceId : null;
      if (step.kind === "resolve") {
        // Rust refuses the home root, the app data and the temporary
        // folders. Without a root, the terminal stays in the Chats area.
        const root =
          adoptionRootsRef.current.get(id) ??
          (await ipc.project.adoptionRoot({ path: step.cwd }).catch(() => null));
        if (!root) {
          adoptionUnresolvableRef.current.add(id);
          return null;
        }
        adoptionRootsRef.current.set(id, root);
        workspaceId =
          workspaceForAdoptionRoot(root, workspaceOverviewRef.current ?? [])?.id ?? null;
        if (!workspaceId) {
          // The repository becomes a project. The selection stays.
          rememberAdoption({ terminals: [id] });
          const project = await ipc.project.addLocal({ path: root });
          await loadProjects();
          await refreshWorkspaceOverview();
          workspaceId = primaryWorkspaceId(project.id);
        }
      }
      if (!workspaceId || workspaceId === adoptionWaitWorkspaceId()) return null;
      rememberAdoption({ terminals: [id] });
      return await moveTerminalIntoShellTab(id, workspaceId);
    } catch (error) {
      adoptionUnresolvableRef.current.add(id);
      console.warn("Terminal adoption failed", error);
      return null;
    } finally {
      pending.delete(id);
    }
  }

  // The first shell of a new shell tab runs. A Run action types its command.
  function handleFirstShellOpened(key: TabKey, session: TerminalSession) {
    const request = firstShellRequestsRef.current.get(key);
    firstShellRequestsRef.current.delete(key);
    if (request?.input) {
      void ipc.terminal
        .write({ sessionId: session.id, data: request.input })
        .catch((error) => setTabCloseError(errorMessage(error)));
    }
    void refreshTerminalSessions().catch(() => undefined);
  }

  // The live titles (OSC) of the active pane of each shell tab.
  const [shellLiveTitles, setShellLiveTitles] = useState<Record<string, string>>({});
  function noteShellLiveTitle(key: TabKey, title: string | null) {
    setShellLiveTitles((current) => {
      if ((current[key] ?? null) === title) return current;
      const next = { ...current };
      if (title) next[key] = title;
      else delete next[key];
      return next;
    });
  }

  // The display title of a shell tab row.
  function shellTabDisplayTitle(row: Pick<TabRow, "key" | "customTitle" | "defaultTitle">) {
    const title = shellTabTitle(row, shellLiveTitles[row.key]);
    return "title" in title
      ? title.title
      : t("Terminal {number}", { number: title.terminalNumber });
  }

  function visibleStrip() {
    const nav = navigationRef.current;
    if (nav.kind !== "workspace") return null;
    const snapshot = workspaceTabsStore.getSnapshot();
    return stripView(snapshot.tabs, snapshot.facts, nav.workspaceId);
  }

  function selectWorkspaceTabByNumber(digit: number) {
    const view = visibleStrip();
    if (!view || view.keys.length === 0) return;
    const key = digit === 9 ? view.keys[view.keys.length - 1] : view.keys[digit - 1];
    if (key) activateWorkspaceTab(key);
  }

  function cycleWorkspaceTab(offset: -1 | 1) {
    const view = visibleStrip();
    if (!view || view.keys.length === 0) return;
    const nav = navigationRef.current;
    const composing = nav.kind === "workspace" && nav.composing;
    const index = composing || !view.activeKey ? -1 : view.keys.indexOf(view.activeKey);
    const from = index < 0 ? (offset > 0 ? -1 : view.keys.length) : index;
    const key = view.keys[(from + offset + view.keys.length) % view.keys.length];
    if (key && (key !== view.activeKey || composing)) activateWorkspaceTab(key);
  }

  // Tabs whose close procedure runs. The strip dims them, and their bodies
  // stay mounted until their processes stopped (ADR 0010, T9).
  const [closingTabKeys, setClosingTabKeys] = useState<ReadonlySet<TabKey>>(
    () => new Set(),
  );
  const [tabCloseError, setTabCloseError] = useState<string | null>(null);
  const [resumeIdNotice, setResumeIdNotice] = useState(false);
  // Agent sessions whose agy launch could not save its conversation id.
  const [resumeUncapturedSessions, setResumeUncapturedSessions] =
    useState<readonly NoticeSession[]>([]);

  // Stops the processes of an owner that has no mounted panel: the shells
  // of a hidden chat tab or shell tab, or every session before a delete.
  async function stopOwnedSessions(
    owns: (terminal: TerminalSession) => boolean,
  ) {
    const terminals = await ipc.terminal.list();
    const owned = terminals.filter(
      (terminal) => owns(terminal) && terminal.status === "running",
    );
    await Promise.all(
      owned.map((terminal) =>
        stopTerminalSessionForTabClose(terminal, {
          killAgent: (sessionId) => agentSessionStore.kill(sessionId),
          closeTerminal: (sessionId) => ipc.terminal.close({ sessionId }),
          forgetTerminal: (sessionId) => ipc.terminal.forget({ sessionId }),
          forgetAgent: forgetAgentSession,
          refreshAgentSessions: () => agentSessionStore.refreshSessions(),
        }),
      ),
    );
    if (owned.length > 0) void refreshTerminalSessions().catch(() => undefined);
  }

  function stopConversationSessions(conversationId: string) {
    return stopOwnedSessions((terminal) => terminal.conversationId === conversationId);
  }

  // The busy probe answers for each running shell. A shell that it cannot
  // read stays unknown, and the prompt counts it as busy.
  async function withShellBusy(panes: TerminalPanelPaneFact[]): Promise<ClosePaneFact[]> {
    const shellIds = panes
      .filter((pane) => pane.kind === "shell" && pane.running)
      .map((pane) => pane.sessionId);
    if (shellIds.length === 0) return panes;
    const states = await ipc.terminal
      .foregroundBusy({ sessionIds: shellIds })
      .catch(() => []);
    const stateOf = new Map(states.map((probe) => [probe.sessionId, probe.state]));
    return panes.map((pane) => {
      if (pane.kind !== "shell") return pane;
      const state = stateOf.get(pane.sessionId);
      return {
        ...pane,
        shellBusy: state === "busy" ? true : state === "idle" ? false : null,
      };
    });
  }

  // The close procedure of one tab (ADR 0010, section 9.3): at most one
  // prompt, then every process stops, each agent parks its resume point,
  // and only then the tab leaves the strip. The next tab is the most
  // recent one, else the right neighbor, else the left one.
  // The sessions that a tab owns, and its panes for the close prompt. A
  // mounted panel reports its panes. A tab without a panel lists its
  // running sessions.
  function tabCloseFacts(key: TabKey) {
    const parsed = parseTabKey(key);
    const owns = (terminal: TerminalSession) =>
      parsed?.kind === "conversation"
        ? terminal.conversationId === parsed.id
        : !terminal.conversationId && terminal.shellTabId === parsed?.id;
    const handle = terminalPanelRegistry.request(tabPanelScope(key));
    const listed: TerminalPanelPaneFact[] = handle
      ? handle.panes()
      : terminalSessionsRef.current
          .filter((terminal) => owns(terminal) && terminal.status === "running")
          .map((terminal) => ({
            sessionId: terminal.id,
            kind: terminal.agentKind ? "agent" : "shell",
            running: true,
            status: terminal.agentKind
              ? (agentPaneViewFor(terminalActivityStore.getSnapshot(), terminal.id)?.status ??
                null)
              : null,
            shellBusy: null,
          }));
    return { owns, handle, listed };
  }

  // The lines of the close dialog: one line for each reason.
  function tabCloseReasonLines(reasons: { busyAgents: number; busyShells: number }) {
    return [
      reasons.busyAgents === 1
        ? t("1 agent is working.")
        : reasons.busyAgents > 1
          ? t("{count} agents are working.", { count: reasons.busyAgents })
          : null,
      reasons.busyShells > 0 ? t("A command is running.") : null,
    ].filter(Boolean);
  }

  async function closeWorkspaceTab(
    key: TabKey,
    options: { prompt?: boolean } = {},
  ): Promise<boolean> {
    const parsed = parseTabKey(key);
    if (!parsed || closingTabKeysRef.current.has(key)) return false;
    const { owns, handle, listed } = tabCloseFacts(key);
    const panes = options.prompt === false ? listed : await withShellBusy(listed);
    if (options.prompt !== false && tabCloseNeedsConfirm(panes)) {
      const reasons = tabCloseReasons(panes);
      const conversation =
        parsed.kind === "conversation"
          ? conversationsRef.current.find((item) => item.id === parsed.id)
          : undefined;
      const shellRow =
        parsed.kind === "shell" ? workspaceTabsStore.getSnapshot().tabs.rows[key] : undefined;
      const title = conversation
        ? conversationDisplayTitle(
            conversation,
            conversationNamingTitle(sidebarTerminalsRef.current, conversation.id),
          )
        : shellRow
          ? shellTabDisplayTitle(shellRow)
          : t("this tab");
      const lines = tabCloseReasonLines(reasons);
      const confirmed = await confirmDialog({
        title: t("Close {title}?", { title }),
        message: lines.join(" "),
        confirmLabel: t("Close tab"),
        danger: true,
      });
      if (!confirmed) return false;
    }
    closingTabKeysRef.current = new Set(closingTabKeysRef.current).add(key);
    setClosingTabKeys(closingTabKeysRef.current);
    setTabCloseError(null);
    try {
      // A shell tab has no agent to park.
      if (handle) await handle.closeAll({ park: parsed.kind === "conversation" });
      else await stopOwnedSessions(owns);
      if (parsed.kind === "conversation") {
        const conversation = conversationsRef.current.find((item) => item.id === parsed.id);
        if (conversation?.agentBackend === "acp_session" || conversation?.model === "acp") {
          const sessions = liveAcpSessions(await ipc.agent.sessionList(), parsed.id);
          await Promise.all(sessions.map(({ id }) => agentSessionStore.kill(id)));
        }
      }
    } catch (error) {
      setTabCloseError(t("The tab could not close: {error}", { error: errorMessage(error) }));
      return false;
    } finally {
      const next = new Set(closingTabKeysRef.current);
      next.delete(key);
      closingTabKeysRef.current = next;
      setClosingTabKeys(next);
    }
    // The sidebar and the tree read these lists. They must not keep a
    // stopped process as running.
    void refreshTerminalSessions().catch(() => undefined);
    void agentSessionStore.refreshSessions().catch(() => undefined);
    const snapshot = workspaceTabsStore.getSnapshot();
    const row = snapshot.tabs.rows[key];
    const home = row ? homeWorkspaceId(row, snapshot.facts) : null;
    const view = home ? stripView(snapshot.tabs, snapshot.facts, home) : null;
    const wasVisible = shownTabKey() === key;
    const successor = view && view.activeKey === key ? closeSuccessor(view, key) : null;
    // Shift+Cmd+T can open the tab again (memory only, 20 entries).
    if (home && row) {
      const index = Math.max(0, view?.keys.indexOf(key) ?? 0);
      rememberClosedTab(
        parsed.kind === "conversation"
          ? { kind: "conversation", key, conversationId: parsed.id, workspaceId: home, index }
          : { kind: "shell", key, workspaceId: home, title: row.customTitle, index },
      );
    }
    workspaceTabsStore.close(key);
    firstShellRequestsRef.current.delete(key);
    // A closed tab does not come back by itself (ADR 0020).
    if (parsed.kind === "conversation") rememberAdoption({ conversations: [parsed.id] });
    if (wasVisible) {
      const parsedSuccessor = parseTabKey(successor);
      if (parsedSuccessor?.kind === "conversation") {
        void openConversation(parsedSuccessor.id);
      } else if (parsedSuccessor?.kind === "shell" && home) {
        showShellTab(home);
      } else if (home) {
        switchComposerDraft(null);
        markMessagesConversation(null);
        setMessages([]);
        // An empty strip shows the launcher (ADR 0020).
        navigate(workspaceNavigation(home));
        focusVisibleTab();
      }
    }
    return true;
  }
  const closingTabKeysRef = useRef<ReadonlySet<TabKey>>(new Set());
  const [headerMeterSlot, setHeaderMeterSlot] = useState<HTMLElement | null>(null);

  // "Close other tabs" and the side closes of the tab menu: one prompt for
  // the whole set, only when a pane is busy. The kept tab shows first, so
  // the closes do not move the view through other tabs.
  async function closeWorkspaceTabSet(keys: TabKey[], keep: TabKey) {
    const targets = keys.filter((key) => !closingTabKeysRef.current.has(key));
    if (targets.length === 0) return;
    const facts = await Promise.all(
      targets.map((key) => withShellBusy(tabCloseFacts(key).listed)),
    );
    if (bulkCloseConfirm(facts).confirm) {
      const reasons = facts.map(tabCloseReasons).reduce(
        (total, item) => ({
          busyAgents: total.busyAgents + item.busyAgents,
          busyShells: total.busyShells + item.busyShells,
        }),
        { busyAgents: 0, busyShells: 0 },
      );
      const confirmed = await confirmDialog({
        title: t("Close {count} tabs?", { count: targets.length }),
        message: tabCloseReasonLines(reasons).join(" "),
        confirmLabel: t("Close tabs"),
        danger: true,
      });
      if (!confirmed) return;
    }
    const shown = shownTabKey();
    if (shown && targets.includes(shown)) activateWorkspaceTab(keep);
    for (const key of targets) await closeWorkspaceTab(key, { prompt: false });
  }

  // The closed-tab stack of Shift+Cmd+T (memory only).
  const [closedTabs, setClosedTabs] = useState<ClosedTabEntry[]>([]);
  const closedTabsRef = useRef<ClosedTabEntry[]>([]);
  function rememberClosedTab(entry: ClosedTabEntry) {
    closedTabsRef.current = pushClosedTab(closedTabsRef.current, entry);
    setClosedTabs(closedTabsRef.current);
  }

  function canReopenClosedTab(entry: ClosedTabEntry) {
    const snapshot = workspaceTabsStore.getSnapshot();
    if (snapshot.tabs.rows[entry.key] || !snapshot.facts.complete) return false;
    if (entry.kind === "shell") {
      return shellTabsEnabled() && snapshot.facts.workspaces.has(entry.workspaceId);
    }
    const conversation = snapshot.facts.conversations.get(entry.conversationId);
    return Boolean(
      conversation &&
        conversationHome(conversation, snapshot.facts.workspaces) === entry.workspaceId,
    );
  }

  // Shift+Cmd+T and "+" > Reopen closed tab: the newest closed tab of the
  // visible workspace comes back at its old place. A conversation resumes
  // its parked panes. A shell tab gets a new shell.
  function reopenClosedTab() {
    const nav = navigationRef.current;
    if (nav.kind !== "workspace") return;
    const taken = takeClosedTab(closedTabsRef.current, nav.workspaceId, canReopenClosedTab);
    closedTabsRef.current = taken.stack;
    setClosedTabs(taken.stack);
    const entry = taken.entry;
    if (!entry) return;
    let reopenedKey: TabKey | null = null;
    if (entry.kind === "conversation") {
      void openConversation(entry.conversationId);
      reopenedKey = entry.key;
    } else {
      reopenedKey = openShellTab({ title: entry.title });
    }
    if (reopenedKey) workspaceTabsStore.move(reopenedKey, entry.index);
  }

  // Cmd+R and the tab menu: the inline rename of the visible tab.
  const [tabRenameRequest, setTabRenameRequest] = useState<{
    key: string;
    nonce: number;
  } | null>(null);
  function requestVisibleTabRename() {
    const key = navigationTabKey(navigationRef.current, workspaceTabsStore.getSnapshot());
    if (!key) return;
    setTabRenameRequest((current) => ({ key, nonce: (current?.nonce ?? 0) + 1 }));
  }

  // A rename from the strip. A shell tab keeps its own title; an empty
  // title restores the default. A conversation tab renames the
  // conversation; an empty title changes nothing.
  function renameWorkspaceTab(key: TabKey, title: string) {
    const parsed = parseTabKey(key);
    if (parsed?.kind === "shell") {
      if (shellTabsEnabled()) workspaceTabsStore.renameShell(key, title || null);
      return;
    }
    if (parsed?.kind !== "conversation" || !title.trim()) return;
    void ipc.storage
      .setConversationTitle({ conversationId: parsed.id, title: title.trim() })
      .then((summary) => {
        upsertConversationSummary(summary);
        return loadConversations();
      })
      .catch((error) => setTabCloseError(errorMessage(error)));
  }

  // "Split terminal right" and "Split terminal down" of the tab menu. A
  // hidden tab shows first; its panel can mount a few frames later.
  function splitWorkspaceTab(key: TabKey, direction: "vertical" | "horizontal") {
    if (shownTabKey() !== key) activateWorkspaceTab(key);
    let attempts = 0;
    const attempt = () => {
      const handle = terminalPanelRegistry.request(tabPanelScope(key));
      if (handle?.splitActivePane(direction)) return;
      attempts += 1;
      if (attempts < 180) window.requestAnimationFrame(attempt);
    };
    attempt();
  }

  // "Copy path" of the tab menu: the root of the workspace of the tab.
  function copyWorkspaceTabPath(key: TabKey) {
    const snapshot = workspaceTabsStore.getSnapshot();
    const row = snapshot.tabs.rows[key];
    const home = row ? homeWorkspaceId(row, snapshot.facts) : null;
    const path = workspaceOverviewRef.current?.find((item) => item.id === home)?.rootPath;
    if (!path) return;
    void copyText(path).then((copied) => {
      if (!copied) setTabCloseError(t("The path could not be copied."));
    });
  }

  function handleTabMenu(
    key: TabKey,
    action: Exclude<WorkspaceTabMenuAction, "rename">,
    shownKeys: readonly TabKey[],
  ) {
    const index = shownKeys.indexOf(key);
    if (action === "close") void closeWorkspaceTab(key);
    else if (action === "close-others") {
      void closeWorkspaceTabSet(shownKeys.filter((item) => item !== key), key);
    } else if (action === "close-right") {
      void closeWorkspaceTabSet(shownKeys.slice(index + 1), key);
    } else if (action === "close-left") {
      void closeWorkspaceTabSet(shownKeys.slice(0, Math.max(0, index)), key);
    } else if (action === "split-right") splitWorkspaceTab(key, "vertical");
    else if (action === "split-down") splitWorkspaceTab(key, "horizontal");
    else if (action === "copy-path") copyWorkspaceTabPath(key);
  }

  // Where Cmd+W starts: the focused pane of a tab body or of the bottom
  // panel, else no pane.
  function closeChainFocus(): CloseChainFocus {
    const active = document.activeElement;
    const sessionId = active?.closest<HTMLElement>("[data-terminal-session-id]")?.dataset
      .terminalSessionId;
    const scope = active?.closest<HTMLElement>("[data-terminal-scope]")?.dataset.terminalScope;
    if (!sessionId || !scope) return { kind: "elsewhere" };
    const paneCount = terminalPanelRegistry.request(scope)?.panes().length ?? 1;
    const tabKey = active?.closest<HTMLElement>("[data-workspace-tab-body]")?.dataset
      .workspaceTabBody;
    return tabKey
      ? { kind: "tab-pane", tabKey, sessionId, paneCount }
      : { kind: "bottom-pane", scope, sessionId, paneCount };
  }

  // Cmd+W and Ctrl+Shift+W (ADR 0010, section 9.4): the focused pane, else
  // the tab. With nothing to close, the window hides, as before.
  async function runCloseChain() {
    const nav = navigationRef.current;
    const visibleKey = navigationTabKey(nav, workspaceTabsStore.getSnapshot());
    const view = visibleStrip();
    const step = closeChainStep({
      shellTabs: shellTabsEnabled(),
      focus: closeChainFocus(),
      visibleTab: visibleKey
        ? {
            key: visibleKey,
            paneCount: terminalPanelRegistry.request(tabPanelScope(visibleKey))?.panes().length ?? 0,
          }
        : null,
      draftWithTabs: nav.kind === "workspace" && nav.composing && (view?.keys.length ?? 0) > 0,
    });
    if (step.type === "hide-window") {
      await ipc.app.hideMainWindow().catch((error) => console.error("Hide window failed", error));
    } else if (step.type === "close-tab") {
      await closeWorkspaceTab(step.tabKey as TabKey);
    } else if (step.type === "leave-draft") {
      if (view?.activeKey) activateWorkspaceTab(view.activeKey);
    } else if (step.scope === "tab") {
      await terminalPanelRegistry
        .request(tabPanelScope(step.tabKey as TabKey))
        ?.closePane(step.sessionId);
    } else {
      const handle = terminalPanelRegistry.request(step.panelScope);
      await handle?.closePane(step.sessionId);
      // The last pane of the bottom panel hides the panel.
      if (step.last && handle && handle.panes().length === 0) setTerminalOpen(false);
    }
  }

  // "+" > agent and Option+Cmd+T: a new agent conversation in this
  // workspace. The CLI starts at once in the workspace root, with no
  // initial prompt (Orca).
  async function startAgentTab(agentKind: AgentKind, resume?: ImportableSession) {
    if (agentKind === "acp") return startAgentChat(agentKind);
    const nav = navigationRef.current;
    const facts = workspaceTabsStore.getSnapshot().facts;
    const workspaceId = nav.kind === "workspace" ? nav.workspaceId : composingWorkspaceId();
    const workspace = workspaceId ? facts.workspaces.get(workspaceId) : undefined;
    const overview = workspaceOverviewRef.current?.find((item) => item.id === workspaceId);
    const project = projects.find((item) => item.id === workspace?.projectId);
    if (!workspaceId || !workspace || !project) {
      setTabCloseError(t("Open a project before you start an agent."));
      return;
    }
    const backend: AgentBackend | null =
      agentKind === "claude"
        ? "claude_session"
        : agentKind === "codex"
          ? "codex_session"
          : agentKind === "kimi"
            ? "kimi_session"
            : agentKind === "zai"
              ? "zai_session"
              : agentKind === "grok"
                ? "grok_session"
                : null;
    const modelInfo =
      (backend ? modelsRef.current.find((model) => model.agentBackend === backend) : undefined) ??
      modelsRef.current.find((model) => model.id === selectedModelRef.current);
    const model = modelInfo?.id ?? selectedModelRef.current;
    const agentModel = requestModelForChatModel(modelInfo, model);
    setTabCloseError(null);
    let conversationId: string | null = null;
    try {
      const snapshot = agentSessionStore.getSnapshot();
      const lane = await resolveTerminalSplitAgentLane(snapshot.laneOptions, agentKind, () =>
        agentSessionStore.refreshLaneOptions(),
      );
      let summary = await ipc.storage.setConversationGoal({
        conversationId: null,
        goal: null,
        model,
        projectId: project.id,
        workspaceId,
      });
      summary = await ipc.storage.setConversationMode({ conversationId: summary.id, mode: "agent" });
      if (backend) {
        summary = await ipc.storage.setConversationAgentBackend({
          conversationId: summary.id,
          agentBackend: backend,
          agentSessionModel: agentModel,
        });
      }
      const resumeTitle = resume?.title?.trim();
      if (resumeTitle) {
        summary = await ipc.storage.setConversationTitle({ conversationId: summary.id, title: resumeTitle });
      }
      conversationId = summary.id;
      upsertConversationSummary(summary);
      updateTerminalOpening(summary.id, { type: "start" });
      await openConversation(summary.id, { summary, load: false });
      setMessages([]);
      const reportChatError = captureChatError(summary.id);
      const created = await agentSessionStore.create({
        agentKind,
        lane,
        cwd: resume?.cwd ?? overview?.rootPath ?? agentLaunchCwd({ conversation: summary, project }),
        projectId: project.id,
        // Gemini and Antigravity have no conversation backend; they carry
        // the conversation model, and their adapter drops one it cannot run.
        ...agentSessionConversationTag(summary.id, summary.title, backend ? agentModel : model),
        mode: "terminal_embedded",
        cols: 100,
        rows: 24,
        permissionMode: approvalPolicyForConversation(summary),
        // An imported session resumes its own history and never starts a
        // fresh one in its place (#834).
        ...(resume
          ? {
              resumeCliSessionId: resume.cliSessionId,
              resumeMissing: "fail" as const,
              ...(resumeAccountId(resume, lane) ? { accountId: resumeAccountId(resume, lane) } : {}),
            }
          : {}),
      });
      setTerminalFocusSessionId(created.id);
      void watchTerminalOpening(created.id, summary.id, reportChatError);
      terminalFocusBridge.request(created.id);
      void loadConversations().catch(() => undefined);
    } catch (error) {
      const message = errorMessage(error);
      if (conversationId) updateTerminalOpening(conversationId, { type: "fail", message });
      setTabCloseError(message);
    }
  }

  // The workspace whose sessions "Import sessions" lists: the given one,
  // else the workspace on screen.
  function importSessionsTarget(workspaceId?: string | null) {
    const nav = navigationRef.current;
    const id = workspaceId ?? (nav.kind === "workspace" ? nav.workspaceId : composingWorkspaceId());
    const facts = workspaceTabsStore.getSnapshot().facts;
    const workspace = id ? facts.workspaces.get(id) : undefined;
    const project = projects.find((item) => item.id === workspace?.projectId);
    if (!id || !workspace || !project) return null;
    const overview = workspaceOverviewRef.current?.find((item) => item.id === id);
    return {
      workspaceId: id,
      projectId: project.id,
      projectName: project.name,
      cwd: overview?.rootPath ?? project.rootPath,
    };
  }

  function openImportSessions(workspaceId?: string | null) {
    const target = importSessionsTarget(workspaceId);
    if (!target) {
      setTabCloseError(t("Open a project before you import sessions."));
      return;
    }
    setImportSessions({ ...target, firstUse: false, list: null });
  }

  // "Resume in terminal": an agent tab of the workspace that runs
  // `claude --resume <id>` or `codex resume <id>` through the lane of a
  // new agent tab.
  async function resumeImportedSession(session: ImportableSession) {
    const target = importSessions;
    setImportSessions(null);
    if (target && navigationRef.current.kind === "workspace" && navigationRef.current.workspaceId !== target.workspaceId) {
      showWorkspace(target.workspaceId);
    }
    await startAgentTab(session.agentKind, session);
  }

  function clearTurnStop(conversationId: string) {
    turnStopsRef.current.delete(conversationId);
    setTurnStops((current) => {
      if (!(conversationId in current)) return current;
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
  }

  const acpHint = t("Set the ACP agent command in Settings → AI connections.");

  // ACP has no interactive terminal, so its launcher always opens a chat.
  async function startAgentChat(agentKind: AgentKind) {
    if (agentKind === "acp") {
      if (!featureFlagStore.getSnapshot().acpProvider) return;
      try {
        if (!(await ipc.preferences.get()).acpCommand?.trim()) {
          setTabCloseError(acpHint);
          return;
        }
      } catch (error) {
        setTabCloseError(errorMessage(error));
        return;
      }
    }
    const backend: AgentBackend | null =
      agentKind === "acp" ? "acp_session" : agentKind === "claude" ? "claude_session" : agentKind === "codex" ? "codex_session" : null;
    const modelInfo = backend
      ? (modelsRef.current.find(
          (model) => model.agentBackend === backend && model.id === selectedModelRef.current,
        ) ?? modelsRef.current.find((model) => model.agentBackend === backend))
      : undefined;
    if (!backend || !modelInfo) {
      if (agentKind === "acp") return;
      await startAgentTab(agentKind);
      return;
    }
    const nav = navigationRef.current;
    const facts = workspaceTabsStore.getSnapshot().facts;
    const workspaceId = nav.kind === "workspace" ? nav.workspaceId : composingWorkspaceId();
    const workspace = workspaceId ? facts.workspaces.get(workspaceId) : undefined;
    const project = projects.find((item) => item.id === workspace?.projectId);
    if (!workspaceId || !workspace || !project) {
      setTabCloseError(t("Open a project before you start an agent."));
      return;
    }
    setTabCloseError(null);
    try {
      let summary = await ipc.storage.setConversationGoal({
        conversationId: null,
        goal: null,
        model: modelInfo.id,
        projectId: project.id,
        workspaceId,
      });
      summary = await ipc.storage.setConversationMode({ conversationId: summary.id, mode: "chat" });
      summary = await ipc.storage.setConversationAgentBackend({
        conversationId: summary.id,
        agentBackend: backend,
        agentSessionModel: requestModelForChatModel(modelInfo, modelInfo.id),
      });
      upsertConversationSummary(summary);
      await openConversation(summary.id, { summary });
      setComposerFocusSignal((current) => current + 1);
      void loadConversations().catch(() => undefined);
    } catch (error) {
      setTabCloseError(errorMessage(error));
    }
  }

  // One click of the stop card (#126): one new message in the same
  // conversation, on a new native session of the chosen target. The text
  // holds the short context that the card shows. Nothing else is sent.
  async function continueAfterStop(
    conversationId: string,
    stop: TurnStop,
    target: AgentStopTarget,
    transcript: Parameters<typeof buildHandoffMessage>[0],
    options: { automatic?: boolean; returning?: boolean; text?: string; claudeModel?: string } = {},
  ) {
    if (chatRouteIsHeld(conversationId) || reattachedHandoffs.current.has(conversationId) ||
        runningTurnKeyForView(conversationId)) return;
    const conversation = conversationsRef.current.find((item) => item.id === conversationId);
    const defaultClaude = modelsRef.current.find((model) => model.agentBackend === "claude_session");
    const claudeModel = options.claudeModel ?? (
      conversation?.agentBackend === "claude_session"
        ? (conversation.agentSessionModel ?? conversation.model)
        : requestModelForChatModel(defaultClaude, "")
    );
    const launch = handoffLaunch(target, claudeModel ?? "");
    const text = options.text ?? buildHandoffMessage(transcript, stop);
    if (!launch || !text || (launch.agentBackend === "claude_session" && !claudeModel)) {
      return;
    }
    const modelInfo =
      launch.agentBackend === "claude_session"
        ? (modelsRef.current.find((model) => model.id === conversation?.model) ??
          modelsRef.current.find(
            (model) =>
              model.agentBackend === "claude_session" &&
              requestModelForChatModel(model, model.id) === launch.model,
          ))
        : modelsRef.current.find(
            (model) =>
              model.agentBackend === "codex_session" &&
              requestModelForChatModel(model, model.id) === launch.model,
          );
    const modelId = modelInfo?.id ?? launch.model;
    const effort = modelInfo?.reasoningEfforts.includes(selectedEffortRef.current)
      ? selectedEffortRef.current
      : (modelInfo?.defaultEffort ?? selectedEffortRef.current);
    // The continue is a choice of the user: a later first catalog must not
    // resolve the saved model of the conversation over it (#118).
    if (provisionalConversationSettingsRef.current === conversationId) {
      provisionalConversationSettingsRef.current = null;
    }
    const previousAccount = conversationAccountOverride(
      conversationAccountOverridesRef.current,
      conversationId,
      launch.agentBackend,
    );
    const previousSettings = conversationRequestSettingsRef.current.get(conversationId);
    const previousSelection = currentConversationIdRef.current !== conversationId && conversation
      ? requestSettingsForConversation(conversation, false)
      : { model: selectedModelRef.current, effort: selectedEffortRef.current };
    // Later turns of this backend keep the account of the continue: a Codex
    // follow-up must reach the session that the continue pinned. The choice
    // of the other backend does not change.
    setConversationAccountOverride(
      conversationAccountOverridesRef.current,
      conversationId,
      launch.agentBackend,
      launch.accountId,
    );
    // Later turns of this conversation use the target too.
    conversationRequestSettingsRef.current.set(conversationId, {
      model: modelId,
      effort,
      agentBackend: launch.agentBackend,
      agentSessionModel: launch.model,
    });
    if (currentConversationIdRef.current === conversationId) {
      setSelectedModel(modelId);
      setSelectedEffort(effort);
    }
    const outcome: HandoffSend["outcome"] = { sent: false, failed: false };
    setLiveHandoffs((current) => new Set(current).add(conversationId));
    try {
      await sendMessageRef.current(text, conversationId, {
        origin: "user",
        handoff: {
          agentBackend: launch.agentBackend,
          model: launch.model,
          modelId,
          effort,
          accountId: launch.accountId,
          automatic: options.automatic,
          returning: options.returning,
          outcome,
        },
      });
    } finally {
      setLiveHandoffs((current) => {
        const next = new Set(current);
        next.delete(conversationId);
        return next;
      });
      // A continue that did no work on the target gives the conversation
      // back its earlier account and model. Otherwise every later send would
      // go to a target that could not start. Work on the target (text or a
      // tool) keeps it, and the stop card offers the next choice.
      const newStop = outcome.stop;
      const didWork = newStop !== undefined && newStop !== stop && newStop.progress !== "none";
      if (!outcome.sent || (outcome.failed && !didWork)) {
        setConversationAccountOverride(
          conversationAccountOverridesRef.current,
          conversationId,
          launch.agentBackend,
          previousAccount,
        );
        if (previousSettings) {
          conversationRequestSettingsRef.current.set(conversationId, previousSettings);
        } else {
          conversationRequestSettingsRef.current.delete(conversationId);
        }
        if (currentConversationIdRef.current === conversationId) {
          setSelectedModel(previousSelection.model);
          setSelectedEffort(previousSelection.effort);
        }
      }
    }
    if (!options.automatic && !options.returning && outcome.sent && !outcome.failed &&
      stop.agentKind === "claude" && target.kind === "codex" && stop.resetsAt !== undefined) {
      const account = stoppedAccountEmail(stop, walletStore.getSnapshot().state) ?? t("System default");
      const userMessages = transcript.filter((message) => message.role === "user");
      const anchor = userMessages[userMessages.length - 1]?.id;
      if (anchor) setContinued((current) => ({ ...current, [conversationId]: { origin: stop, account, target, originModel: claudeModel ?? "", anchor, automatic: false } }));
    }
    return outcome;
  }

  async function returnToPreviousAgent(conversationId: string, notice: NonNullable<typeof renewal>) {
    const origin = notice.origin;
    if (!subscriptionStop(origin) || origin.resetsAt === undefined || origin.resetsAt > Date.now() || replaying.current.has(conversationId)) return;
    const provider = origin.agentKind;
    const wallet = walletStore.getSnapshot().state;
    const id = origin.accountId ?? SYSTEM_ACCOUNT_ID;
    const entry = wallet?.[provider].accounts.find((item) => item.id === id);
    const account = origin.accountId ? entry : wallet?.[provider].systemDefault;
    if (!account?.email || account.email !== notice.account || entry?.folderMissing || entry?.needsSignIn ||
      usageLimitMemory.isLimited(provider, id, account.email)) return;
    const model = modelsRef.current.find((item) => item.agentBackend === `${provider}_session` &&
      requestModelForChatModel(item, item.id) === notice.originModel) ?? modelsRef.current.find((item) => item.agentBackend === `${provider}_session`);
    if (!model || (provider === "codex" && wallet?.codex.handoffEligible !== true)) return;
    const target: AgentStopTarget = provider === "claude"
      ? { kind: "claudeAccount", accountId: id, email: account.email, plan: account.plan }
      : { kind: "codex", accountId: id, email: account.email, plan: account.plan, blocker: null, label: model.label, model: requestModelForChatModel(model, model.id) };
    replaying.current.add(conversationId);
    try {
      const transcript = await ipc.storage.getMessages({ conversationId });
      if (currentConversationIdRef.current !== conversationId || deletedConversationIdsRef.current.has(conversationId) ||
        conversationTurnStore.getSnapshot().runningConversationIds.has(conversationId)) return;
      const text = buildReturnMessage(transcript, notice.anchor, targetProvider(notice.target));
      if (!text) return;
      const outcome = await continueAfterStop(conversationId, origin, target, transcript, { returning: true, text, claudeModel: requestModelForChatModel(model, model.id) });
      if (outcome?.sent && !outcome.failed) {
        setContinued((current) => { const next = { ...current }; delete next[conversationId]; return next; });
      }
    } finally {
      replaying.current.delete(conversationId);
    }
  }

  async function continueAutomatically(conversationId: string, firstStop: TurnStop) {
    if (!subscriptionStop(firstStop) || !mayReplay(firstStop) || replaying.current.has(conversationId)) return;
    if (turnStopsRef.current.get(conversationId) !== firstStop) return;
    replaying.current.add(conversationId);
    const attempted = new Set([routeKey(firstStop.agentKind, firstStop.accountId)]);
    const original = conversationsRef.current.find((item) => item.id === conversationId);
    const originModel = original?.agentSessionModel ?? original?.model ?? "";
    let hadPartialText = firstStop.progress === "partialText";
    let stop: TurnStop = firstStop;
    try {
      while (autoContinueSetting.getSnapshot().enabled && mayReplay(stop) && turnStopsRef.current.get(conversationId) === stop) {
        const wallet = walletStore.getSnapshot().state;
        const targets = automaticTargets(stop, wallet, modelsRef.current, usageLimitMemory, attempted);
        const target = targets[0];
        if (!target) {
          setExhaustedStops((current) => ({ ...current, [conversationId]: stop }));
          break;
        }
        const transcript = await ipc.storage.getMessages({ conversationId });
        if (!autoContinueSetting.getSnapshot().enabled || deletedConversationIdsRef.current.has(conversationId) ||
            turnStopsRef.current.get(conversationId) !== stop ||
            conversationTurnStore.getSnapshot().runningConversationIds.has(conversationId)) break;
        attempted.add(routeKey(targetProvider(target), target.accountId));
        const outcome = await continueAfterStop(conversationId, stop, target, transcript, {
          automatic: true,
          text: hadPartialText ? buildHandoffMessage(transcript, { ...stop, progress: "partialText" }) ?? undefined : undefined,
          claudeModel: firstStop.agentKind === "claude" && originModel ? originModel : undefined,
        });
        if (outcome?.sent && (!outcome.failed || (outcome.stop && outcome.stop.progress !== "none"))) {
          const account = stoppedAccountEmail(firstStop, wallet) ?? t("System default");
          const userMessages = transcript.filter((message) => message.role === "user");
          const anchor = userMessages[userMessages.length - 1]?.id;
          if (anchor) setContinued((current) => ({ ...current, [conversationId]: { origin: firstStop, account, target, originModel, anchor, automatic: true } }));
        }
        const nextStop = nextAutomaticStop(stop, outcome);
        if (!nextStop) break;
        stop = nextStop;
        hadPartialText ||= stop.progress === "partialText";
      }
    } catch (error) {
      if (currentConversationIdRef.current === conversationId) setChatError(errorMessage(error));
    } finally {
      replaying.current.delete(conversationId);
    }
  }

  // A pending open waits for the tab facts (app start) or for the list to
  // learn a conversation that another path created.
  const pendingTabOpenRef = useRef<string | null>(null);

  function openConversationTab(
    conversationId: string,
    options: OpenConversationOptions,
  ) {
    if (options.summary) syncTabFacts(options.summary);
    const facts = workspaceTabsStore.getSnapshot().facts;
    const fact = facts.conversations.get(conversationId);
    let next: Navigation;
    if (!facts.complete || !fact) {
      if (options.activate === false) return Promise.resolve(null);
      // Show the conversation now. Its tab opens when the facts know it.
      pendingTabOpenRef.current = conversationId;
      next = looseNavigation(conversationId);
      if (facts.complete) {
        void loadConversations().catch(() => undefined);
      }
    } else {
      const home = conversationHome(fact, facts.workspaces);
      if (home) {
        workspaceTabsStore.open({
          key: conversationTabKey(conversationId),
          activate: options.activate !== false,
        });
      }
      if (options.activate === false) return Promise.resolve(null);
      pendingTabOpenRef.current = null;
      next = home ? workspaceNavigation(home) : looseNavigation(conversationId);
    }
    const previousConversationId = currentConversationIdRef.current;
    setDotOpen(false);
    switchComposerDraft(conversationId);
    navigate(next, options.preserveChatVisit);
    if (options.load === false) {
      markMessagesConversation(conversationId);
      return Promise.resolve(null);
    }
    // A user open (a row, a hit, a tab) puts the focus in the tab.
    focusVisibleTab();
    const navigationGeneration = options.navigationGeneration ?? beginNavigation();
    if (
      previousConversationId === conversationId &&
      messagesConversationIdRef.current === conversationId
    ) {
      return Promise.resolve(null);
    }
    return loadMessages(conversationId, { navigationGeneration });
  }

  function conversationTargetForNewInput() {
    const pendingNavigation = pendingConversationNavigationRef.current;
    return pendingNavigation && navigationIsCurrent(pendingNavigation.generation)
      ? pendingNavigation.conversationId
      : currentConversationIdRef.current;
  }

  async function requestChatCancel(
    conversationId: string,
    pendingNewTurn: PendingNewTurn | null,
    dispatchId = conversationTurnState(conversationId)?.chatDispatch?.id,
  ) {
    const reportChatError = captureChatError(conversationId);
    const cancelNavigationGeneration =
      pendingNewTurn?.navigationGeneration ?? navigationGenerationRef.current;
    if (pendingNewTurn?.cancelDispatched) {
      return;
    }
    if (pendingNewTurn) {
      pendingNewTurn.cancelDispatched = true;
    }
    try {
      await ipc.chat.cancel({ conversationId, dispatchId });
    } catch (error) {
      updateConversationTurnState(conversationId, {
        cancelRequested: false,
        normalCancelRequested: false,
      });
      if (pendingNewTurn) {
        pendingNewTurn.cancelDispatched = false;
      }
      const visibleConversationTarget = conversationTargetForNewInput();
      const cancelStillVisible =
        navigationIsCurrent(cancelNavigationGeneration) &&
        pendingNewTurn?.freshViewRequested !== true &&
        (visibleConversationTarget === conversationId ||
          (pendingNewTurn !== null &&
            visibleConversationTarget === null));
      if (cancelStillVisible) {
        reportChatError(errorMessage(error));
      }
    }
  }

  async function requestChatCancelAndRevert(
    conversationId: string,
    pendingNewTurn: PendingNewTurn | null,
  ) {
    const reportChatError = captureChatError(conversationId);
    // Read the live translate function through the ref.
    const t = tRef.current;
    const turnState = conversationTurnState(conversationId);
    if (!turnState?.cancelAndRevertRequested || turnState.cancelAndRevertDispatched) {
      return;
    }
    updateConversationTurnState(conversationId, {
      cancelAndRevertDispatched: true,
      cancelAndRevertTurn: true,
    });
    if (pendingNewTurn) {
      pendingNewTurn.cancelDispatched = true;
    }
    const operationIsVisible = () => {
      const pendingNavigation = pendingConversationNavigationRef.current;
      return (
        currentConversationIdRef.current === conversationId &&
        (!pendingNavigation || pendingNavigation.conversationId === conversationId)
      );
    };

    let noticeText: string;
    let commandFailed = false;
    try {
      const result = await ipc.chat.cancelAndRevert({
        conversationId,
      });
      noticeText =
        result.revertedFiles > 0
          ? t("Turn stopped and reverted ({revertedFiles} files)", {
              revertedFiles: result.revertedFiles,
            })
          : t("Turn stopped");
    } catch (error) {
      commandFailed = true;
      noticeText = t("Stop & revert failed: {error}", {
        error: errorMessage(error),
      });
    }

    if (operationIsVisible()) {
      await loadMessages(conversationId, {
        preserveToolCalls: true,
        navigationGeneration: navigationGenerationRef.current,
      }).catch(() => undefined);
      reportChatError(null);
    }
    appendNotice(conversationId, noticeText);

    if (commandFailed) {
      if (pendingNewTurn) {
        pendingNewTurn.cancelDispatched = false;
      }
      updateConversationTurnState(conversationId, {
        cancelAndRevertRequested: false,
        cancelAndRevertDispatched: false,
        cancelAndRevertDrain: false,
        cancelAndRevertTurn: false,
        cancelAndRevertPending: false,
        stopAndRevertAvailable: false,
      });
      return;
    }
    if (
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(conversationId)
    ) {
      updateConversationTurnState(conversationId, {
        cancelAndRevertRequested: false,
        cancelAndRevertDispatched: false,
        cancelAndRevertDrain: true,
      });
    } else {
      updateConversationTurnState(conversationId, {
        cancelAndRevertRequested: false,
        cancelAndRevertDispatched: false,
        cancelAndRevertDrain: false,
        cancelAndRevertPending: false,
        stopAndRevertAvailable: false,
      });
      dispatchNextQueuedMessage(conversationId);
    }
  }

  function replaceConversations(rows: ConversationSummary[]) {
    initialConversationsLoadedRef.current = true;
    const sorted = sortConversations(rows);
    conversationsRef.current = sorted;
    setConversations(sorted);
  }

  function upsertConversationSummary(summary: ConversationSummary) {
    setConversations((current) => {
      const next = upsertConversation(current, summary);
      conversationsRef.current = next;
      return next;
    });
  }

  function chatRouteIsHeld(conversationId: string | null): boolean {
    return conversationId !== null && (
      explicitRouteWrites.current.has(conversationId) || readChatRouteHold(browserStorage(), conversationId)
    );
  }

  function publishSavedChatRoute(summary: ConversationSummary, settings: ConversationRequestSettings) {
    // Idle draft replies and lists issued before this commit are not authority.
    chatRoutePublications.current.set(summary.id, ++conversationReadClock.current);
    replaceConversations(upsertConversation(conversationsRef.current, summary));
    conversationRequestSettingsRef.current.set(summary.id, settings);
    if (currentConversationIdRef.current === summary.id) {
      setSelectedModel(settings.model);
      setSelectedEffort(settings.effort);
    }
  }

  function setSelectedModel(next: SetStateAction<string>) {
    // React can run the updater only at the next render. A send that starts
    // before it must read the new value (a handoff sets it, then sends).
    if (typeof next !== "function") selectedModelRef.current = next;
    setSelectedModelState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      selectedModelRef.current = resolved;
      return resolved;
    });
  }

  function setSelectedEffort(next: SetStateAction<string>) {
    if (typeof next !== "function") selectedEffortRef.current = next;
    setSelectedEffortState((current) => {
      const resolved = typeof next === "function" ? next(current) : next;
      selectedEffortRef.current = resolved;
      return resolved;
    });
  }

  function requestSettingsForConversation(
    conversation: ConversationSummary,
    useViewedSettings: boolean,
  ): ConversationRequestSettings {
    if (useViewedSettings) {
      const stored = conversationRequestSettingsRef.current.get(
        conversation.id,
      );
      const selectedMetadata = modelsRef.current.find(
        (item) => item.id === selectedModelRef.current,
      );
      return {
        model: selectedModelRef.current,
        effort: selectedEffortRef.current,
        agentBackend:
          stored?.agentBackend !== undefined
            ? stored.agentBackend
            : (selectedMetadata?.agentBackend ?? conversation.agentBackend),
        agentSessionModel:
        stored?.agentSessionModel !== undefined
          ? stored.agentSessionModel
          : selectedMetadata?.agentBackend
            ? requestModelForChatModel(
                selectedMetadata,
                selectedModelRef.current,
              )
            : conversation.agentSessionModel,
      };
    }
    const stored = conversationRequestSettingsRef.current.get(conversation.id);
    const backend =
      stored?.agentBackend !== undefined
        ? stored.agentBackend
        : conversation.agentBackend;
    const preferredModel =
      stored?.model ??
      (isSessionBackend(backend)
        ? (conversation.agentSessionModel ?? conversation.model)
        : conversation.model);
    const availableModels = modelsRef.current;
    const modelInfo =
      availableModels.find(
        (item) =>
          item.id === preferredModel ||
          (item.agentBackend === backend &&
            requestModelForChatModel(item, item.id) === preferredModel),
      ) ?? availableModels[0];
    const model = modelInfo?.id ?? conversationDefaultsRef.current.model;
    const preferredEffort = stored?.effort ?? conversationDefaultsRef.current.effort;
    const effort = modelInfo?.reasoningEfforts.includes(preferredEffort)
      ? preferredEffort
      : (modelInfo?.defaultEffort ?? conversationDefaultsRef.current.effort);
    return {
      model,
      effort,
      agentBackend: backend,
      agentSessionModel:
        isSessionBackend(backend) ? (stored?.agentSessionModel ?? preferredModel) : null,
    };
  }

  async function workspaceIdForConversation(conversationId: string) {
    const workspace = await ipc.workspace.current({
      conversationId,
    });
    return workspace?.id ?? null;
  }

  function persistConversationDefaults(
    patch: Partial<ConversationDefaults>,
  ): Promise<void> {
    if (patch.model !== undefined) {
      pendingModelHydrationRef.current = false;
      hasExplicitDefaultModelRef.current = true;
    }
    const next = { ...conversationDefaultsRef.current, ...patch };
    conversationDefaultsRef.current = next;
    const pending = conversationDefaultsSaveRef.current
      .catch(() => undefined)
      .then(() =>
        ipc.preferences.setConversationDefaults({
          defaultModel: next.model,
          defaultEffort: next.effort,
          defaultAgentMode: next.agentMode,
          defaultApprovalPolicy: next.approvalPolicy,
          defaultFastMode: next.fastMode,
        }),
      )
      .then(() => settleNewConversationTools());
    conversationDefaultsSaveRef.current = pending;
    return pending;
  }

  function handleModelChange(model: string) {
    if (model === "acp") {
      const report = captureChatError(currentConversationIdRef.current);
      const generation = navigationGenerationRef.current;
      const previous = selectedModelRef.current;
      void ipc.preferences.get().then(({ acpCommand }) => {
        if (!navigationIsCurrent(generation) || selectedModelRef.current !== previous) return;
        if (!acpCommand?.trim()) report(acpHint);
        else if (featureFlagStore.getSnapshot().acpProvider) {
          report(null);
          applyModelChoice(model);
        }
      }).catch((error) => report(errorMessage(error)));
      return;
    }
    applyModelChoice(model);
  }

  function applyModelChoice(model: string) {
    setSelectedModel(model);
    const metadata = models.find((item) => item.id === model);
    const effort = metadata?.reasoningEfforts.includes(selectedEffortRef.current)
      ? selectedEffortRef.current
      : (metadata?.defaultEffort ?? selectedEffortRef.current);
    if (effort !== selectedEffortRef.current) {
      setSelectedEffort(effort);
    }
    const conversationId = currentConversationIdRef.current;
    if (conversationId) {
      const conversation = conversationsRef.current.find(
        (item) => item.id === conversationId,
      );
      const agentBackend = agentBackendForModel(
        metadata,
        modeForConversationSelection(conversation) === "agent",
      );
      const agentSessionModel = agentBackend ? requestModelForChatModel(metadata, model) : null;
      const chosenSettings = { model, effort, agentBackend, agentSessionModel };
      const reportChatError = captureChatError(conversationId);
      const storage = browserStorage();
      if (conversation?.subscriptionAccountId && !writeChatRouteHold(storage, conversationId, true)) {
        reportChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
        return;
      }
      const previous = explicitRouteWrites.current.get(conversationId) ??
        firstSubscriptionAttempts.current.get(conversationId) ?? Promise.resolve();
      const isCurrent = () => explicitRouteWrites.current.get(conversationId) === write &&
        !deletedConversationIdsRef.current.has(conversationId);
      const reportSaveError = (message: string) => {
        if (!isCurrent()) return;
        if (!readChatRouteHold(storage, conversationId) && currentConversationIdRef.current === conversationId) {
          const saved = conversationsRef.current.find((row) => row.id === conversationId);
          if (saved) {
            const settings = requestSettingsForConversation(saved, false);
            setSelectedModel(settings.model);
            setSelectedEffort(settings.effort);
          }
        }
        reportChatError(message);
      };
      // Order the writes as well as the replies. A second save cannot reach
      // storage while the first save (or the initial restricted send) can write.
      const write = previous.then(async () => {
        if (!isCurrent()) return;
        const summary = await ipc.storage.setConversationAgentBackend({ conversationId, agentBackend, agentSessionModel });
        if (!isCurrent()) return;
        if (summary.id !== conversationId || summary.agentBackend !== agentBackend ||
            summary.agentSessionModel !== agentSessionModel) {
          reportSaveError(t("The subscription route was not confirmed. Choose a model before sending again."));
          return;
        }
        publishSavedChatRoute(summary, chosenSettings);
        writeChatRouteHold(storage, conversationId, false);
      }).catch((error) => reportSaveError(errorMessage(error))).finally(() => {
        if (explicitRouteWrites.current.get(conversationId) === write) {
          explicitRouteWrites.current.delete(conversationId);
        }
        // A queue that waited only for this route goes out now.
        if (queueIsReleasing(conversationId) || missedDrainsRef.current.delete(conversationId)) {
          dispatchNextQueuedMessage(conversationId);
        }
      });
      explicitRouteWrites.current.set(conversationId, write);
      settledSubscriptionRoutes.current.delete(conversationId);
    }
    void persistConversationDefaults({ model, effort }).catch((error) =>
      setChatError(errorMessage(error)),
    );
  }

  function handleEffortChange(effort: string) {
    setSelectedEffort(effort);
    const conversationId = currentConversationIdRef.current;
    if (conversationId) {
      conversationRequestSettingsRef.current.set(conversationId, {
        model: selectedModelRef.current,
        ...conversationRequestSettingsRef.current.get(conversationId),
        effort,
      });
    }
    void persistConversationDefaults({ effort }).catch((error) =>
      setChatError(errorMessage(error)),
    );
  }

  function notifyApproval(payload: ChatDeltaPayload) {
    if (payload.status !== "awaiting_approval") {
      return;
    }
    // Read the live translate function through the ref.
    const t = tRef.current;
    const command = truncateNotificationText(
      payload.command ?? payload.toolKind ?? t("tool call"),
    );
    if (payload.toolKind === "mcp_elicitation") {
      // An MCP server that asks for information asks a question.
      void notify(t("Halv needs your answer"), command, "question");
      return;
    }
    void notify(
      t("Halv needs approval"),
      t("Wants to run: {command}", { command }),
      "permission",
    );
  }

  function notifyTerminal(payload: ChatDeltaPayload) {
    if (!isTerminalDelta(payload.kind)) {
      return;
    }
    // Read the live translate function through the ref.
    const t = tRef.current;
    if (
      !chatNotificationThrottleRef.current.allow(
        `${payload.conversationId}:${payload.kind}`,
        Date.now(),
      )
    ) {
      return;
    }

    if (payload.kind === "done") {
      const title =
        conversationsRef.current.find(
          (conversation) => conversation.id === payload.conversationId,
        )?.title ?? t("Turn complete");
      void notify(t("Halv finished"), title);
      return;
    }

    void notify(
      t("Halv hit an error"),
      truncateNotificationText(payload.text ?? t("Chat request failed")),
      "error",
    );
  }

  const selectedModelInfo = useMemo(
    () => models.find((model) => model.id === selectedModel) ?? models[0],
    [models, selectedModel],
  );
  const currentConversation = useMemo(
    () =>
      conversations.find(
        (conversation) => conversation.id === currentConversationId,
      ),
    [conversations, currentConversationId],
  );
  const currentRewind = activeRewind(
    conversationRewinds,
    currentConversationId,
    messages,
  );
  const agentSessionsState = useSyncExternalStore(
    agentSessionStore.subscribe,
    agentSessionStore.getSnapshot,
  );
  const acpComposer = useMemo(
    () =>
      featureFlags.acpProvider && currentConversationId
        ? acpComposerModes(
            agentSessionsState.entries.map((entry) => entry.session),
            currentConversationId,
          )
        : null,
    [agentSessionsState.entries, currentConversationId, featureFlags.acpProvider],
  );
  const acpComposerSessionId = acpComposer?.sessionId ?? null;
  // The "may not resume" notice names "this tab", so it shows only in the
  // conversation of the agy pane that could not save its id.
  const isNoticeSessionListed = useCallback(
    (sessionId: string) =>
      agentSessionsState.entries.some((entry) => entry.session.id === sessionId) ||
      terminalSessions.some((session) => session.id === sessionId),
    [agentSessionsState.entries, terminalSessions],
  );
  // A closed pane takes its notice with it. The render reads the synced list
  // too, so the notice never shows for one frame in another conversation.
  useEffect(() => {
    setResumeUncapturedSessions((current) => syncNoticeSessions(current, isNoticeSessionListed));
  }, [isNoticeSessionListed, resumeUncapturedSessions]);
  const resumeUncapturedInView = noticeSessionsInView(
    syncNoticeSessions(resumeUncapturedSessions, isNoticeSessionListed)
      .map((notice) => notice.sessionId),
    (sessionId) =>
      agentSessionsState.entries.find((entry) => entry.session.id === sessionId)
        ?.session.conversationId ??
      terminalSessions.find((session) => session.id === sessionId)?.conversationId,
    currentConversationId,
  );
  // The composer shows the mode the agent reports back, so nothing changes
  // here until the agent accepts.
  const changeAcpMode = useCallback(
    async (modeId: string) => {
      if (acpComposerSessionId) {
        await ipc.agent.acpSetMode({ sessionId: acpComposerSessionId, modeId });
      }
    },
    [acpComposerSessionId],
  );
  const diffRailState = useSyncExternalStore(
    diffRailStore.subscribe,
    diffRailStore.getSnapshot,
  );
  const agentTerminalApp = useSyncExternalStore(
    agentTerminalAppStore.subscribe,
    agentTerminalAppStore.getSnapshot,
  );
  useEffect(() => {
    void agentSessionStore.connect();
    return () => agentSessionStore.disconnect();
  }, []);
  // An opening ends with the session it started. Some paths start the
  // opening without a watcher, and a session can exit before its pane
  // attaches. Either one left "Opening terminal…" up for good (#758).
  const [terminalOpeningClock, setTerminalOpeningClock] = useState(0);
  useEffect(() => {
    const now = Date.now();
    const exitedMessage = t("The agent terminal exited while opening.");
    let nextDeadline = Number.POSITIVE_INFINITY;
    for (const [conversationId, state] of Object.entries(
      terminalOpeningByConversation,
    )) {
      if (state.phase !== "opening") continue;
      const entry = agentSessionForConversationMode(
        agentSessionsState.entries,
        conversationId,
        "agent",
      );
      const session =
        entry && entry.session.mode !== "gui" ? entry.session : null;
      const event = settleTerminalOpening(state, session, now, exitedMessage);
      if (event) {
        updateTerminalOpening(conversationId, event);
        continue;
      }
      if (
        session?.mode === "terminal_embedded" &&
        terminalOpeningSessionIsCurrent(state, session.createdAt)
      ) {
        void watchTerminalOpening(
          session.id,
          conversationId,
          captureChatError(conversationId),
        );
      }
      if (state.since !== undefined) {
        const deadline = state.since + TERMINAL_OPENING_DEADLINE_MS;
        if (deadline > now) nextDeadline = Math.min(nextDeadline, deadline);
      }
    }
    if (!Number.isFinite(nextDeadline)) return;
    const timer = window.setTimeout(
      () => setTerminalOpeningClock((tick) => tick + 1),
      nextDeadline - now + 50,
    );
    return () => window.clearTimeout(timer);
    // The opening helpers read the latest state through their setters.
  }, [agentSessionsState.entries, terminalOpeningByConversation, terminalOpeningClock]);
  const openDiffRail = useCallback((focus = false) => {
    setTerminalOpen(true);
    diffRailStore.setOpen(true);
    if (focus) {
      setDiffRailFocusSignal((current) => current + 1);
    }
  }, []);
  const toggleDiffRail = useCallback(() => {
    const opening = !diffRailStore.getSnapshot().ui.open;
    if (opening) {
      setTerminalOpen(true);
    }
    diffRailStore.setOpen(opening);
  }, []);
  // "Continue in terminal": the open text conversation moves to the terminal
  // of its agent at the next turn boundary, with the same CLI session
  // (ADR 0007). The way back does not exist: the tab is an agent tab then.
  const terminalBackend = terminalBackendForConversation(
    currentConversation,
    agentBackendForModel(
      models.find((item) => item.id === currentConversation?.model),
      true,
    ),
  );
  async function continueInTerminal() {
    const conversation = currentConversation;
    if (!conversation || !terminalBackend) return;
    const conversationId = conversation.id;
    if (chatRouteIsHeld(conversationId)) return;
    const reportChatError = captureChatError(conversationId);
    try {
      let summary = await ipc.storage.setConversationMode({ conversationId, mode: "agent" });
      if (!conversation.agentBackend) {
        summary = await ipc.storage.setConversationAgentBackend({
          conversationId,
          agentBackend: terminalBackend,
          agentSessionModel: requestModelForChatModel(
            modelsRef.current.find((item) => item.id === conversation.model),
            conversation.model,
          ),
        });
      }
      upsertConversationSummary(summary);
    } catch (error) {
      reportChatError(errorMessage(error));
    }
  }
  const refreshTerminalSessions = useCallback(async () => {
    const sessions = await ipc.terminal.list();
    await resolvePanelLoginIds(sessions);
    setTerminalSessions(sessions);
    return sessions;
  }, []);
  const updateTerminalPanelSessions = useCallback(
    (rows: TerminalSession[], preserveDetached = false) => {
      setTerminalSessions((current) => {
        if (!preserveDetached) return rows;
        // A restart from an old scope cannot replace the current scope's saved panes.
        const ids = new Set(rows.map((row) => row.id));
        return [
          ...rows,
          ...current.filter((row) => row.pid === 0 && row.shell === "" && !ids.has(row.id)),
        ];
      });
    },
    [],
  );
  // A login panel forgot its login terminal, so the sidebar list is old.
  const refreshTerminalSessionsAfterLogin = useCallback(() => {
    void refreshTerminalSessions().catch((error) =>
      console.error("Terminal session refresh failed", error),
    );
  }, [refreshTerminalSessions]);
  useEffect(() => {
    void refreshTerminalSessions()
      .then((rows) => clearPreviousPanelLogins(rows, dismissSignInTerminal))
      .then((cleared) => cleared ? refreshTerminalSessions() : undefined)
      .catch((error) => console.error("Terminal session refresh failed", error));
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void ipc.events.listen<TerminalEvent>("terminal_event", (payload) => {
      if (disposed) return;
      terminalActivityStore.noteEvent(payload);
      if (payload.kind !== "data") terminalLimitStore.endSession(payload.sessionId);
      setTerminalSessions((current) => {
        if (!current.some((session) => session.id === payload.sessionId)) {
          void refreshTerminalSessions().catch((error) =>
            console.error("Terminal session refresh failed", error),
          );
          return current;
        }
        if (payload.kind === "data") return current;
        return current.map((session) =>
          session.id === payload.sessionId
            ? {
                ...session,
                status: payload.kind === "error" ? "failed" : "exited",
                exitCode: payload.exitCode,
                signal: payload.signal,
                exitedAt: new Date().toISOString(),
              }
            : session,
        );
      });
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [refreshTerminalSessions]);
  // An agy launch whose saved conversation id is not valid opens a new
  // conversation, so the user hears it instead of losing the history unseen.
  useEffect(() => subscribeSessionNotice(
    (event, handler) => ipc.events.listen(event, handler),
    AGENT_RESUME_ID_IGNORED_EVENT,
    () => setResumeIdNotice(true),
    (error) => console.error("Resume notice subscription failed", error),
  ), []);
  // An agy launch that could not confirm --settings does not save its
  // conversation id, so the tab may not come back after Halv reopens.
  useEffect(() => subscribeSessionNotice(
    (event, handler) => ipc.events.listen(event, handler),
    AGENT_RESUME_UNCAPTURED_EVENT,
    (sessionId) => setResumeUncapturedSessions((current) => addNoticeSession(current, sessionId)),
    (error) => console.error("Resume uncaptured subscription failed", error),
  ), []);
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void ipc.events.listen<AgentSessionEventPayload>("agent-session-event", (payload) => {
      if (disposed) return;
      if (payload.event.type === "sessionExited") terminalLimitStore.endSession(payload.sessionId);
      const acceptedCompletion = terminalActivityStore.noteAgentEvent(payload.sessionId, payload.event);
      if (
        acceptedCompletion &&
        payload.event.type === "embeddedTurnFinished" &&
        payload.event.outcome === "completed"
      ) {
        // A completed turn in any terminal is a first result (ADR 0018).
        markFirstResult();
      }
      if (!guidedTerminalTrackingArmedRef.current ||
          payload.sessionId !== guidedTerminalSessionIdRef.current) return;
      if (acceptedCompletion && payload.event.type === "embeddedTurnFinished") {
        guidedTerminalTrackingArmedRef.current = false;
        if (payload.event.outcome === "completed") {
          setGuidedTaskPhase("success");
          void recordAnalyticsEvent("first_task_completed");
          setOnboardingPreference("completed");
          writeOnboardingPreference("completed");
        } else {
          setGuidedTaskCancelled(true);
        }
      }
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    }).catch((error) => console.error("Agent activity subscription failed", error));
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    let reloadTimer: number | undefined;
    void ipc.events.listen<{ conversationId: string }>("conversation-activity", (payload) => {
      if (disposed) return;
      const conversation = conversationsRef.current.find(
        (candidate) => candidate.id === payload.conversationId,
      );
      if (conversation) {
        upsertConversationSummary({
          ...conversation,
          updatedAt: new Date().toISOString(),
        });
      }
      if (reloadTimer !== undefined) window.clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => {
        reloadTimer = undefined;
        if (disposed) return;
        void loadConversations().catch((error) =>
          console.error("Failed to refresh conversations after activity", error),
        );
      }, 500);
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      disposed = true;
      if (reloadTimer !== undefined) window.clearTimeout(reloadTimer);
      unlisten?.();
    };
  }, []);
  useEffect(() => {
    void refreshTerminalSessions().catch((error) =>
      console.error("Terminal session refresh failed", error),
    );
  }, [agentSessionsState.entries.length, refreshTerminalSessions]);
  const sidebarTerminals = useMemo<SidebarTerminalSession[]>(
    () => {
      const publicTerminals = terminalSessions.filter((terminal) => !isPanelLoginTerminal(terminal.id));
      const managedIds = new Set(publicTerminals.map((terminal) => terminal.id));
      const managed = publicTerminals.map((terminal) => {
        const entry = agentSessionsState.entries.find(
          (candidate) => candidate.session.id === terminal.id,
        );
        const customTitle =
          entry?.session.customTitle?.trim() || terminal.title?.trim() || null;
        return {
          id: terminal.id,
          title:
            customTitle ||
            (entry ? agentSessionTitle(entry.session) : terminal.projectName),
          customTitle,
          cwd: terminal.cwd,
          agentKind: entry?.session.agentKind ?? terminal.agentKind ?? null,
          conversationId:
            entry?.session.conversationId ?? terminal.conversationId ?? null,
          continuedFrom: terminal.continuedFrom ?? null,
          // A live agent pane without any signal shows "not reporting",
          // as in Orca, not a spinner that never stops.
          pane:
            (entry?.session.agentKind ?? terminal.agentKind) &&
            terminal.status === "running"
              ? (agentPaneViewFor(terminalActivitySnapshot, terminal.id) ??
                (entry?.session.mode === "gui"
                  ? null
                  : unreportedAgentPaneView(Date.parse(terminal.startedAt) || 0)))
              : null,
          status: effectiveTerminalStatus(
            terminal.status,
            entry?.session.status,
            terminalActivityBySession[terminal.id],
            entry?.session.mode,
          ),
        };
      });
      const external = agentSessionsState.entries
        .filter(
          (entry) =>
            entry.session.mode === "terminal_ghostty" &&
            !isPanelLoginTerminal(entry.session.id) &&
            !managedIds.has(entry.session.id),
        )
        .map((entry) => ({
          id: entry.session.id,
          title: agentSessionTitle(entry.session),
          customTitle: entry.session.customTitle?.trim() || null,
          cwd: entry.session.cwd,
          agentKind: entry.session.agentKind,
          conversationId: entry.session.conversationId ?? null,
          status: entry.session.status,
        }));
      return [...managed, ...external];
    },
    [agentSessionsState.entries, terminalActivityBySession, terminalActivitySnapshot, terminalSessions],
  );
  const sidebarTerminalsRef = useRef(sidebarTerminals);
  sidebarTerminalsRef.current = sidebarTerminals;
  useEffect(() => {
    const notifier = createAgentStatusNotifier({
      current: (sessionId) =>
        agentPaneViewFor(terminalActivityStore.getSnapshot(), sessionId),
      paneViewed: (sessionId) =>
        terminalActivityStore.getSnapshot().focusedSessionId === sessionId,
      deliver: (sessionId, kind, view) => {
        const terminal = sidebarTerminalsRef.current.find(
          (row) => row.id === sessionId,
        );
        if (!terminal?.agentKind) return;
        const conversation = terminal.conversationId
          ? conversationsRef.current.find(
              (candidate) => candidate.id === terminal.conversationId,
            )
          : undefined;
        const title = conversation
          ? conversationDisplayTitle(
              conversation,
              conversationNamingTitle(
                sidebarTerminalsRef.current,
                conversation.id,
              ),
            )
          : terminal.title;
        const text = agentPaneNotificationText(
          view,
          { agent: agentSessionAgentLabel(terminal.agentKind), title },
          tRef.current,
        );
        if (text) {
          void notifyTerminalPane(
            sessionId,
            text.title,
            text.body,
            kind,
            `${view.source}:${view.status}:wait${view.waitSeq}:turn${view.turnSeq}`,
          );
        }
      },
    });
    const unsubscribe = terminalActivityStore.subscribePanes(
      (sessionId, view, previous) => {
        if (view) notifier.update(sessionId, view, previous);
        else notifier.forget(sessionId);
      },
    );
    return () => {
      unsubscribe();
      notifier.dispose();
    };
  }, []);
  // A click on a terminal banner opens the conversation of the pane and
  // focuses the pane itself. The panel that shows the pane marks it viewed,
  // so a pane that no panel can show keeps its unread mark.
  const focusNotifiedTerminalRef = useRef<(sessionId: string) => void>(
    () => undefined,
  );
  focusNotifiedTerminalRef.current = (sessionId) => {
    if (isPanelLoginTerminal(sessionId)) return;
    setDotOpen(false);
    if (settingsOpen) closeSettings();
    setWorkspaceView("chat");
    const entry = agentSessionsState.entries.find(
      (candidate) => candidate.session.id === sessionId,
    );
    const conversationId =
      entry?.session.conversationId ??
      terminalSessions.find((session) => session.id === sessionId)
        ?.conversationId ??
      null;
    const conversation = conversationId
      ? conversationsRef.current.find((candidate) => candidate.id === conversationId)
      : undefined;
    if (conversation) {
      void openConversation(conversation.id);
      if (!conversationUsesAgentSurface(conversation)) {
        setTerminalFocusSessionId(sessionId);
        setTerminalOpen(true);
      }
    } else if (entry && entry.session.mode !== "terminal_embedded") {
      agentSessionStore.select(sessionId);
      setAgentSessionsOpen(true);
    } else {
      setTerminalFocusSessionId(sessionId);
      setTerminalOpen(true);
    }
    terminalFocusBridge.request(sessionId);
  };
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void ipc.events
      .listen<{ sessionId: string }>(
        "terminal-notification-clicked",
        (payload) => {
          if (!disposed) focusNotifiedTerminalRef.current(payload.sessionId);
        },
      )
      .then((cleanup) => {
        if (disposed) cleanup();
        else unlisten = cleanup;
      })
      .catch((error) =>
        console.error("Notification click subscription failed", error),
      );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  // Dot, Settings, and the browser view hide the terminal panes. The user
  // does not look at a pane then, so its news stays unread and notifies.
  const terminalPanesCovered =
    dotOpen || settingsOpen || workspaceView === "browser";
  useEffect(() => {
    terminalActivityStore.setPaneCovered(terminalPanesCovered);
  }, [terminalPanesCovered]);
  const currentConversationDisplayTitle = currentConversation
    ? conversationDisplayTitle(
        currentConversation,
        // The oldest terminal with a custom title names the conversation.
        // The oldest agent terminal names it when no custom title exists.
        conversationNamingTitle(sidebarTerminals, currentConversation.id),
      )
    : null;
  const currentConversationMode = modeForConversationSelection(
    currentConversation,
  );
  const currentAgentSessionEntry = useMemo(
    () =>
      agentSessionForConversationMode(
        agentSessionsState.entries,
        currentConversationId,
        currentConversationMode,
      ),
    [
      agentSessionsState.entries,
      currentConversationId,
      currentConversationMode,
    ],
  );
  const resolvedAgentModel = resolvedAgentSessionModelForConversation(
    agentSessionsState,
    currentConversationId,
  );
  const terminalAgentSavingsTokens = useMemo(
    () =>
      agentSessionsState.entries
        .filter((entry) => entry.session.mode !== "gui")
        .reduce((total, entry) => total + entry.totals.savingsTokens, 0),
    [agentSessionsState.entries],
  );
  useEffect(() => {
    void refreshSavingsTotals().catch(() => undefined);
  }, [terminalAgentSavingsTokens]);
  // Only show the terminal surface for an agent conversation once it actually
  // has a session or restored terminals. A freshly created agent chat shows the
  // task composer until the first turn opens a terminal.
  // With workspace tabs, a conversation's body follows one rule: the
  // terminal body once it has a session, a running terminal, saved panes,
  // or an agent that starts now. The tab never shows a half-open panel.
  const liveConversationIds = useMemo(
    () =>
      liveConversationIdsOf({
        agentEntries: agentSessionsState.entries,
        terminals: terminalSessions,
      }),
    [agentSessionsState.entries, terminalSessions],
  );
  // Shell tabs (ADR 0010, stage S5b) need the strip.
  const shellTabsOn = featureFlags.workspaceTabs && featureFlags.shellTabs;
  const liveShellTabIds = useMemo(
    () => liveShellTabIdsOf(terminalSessions),
    [terminalSessions],
  );
  // A shell of an open shell tab shows in its tab only, never in the Chats
  // area of the sidebar (ADR 0010, ADR 0020).
  const sidebarListTerminals = useMemo(() => {
    if (!shellTabsOn) return sidebarTerminals;
    const openShellTabIds = new Set(
      Object.values(workspaceTabsSnapshot.tabs.rows).flatMap((row) => {
        const parsed = parseTabKey(row.key);
        return parsed?.kind === "shell" ? [parsed.id] : [];
      }),
    );
    const tabbed = tabbedShellSessionIds(terminalSessions, openShellTabIds);
    return tabbed.size > 0
      ? sidebarTerminals.filter((terminal) => !tabbed.has(terminal.id))
      : sidebarTerminals;
  }, [shellTabsOn, sidebarTerminals, terminalSessions, workspaceTabsSnapshot.tabs]);
  // A visible shell tab hides the chat surface and the composer.
  const shellTabVisible =
    shellTabsOn &&
    parseTabKey(navigationTabKey(navigation, workspaceTabsSnapshot))?.kind === "shell";
  // The chat that the user reads, or null when a surface covers the chat.
  const readingConversationId =
    dotOpen || settingsOpen || workspaceView !== "chat" || shellTabVisible
      ? null
      : currentConversationId;
  // A chat turn that ends where the user reads does not ask the phone for
  // attention, as with the focused pane.
  const windowFocused = useWindowFocused();
  const viewedConversationId = windowFocused ? readingConversationId : null;
  useEffect(() => {
    void ipc.remote
      .setReadingConversation({ conversationId: viewedConversationId })
      .catch(() => undefined);
  }, [viewedConversationId]);
  // The attention queue: agents that wait for the user, and results that
  // the user did not view. The oldest item comes first. A click opens the
  // exact pane or chat. The item leaves when the user answers or views it.
  const attentionQueueRows = useAttentionQueue({
    terminals: sidebarTerminals,
    conversations,
    unviewedConversationIds,
    pendingApprovals,
    focusedSessionId: terminalActivitySnapshot.focusedSessionId,
    readingConversationId,
  });
  const lastOpenedQueueKeyRef = useRef<string | null>(null);
  function markQueueRowRead(row: AttentionQueueRow) {
    if (!attentionFinished(row.kind)) return;
    if (row.target.kind === "pane") {
      terminalActivityStore.markViewed(row.target.sessionId);
      return;
    }
    const conversationId = row.target.conversationId;
    setUnviewedConversationIds((current) =>
      clearConversationUnviewed(current, conversationId),
    );
  }
  function markAllQueueRowsRead() {
    for (const row of attentionQueueRows) markQueueRowRead(row);
  }
  // The row is read before the jump, as in the tree. "Next" cannot loop on
  // one finished item this way.
  function openQueueItem(row: AttentionQueueRow) {
    lastOpenedQueueKeyRef.current = row.key;
    markQueueRowRead(row);
    if (row.target.kind === "pane") {
      focusNotifiedTerminalRef.current(row.target.sessionId);
    } else {
      setDotOpen(false);
      if (settingsOpen) closeSettings();
      setWorkspaceView("chat");
      void openConversation(row.target.conversationId);
    }
    if (window.matchMedia("(max-width: 767px)").matches) {
      setSidebarCollapsed(true);
    }
  }
  const openNextQueueItemRef = useRef<() => void>(() => undefined);
  openNextQueueItemRef.current = () => {
    const next = nextQueueItem(attentionQueueRows, lastOpenedQueueKeyRef.current);
    if (next) openQueueItem(next);
  };
  useQueueNextShortcut({
    overrides: shortcutOverrides,
    blocked:
      keyboardShortcutsOpen ||
      commandPaletteOpen ||
      Boolean(projectModal) ||
      Boolean(trustPrompt),
    onNext: () => openNextQueueItemRef.current(),
  });
  function tabBodyKind(conversation: ConversationSummary) {
    const entry = agentSessionForConversationMode(
      agentSessionsState.entries,
      conversation.id,
      "agent",
    );
    return conversationBodyKind({
      mode: conversation.mode,
      agentMode: entry?.session.mode ?? null,
      runningOwnedTerminal: terminalSessions.some(
        (terminal) =>
          terminal.conversationId === conversation.id && terminal.status === "running",
      ),
      savedTerminals: conversationHasSavedTerminals(conversation.id),
      opening: terminalOpeningByConversation[conversation.id]?.phase === "opening",
    });
  }
  const showProTerminalSurface = featureFlags.workspaceTabs
    ? shellTabVisible ||
      (Boolean(currentConversation) && tabBodyKind(currentConversation!) !== "chat")
    : conversationUsesAgentSurface(currentConversation) &&
      (currentAgentSessionEntry != null ||
        conversationHasSavedTerminals(currentConversationId));
  const retainedAgentConversations = useMemo(
    () =>
      conversations.filter(
        (conversation) =>
          conversation.mode === "agent" &&
          (conversation.id === currentConversationId ||
            agentSessionsState.entries.some(
              (entry) =>
                entry.session.conversationId === conversation.id &&
                entry.session.mode !== "gui" &&
                ["starting", "running", "waiting_input"].includes(
                  entry.session.status,
                ),
            )),
      ),
    [agentSessionsState.entries, conversations, currentConversationId],
  );
  // The workspace strip (ADR 0010).
  const visibleTabKey = navigationTabKey(navigation, workspaceTabsSnapshot);
  const stripWorkspaceId =
    featureFlags.workspaceTabs && navigation.kind === "workspace"
      ? navigation.workspaceId
      : null;
  const strip = useMemo(
    () =>
      stripWorkspaceId
        ? stripView(
            workspaceTabsSnapshot.tabs,
            workspaceTabsSnapshot.facts,
            stripWorkspaceId,
          )
        : null,
    [stripWorkspaceId, workspaceTabsSnapshot.facts, workspaceTabsSnapshot.tabs],
  );
  const stripDraft = Boolean(
    strip &&
      navigation.kind === "workspace" &&
      (navigation.composing || strip.keys.length === 0),
  );
  // An empty strip shows the launcher instead of the draft composer. Only
  // a "Text conversation" draft composes there (ADR 0020, #759).
  const composingNow = navigation.kind === "workspace" && navigation.composing;
  const launcherShown = workspaceLauncherShown({
    stripKeys: strip?.keys ?? null,
    composing: composingNow,
    draftConversation:
      navigation.kind === "workspace" && Boolean(navigation.draftConversationId),
    textDraft,
    draftSaveFailed,
  });
  // A text conversation holds only while its draft composes.
  useEffect(() => {
    if (composingNow) return;
    textDraftRef.current = false;
    setTextDraft(false);
    setDraftSaveFailed(false);
  }, [composingNow]);
  // The project choice holds only while the loose view composes (#855).
  const looseComposing = navigation.kind === "loose" && navigation.conversationId === null;
  const projectLauncherShown = projectChoice && looseComposing && featureFlags.workspaceTabs;
  useEffect(() => {
    if (looseComposing) return;
    projectChoiceRef.current = false;
    setProjectChoice(false);
  }, [looseComposing]);
  const projectChoices = useMemo(
    () =>
      projectChoiceOrder(projects).map((project) => ({
        id: project.id,
        name: project.name,
        rootPath: project.rootPath,
        avatar: projectAvatar(project),
      })),
    [projects],
  );
  // The agent names of the strip: the "+" menu and the hover card. Orca's
  // names, but Claude shows as "Claude Code".
  const tabAgentLabel = (kind: string) =>
    kind === "acp" ? t("ACP agent (experimental)") : kind === "claude" ? t("Claude Code") : agentSessionAgentLabel(kind as AgentKind);
  const stripTabs = useMemo<WorkspaceStripTab[]>(() => {
    if (!strip) return [];
    // The running sessions of a tab: its panes for the hover card.
    const runningOf = (owns: (terminal: TerminalSession) => boolean) =>
      terminalSessions.filter((terminal) => terminal.status === "running" && owns(terminal));
    return strip.keys.flatMap((key): WorkspaceStripTab[] => {
      const parsed = parseTabKey(key);
      if (parsed?.kind === "shell") {
        const row = strip.rows.find((candidate) => candidate.key === key);
        if (!shellTabsOn || !row) return [];
        const panes = runningOf(
          (terminal) => !terminal.conversationId && terminal.shellTabId === parsed.id,
        );
        const shell = panes[0]?.shell.split(/[\\/]/).pop();
        return [
          {
            key,
            title: shellTabDisplayTitle(row),
            identity: null,
            glyph: null,
            closing: closingTabKeys.has(key),
            live: liveShellTabIds.has(parsed.id),
            renamable: true,
            splittable: true,
            program: shell || t("Terminal"),
            paneCount: panes.length,
          },
        ];
      }
      const conversation =
        parsed?.kind === "conversation"
          ? conversations.find((item) => item.id === parsed.id) ??
            pendingTabSummariesRef.current.get(parsed.id)
          : undefined;
      if (!conversation) return [];
      const bound = sidebarTerminals.filter(
        (terminal) => terminal.conversationId === conversation.id,
      );
      const state = tabState({
        paneViews: bound.map((terminal) => terminal.pane),
        terminalStatus: conversationTerminalStatus(
          bound.filter((terminal) => !terminal.pane),
          conversation.id,
        ),
        chatRunning: runningConversationIds.has(conversation.id),
        chatUnviewed: unviewedConversationIds.has(conversation.id),
      });
      // An unsent draft names its tab with the live composer text. The
      // stored title lags behind by one save.
      const liveDraftTitle =
        conversation.draftOnly && conversation.id === currentConversationId
          ? draft.trim().replace(/\s+/g, " ").slice(0, 80)
          : "";
      const identity =
        conversation.mode === "chat"
          ? "chat"
          : (bound.find((terminal) => terminal.agentKind)?.agentKind ??
            conversationAgentKind(conversation));
      return [
        {
          key,
          title:
            liveDraftTitle ||
            conversationDisplayTitle(
              conversation,
              conversationNamingTitle(sidebarTerminals, conversation.id),
            ),
          identity,
          glyph: state.glyph,
          unread: state.unread,
          closing: closingTabKeys.has(key),
          live: liveConversationIds.has(conversation.id),
          renamable: true,
          // An agent conversation shows a terminal panel.
          splittable: conversation.mode === "agent",
          program:
            identity === "chat"
              ? t("Chat")
              : identity
                ? tabAgentLabel(identity)
                : t("Terminal"),
          paneCount: runningOf((terminal) => terminal.conversationId === conversation.id).length,
        },
      ];
    });
    // shellTabDisplayTitle reads shellLiveTitles and t.
  }, [
    closingTabKeys,
    conversations,
    currentConversationId,
    draft,
    liveConversationIds,
    liveShellTabIds,
    runningConversationIds,
    shellLiveTitles,
    shellTabsOn,
    sidebarTerminals,
    strip,
    t,
    terminalSessions,
    unviewedConversationIds,
  ]);
  const stripWorkspaceLabel = (() => {
    const overview = workspaceOverview.find((item) => item.id === stripWorkspaceId);
    return (
      overview?.currentBranch?.trim() ||
      overview?.branch?.trim() ||
      overview?.name ||
      t("Workspace")
    );
  })();
  const defaultAgentKind: AgentKind =
    agentKindForBackend(agentBackendForModel(selectedModelInfo, true)) ?? "claude";

  const stripPlatform = /mac/i.test(navigator.platform)
    ? "mac"
    : /win/i.test(navigator.platform)
      ? "windows"
      : "linux";
  // The agents of the "+" menu and of the launcher, in one order.
  const stripAgents = useMemo(
    () =>
      (["claude", "codex", "gemini", "antigravity", "kimi", "zai", "grok", ...(featureFlags.acpProvider ? ["acp" as const] : [])] as const).map(
        (kind) => {
          if (kind === "acp") return { kind, ready: true, signIn: false };
          const ready = terminalSplitAgentChoice(agentSessionsState.laneOptions, kind).ready;
          // An active account that must sign in again keeps its agent in
          // the "+" menu, with the sign-in as its action.
          const signIn = !ready && reconnectTargetForAgent(walletSnapshot.state, kind) !== null;
          return { kind, ready, signIn };
        },
      ),
    [agentSessionsState.laneOptions, walletSnapshot.state, featureFlags.acpProvider],
  );
  const launcherChoices = useMemo(
    () =>
      launcherItems({
        platform: stripPlatform,
        agents: stripAgents,
        defaultAgent: defaultAgentKind,
        shellTabs: shellTabsOn,
      }),
    [defaultAgentKind, shellTabsOn, stripAgents, stripPlatform],
  );
  const launcherWorkspace = launcherShown
    ? (workspaceOverview.find((item) => item.id === stripWorkspaceId) ?? null)
    : null;
  const launcherProject = launcherShown
    ? (projects.find(
        (item) =>
          item.id ===
          (launcherWorkspace?.projectId ??
            workspaceTabsSnapshot.facts.workspaces.get(stripWorkspaceId ?? "")?.projectId),
      ) ?? null)
    : null;
  const stripPlusItems = useMemo(
    () =>
      plusMenuItems({
        platform: stripPlatform,
        agents: stripAgents,
        defaultAgent: defaultAgentKind,
        shellTabs: shellTabsOn,
        reopen: {
          shown: true,
          available: stripWorkspaceId
            ? hasClosedTab(closedTabs, stripWorkspaceId, canReopenClosedTab)
            : false,
        },
      }),
    // canReopenClosedTab reads the store, which workspaceTabsSnapshot follows.
    [
      closedTabs,
      defaultAgentKind,
      shellTabsOn,
      stripAgents,
      stripPlatform,
      stripWorkspaceId,
      workspaceTabsSnapshot,
    ],
  );
  // The chord hints of the tab menu. A disabled chord shows no hint.
  const chordHint = (id: string) => {
    const binding = shortcutForAction(id, shortcutOverrides);
    return binding === "disabled" ? null : formatShortcut(binding);
  };
  const tabMenuShortcuts = {
    // Cmd+D and Shift+Cmd+D split a pane on macOS (TerminalPane).
    splitRight: /mac/i.test(navigator.platform) ? formatShortcut("mod+d") : null,
    splitDown: /mac/i.test(navigator.platform) ? formatShortcut("mod+shift+d") : null,
    close: chordHint("workspace.close_pane_or_tab"),
    rename: chordHint("workspace.rename_tab"),
  };
  // The tab bodies that stay mounted (retention v1). Only bodies with a
  // terminal mount. A chat body is the one shared chat surface.
  const tabBodyConversations = useMemo(() => {
    if (!featureFlags.workspaceTabs) return retainedAgentConversations;
    const homedKeys = Object.values(workspaceTabsSnapshot.tabs.rows)
      .filter((row) => homeWorkspaceId(row, workspaceTabsSnapshot.facts))
      .map((row) => row.key);
    return mountedTabKeys({
      keys: homedKeys,
      visibleKey: currentConversationId ? conversationTabKey(currentConversationId) : null,
      liveConversationIds,
      closingKeys: closingTabKeys,
      looseConversationId: navigation.kind === "loose" ? navigation.conversationId : null,
    }).flatMap((key) => {
      const parsed = parseTabKey(key);
      const conversation =
        parsed?.kind === "conversation"
          ? conversations.find((item) => item.id === parsed.id) ??
            pendingTabSummariesRef.current.get(parsed.id)
          : undefined;
      return conversation ? [conversation] : [];
    });
    // tabBodyKind reads the same inputs as the dependencies below.
  }, [
    closingTabKeys,
    conversations,
    currentConversationId,
    featureFlags.workspaceTabs,
    liveConversationIds,
    navigation,
    retainedAgentConversations,
    workspaceTabsSnapshot.facts,
    workspaceTabsSnapshot.tabs,
  ]);
  // The shell tab bodies that stay mounted: the visible one, every one with
  // a running shell, and every one that closes now (retention v1).
  const tabBodyShells = useMemo(() => {
    if (!shellTabsOn) return [];
    const rows = Object.values(workspaceTabsSnapshot.tabs.rows).filter(
      (row) =>
        row.conversationId === null && homeWorkspaceId(row, workspaceTabsSnapshot.facts),
    );
    const mounted = new Set(
      mountedTabKeys({
        keys: rows.map((row) => row.key),
        visibleKey: navigationTabKey(navigation, workspaceTabsSnapshot),
        liveConversationIds: new Set(),
        liveShellTabIds,
        closingKeys: closingTabKeys,
      }),
    );
    return rows
      .filter((row) => mounted.has(row.key))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  }, [closingTabKeys, liveShellTabIds, navigation, shellTabsOn, workspaceTabsSnapshot]);
  // The header shows the workspace switcher only while the tree is hidden.
  const projectTreeHidden = sidebarCollapsed || !featureFlags.projectTree;
  const tabKeysBlocked =
    keyboardShortcutsOpen ||
    commandPaletteOpen ||
    settingsOpen ||
    projectModal !== null ||
    trustPrompt !== null;
  // Option+Cmd+Up and Down: the workspace above or below in the sidebar.
  // The tree rows give the order that the user sees. Without the tree, the
  // overview order (projects, then their workspaces) is the list.
  function cycleWorkspace(direction: "up" | "down") {
    const shown = [
      ...document.querySelectorAll<HTMLElement>('[role="treeitem"][data-tree-key^="workspace:"]'),
    ]
      .filter((row) => row.getClientRects().length > 0)
      .map((row) => (row.dataset.treeKey ?? "").slice("workspace:".length));
    const available = workspaceOverview.filter((item) => item.available);
    const ids = (shown.length > 0 ? shown : available.map((item) => item.id)).filter((id) =>
      available.some((item) => item.id === id),
    );
    const nav = navigationRef.current;
    const current = nav.kind === "workspace" ? nav.workspaceId : null;
    const target = cycledWorkspaceId(ids, current, direction);
    const overview = available.find((item) => item.id === target);
    if (!target || target === current || !overview) return;
    void handleSelectTreeWorkspace(overview.projectId, target);
  }
  // The rows of the Ctrl+Tab switcher: the tabs of the strip, most recent
  // first.
  function recentTabItems(): RecentTabItem[] | null {
    const view = visibleStrip();
    if (!view) return null;
    const shownTabs = new Map(stripTabs.map((tab) => [tab.key, tab]));
    const nav = navigationRef.current;
    const activeKey = nav.kind === "workspace" && !nav.composing ? view.activeKey : null;
    const order = recentTabOrder(
      view.rows.filter((row) => shownTabs.has(row.key)),
      activeKey,
    );
    return order.flatMap((key) => {
      const tab = shownTabs.get(key);
      return tab ? [{ key, title: tab.title, identity: tab.identity, glyph: tab.glyph }] : [];
    });
  }
  useWorkspaceTabKeys({
    enabled: Boolean(strip),
    shellTabs: shellTabsOn && Boolean(strip),
    // The macOS menu gave Cmd+W to the page (ADR 0010). Elsewhere the chain
    // comes with shell tabs.
    closeChain: shellTabsOn || /mac/i.test(navigator.platform),
    workspaces: featureFlags.workspaceTabs,
    blocked: tabKeysBlocked,
    overrides: shortcutOverrides,
    actions: {
      selectByNumber: selectWorkspaceTabByNumber,
      cycle: cycleWorkspaceTab,
      newAgentTab: () => void startAgentTab(defaultAgentKind),
      newShellTab: () => void openShellTab(),
      closePaneOrTab: () => void runCloseChain(),
      reopenClosedTab,
      renameTab: requestVisibleTabRename,
      cycleWorkspace,
    },
  });
  const chatBodyLoading =
    featureFlags.workspaceTabs &&
    currentConversationId !== null &&
    messagesConversationId !== currentConversationId;
  const modeTransitionSessionIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const entry = currentAgentSessionEntry;
    const model = currentConversation?.agentSessionModel ?? entry?.session.model;
    const decision = entry
      ? agentSessionModeDecision(
          agentTerminalMode(agentTerminalApp, probeForGhostty(connectGateProbe)),
          entry.session,
        )
      : null;
    if (
      !isSessionBackend(currentConversation?.agentBackend) ||
      currentConversationMode !== "agent" ||
      !entry ||
      entry.session.mode !== "gui" ||
      decision?.action !== "replace" ||
      !model ||
      modeTransitionSessionIdsRef.current.has(entry.session.id)
    ) {
      return;
    }
    const lane = restartLaneForAgentSession(
      entry.session,
      currentConversation.credentialProfileId,
    );
    if (!lane) {
      setChatError(
        t("This credential-backed agent session cannot switch surfaces yet."),
      );
      return;
    }

    modeTransitionSessionIdsRef.current.add(entry.session.id);
    const opensTerminal =
      entry.session.mode === "gui" && decision.mode !== "gui";
    if (opensTerminal) {
      updateTerminalOpening(currentConversation.id, { type: "start" });
    }
    void (async () => {
      const previousMode = entry.session.mode;
      if (entry.session.mode !== "terminal_ghostty") {
        await agentSessionStore.kill(entry.session.id);
      }
      await agentSessionStore.create({
        agentKind: entry.session.agentKind,
        lane,
        cwd: entry.session.cwd,
        projectId: entry.session.projectId ?? undefined,
        conversationId: currentConversation.id,
        conversationTitle: currentConversation.title,
        model,
        resumeCliSessionId: entry.session.cliSessionId ?? undefined,
        mode: decision.mode,
        permissionMode: approvalPolicyForConversation(currentConversation),
        titleState: {
          defaultTitle:
            entry.session.defaultTitle ?? agentSessionTitle(entry.session),
          generatedTitle: entry.session.generatedTitle,
          aiVaultTitle: entry.session.aiVaultTitle,
          customTitle: entry.session.customTitle,
          generation: entry.session.generation ?? 0,
        },
      });
      if (opensTerminal && decision.mode === "terminal_ghostty") {
        updateTerminalOpening(currentConversation.id, { type: "attach" });
      }
      const notice = conversationHandoffNotice(previousMode, decision.mode);
      if (notice && !opensTerminal) {
        appendNotice(currentConversation.id, notice);
      }
    })()
      .catch((error) => {
        const message = errorMessage(error);
        if (opensTerminal) {
          updateTerminalOpening(currentConversation.id, {
            type: "fail",
            message,
          });
        }
        setChatError(message);
      })
      .finally(() => {
        modeTransitionSessionIdsRef.current.delete(entry.session.id);
      });
  }, [
    agentTerminalApp,
    connectGateProbe,
    currentAgentSessionEntry,
    currentConversation,
    currentConversationMode,
  ]);
  const activeCredentialProfileId =
    currentConversationId === null
      ? draftCredentialProfileId
      : (currentConversation?.credentialProfileId ?? null);
  const fastModeEnabled = currentConversation?.fastMode ?? draftFastMode;
  const fastModeAvailable =
    status.auth !== null &&
    "chatgpt" in status.auth &&
    Boolean(selectedModelInfo?.supportsFastMode);
  const selectedProject = useMemo(
    () => projects.find((project) => project.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );
  const currentConversationProject = useMemo(() => {
    const projectId = currentConversation?.projectId;
    if (!projectId) {
      return null;
    }
    const listed = projects.find((project) => project.id === projectId);
    if (
      listed &&
      (!currentConversation.projectRootPath ||
        listed.rootPath === currentConversation.projectRootPath)
    ) {
      return listed;
    }
    if (currentConversation.projectName && currentConversation.projectRootPath) {
      return {
        id: projectId,
        name: currentConversation.projectName,
        rootPath: currentConversation.projectRootPath,
        trustLevel:
          currentConversation.projectTrustLevel ?? listed?.trustLevel ?? null,
        approvalPolicy: listed?.approvalPolicy ?? null,
        createdAt: currentConversation.createdAt,
        lastOpenedAt: null,
      };
    }
    return null;
  }, [currentConversation, projects]);
  const composerProject = currentConversation
    ? currentConversationProject
    : selectedProject;
  const environmentProjectIdRef = useRef(composerProject?.id ?? null);
  useLayoutEffect(() => {
    // Invalidate pending reads before the next project's passive refresh.
    environmentProjectIdRef.current = composerProject?.id ?? null;
    localEnvironmentsRequestRef.current++;
  }, [composerProject?.id]);
  const stashScope = draftStashScope({
    conversationId: currentConversationId,
    draftOnly: currentConversation?.draftOnly ?? true,
    projectId: composerProject?.id ?? null,
  });
  const [referencesByScope, setReferencesByScope] = useState(new Map<string, string[]>());
  const references = (referencesByScope.get(referenceScope(currentConversationId, selectedProjectId)) ?? []).flatMap((id) =>
    conversations.filter((row) => row.id === id &&
      canReference(row, composerProject?.id ?? null, currentConversationId)),
  );
  const referenceIds = references.map((row) => row.id);
  // A send can end after the composer gets its conversation, so the default scope comes from the refs.
  function setReferenceIds(
    change: string[] | ((current: string[]) => string[]),
    scope = referenceScope(currentConversationIdRef.current, selectedProjectIdRef.current),
  ) {
    setReferencesByScope((previous) => {
      const next = new Map(previous);
      const ids = typeof change === "function" ? change(previous.get(scope) ?? []) : change;
      if (ids.length) next.set(scope, ids);
      else next.delete(scope);
      return next;
    });
  }

  function moveReferences(from: string, to: string) {
    setReferencesByScope((previous) => movedReferences(previous, from, to));
  }

  async function loadReferenceContext(ids: string[], projectId: number | null, target: string | null) {
    const sources = [];
    for (const id of ids) {
      const row = conversationsRef.current.find((item) => item.id === id);
      if (!row || !canReference(row, projectId, target)) {
        throw new Error(t("Conversation is no longer available."));
      }
      const messages = await ipc.storage.getMessages({ conversationId: id });
      sources.push({
        title: row.title,
        messages: messages.map(({ role, content, error }) => ({ role, content, error })),
      });
    }
    return conversationContext(sources);
  }

  const activeCommandRegistry = useMemo(
    () =>
      commandsForFlags(commandRegistryWithCustomPrompts(customPrompts), featureFlags).map(
        (command) => ({
          ...command,
          description: commandDescriptionLabel(command, t),
        }),
      ),
    [customPrompts, featureFlags, t],
  );
  const selectedWorkspace = workspaces.find(
    (workspace) => workspace.id === selectedWorkspaceId,
  );
  const treeWorkspaceId =
    featureFlags.workspaceTabs && navigation.kind === "workspace"
      ? navigation.workspaceId
      : currentConversation
        ? effectiveWorkspaceId(currentConversation)
        : selectedWorkspaceId;
  // The first visit of a project offers its sessions from outside Halv once,
  // when it has one that Halv does not run yet (#834).
  const importFirstUseWorkspaceId =
    featureFlags.workspaceTabs && navigation.kind === "workspace" && workspaceTabsSnapshot.facts.complete
      ? navigation.workspaceId
      : null;
  useEffect(() => {
    if (!importFirstUseWorkspaceId) return;
    const target = importSessionsTarget(importFirstUseWorkspaceId);
    if (!target || projectOffered(browserOfferedStorage(), target.projectId)) return;
    let cancelled = false;
    ipc.agent
      .importSessionsList({ cwd: target.cwd })
      .then((list) => {
        if (cancelled) return;
        // Only a list that was read marks the project: a failed one offers
        // again on the next visit.
        markProjectOffered(browserOfferedStorage(), target.projectId);
        if (!importSessionsWorthOffering(list)) return;
        setImportSessions((current) => current ?? { ...target, firstUse: true, list });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // The offer follows the workspace on screen only.
  }, [importFirstUseWorkspaceId]);

  // With workspace tabs, the tree rows of a workspace are its open tabs in
  // strip order, then its live conversations without a tab.
  const treeTabs = useMemo(() => {
    if (!featureFlags.workspaceTabs) return null;
    // Before the tab facts load, the workspaces show no rows. They never
    // show the history rows first and then jump to the tab rows.
    const stripsByWorkspace = new Map<string, string[]>();
    if (!workspaceTabsSnapshot.facts.complete) {
      return { stripsByWorkspace, liveConversationIds: new Set<string>() };
    }
    for (const workspaceId of workspaceTabsSnapshot.facts.workspaces.keys()) {
      const ids = stripView(
        workspaceTabsSnapshot.tabs,
        workspaceTabsSnapshot.facts,
        workspaceId,
      ).keys.flatMap((key) => {
        const parsed = parseTabKey(key);
        return parsed?.kind === "conversation" ? [parsed.id] : [];
      });
      if (ids.length > 0) stripsByWorkspace.set(workspaceId, ids);
    }
    return { stripsByWorkspace, liveConversationIds };
  }, [
    featureFlags.workspaceTabs,
    liveConversationIds,
    workspaceTabsSnapshot.facts,
    workspaceTabsSnapshot.tabs,
  ]);
  const selectTreeWorkspaceRef = useRef<
    (projectId: number, workspaceId: string) => Promise<void>
  >(async () => undefined);
  // The row menu actions of the tree (stage S7). Stable wrappers call the
  // functions of the latest render.
  type TreeActions = NonNullable<ThreadSidebarProjectTree["actions"]>;
  const treeActionImplRef = useRef<
    Omit<TreeActions, "newAgentHere" | "importSessionsHere"> & {
      newAgentHere: (workspaceId: string) => Promise<void>;
      importSessionsHere: (workspaceId: string) => Promise<void>;
    }
  >(null!);
  treeActionImplRef.current = {
    closeConversationTab: async (conversationId) => {
      await closeWorkspaceTab(conversationTabKey(conversationId));
    },
    archiveConversation,
    setConversationUnread,
    newAgentHere: async (workspaceId) => {
      showWorkspace(workspaceId);
      if (featureFlags.agentChat) {
        await startAgentChat(defaultAgentKind);
        return;
      }
      await startAgentTab(defaultAgentKind);
    },
    newTerminalHere: newTerminalInWorkspace,
    importSessionsHere: async (workspaceId) => {
      showWorkspace(workspaceId);
      openImportSessions(workspaceId);
    },
    openWorkspaceIn: (workspaceId, target) => ipc.workspace.openIn({ workspaceId, target }),
    setWorkspacePinned: setWorkspacePinnedFromTree,
    inspectWorkspace: async (projectId, workspaceId) =>
      (await ipc.workspace.list({ projectId })).find((item) => item.id === workspaceId) ?? null,
    openTerminalCount,
    removeWorktree: removeWorktreeFromTree,
    removeProject: removeProjectFromTree,
    listBaseRefs: (projectId) => ipc.workspace.listBaseRefs({ projectId }),
    createWorktree: createWorktreeFromTree,
  };
  const treeActions = useMemo<TreeActions>(() => {
    const call = treeActionImplRef;
    return {
      closeConversationTab: (id) => call.current.closeConversationTab(id),
      archiveConversation: (id) => call.current.archiveConversation(id),
      setConversationUnread: (id, unread) => call.current.setConversationUnread(id, unread),
      newAgentHere: featureFlags.workspaceTabs
        ? (workspaceId) => call.current.newAgentHere(workspaceId)
        : null,
      newTerminalHere: (projectId, workspaceId) =>
        call.current.newTerminalHere(projectId, workspaceId),
      importSessionsHere: featureFlags.workspaceTabs
        ? (workspaceId) => call.current.importSessionsHere(workspaceId)
        : null,
      openWorkspaceIn: (workspaceId, target) => call.current.openWorkspaceIn(workspaceId, target),
      setWorkspacePinned: (workspaceId, pinned) =>
        call.current.setWorkspacePinned(workspaceId, pinned),
      inspectWorkspace: (projectId, workspaceId) =>
        call.current.inspectWorkspace(projectId, workspaceId),
      openTerminalCount: (scope) => call.current.openTerminalCount(scope),
      removeWorktree: (workspaceId) => call.current.removeWorktree(workspaceId),
      removeProject: (projectId) => call.current.removeProject(projectId),
      listBaseRefs: (projectId) => call.current.listBaseRefs(projectId),
      createWorktree: (projectId, request) => call.current.createWorktree(projectId, request),
    };
  }, [featureFlags.workspaceTabs]);
  const sidebarProjectTree = useMemo(
    () =>
      featureFlags.projectTree
        ? {
            workspaces: workspaceOverview,
            currentWorkspaceId: treeWorkspaceId,
            tabs: treeTabs,
            projectsLoaded,
            onSelectWorkspace: (projectId: number, workspaceId: string) => {
              void selectTreeWorkspaceRef.current(projectId, workspaceId);
              if (window.matchMedia("(max-width: 767px)").matches) {
                setSidebarCollapsed(true);
              }
            },
            actions: treeActions,
            settings: projectTreeSettings,
          }
        : null,
    [
      featureFlags.projectTree,
      projectTreeSettings,
      projectsLoaded,
      treeActions,
      treeTabs,
      treeWorkspaceId,
      workspaceOverview,
    ],
  );
  const activeEnvironmentConfigPath =
    selectedWorkspace?.localEnvironmentConfigPath ??
    selectedEnvironmentConfigPath;
  const activeLocalEnvironment = localEnvironments.find(
    (environment) =>
      environment.configPath === activeEnvironmentConfigPath &&
      environment.config &&
      !environment.error,
  );
  const actionPlatform = currentActionPlatform();
  // Rust finds an action by its index in the file, so keep that index.
  const localEnvironmentActions =
    activeLocalEnvironment?.config?.actions
      .map((action, index) => ({ action, index }))
      .filter(
        ({ action }) => !action.platform || action.platform === actionPlatform,
      ) ?? [];
  const activeAgentMode = currentConversation
    ? currentConversation.agentMode
    : draftAgentMode;
  const activeWorkflowMode = currentConversation
    ? currentConversation.workflowMode
    : draftWorkflowMode;
  function approvalPolicyForConversation(
    conversation: ConversationSummary,
  ): ApprovalPolicy {
    const project =
      projects.find((item) => item.id === conversation.projectId) ?? null;
    return effectivePolicy(
      conversation.approvalPolicyOverride ?? project?.approvalPolicy ?? null,
      conversationDefaultsRef.current.approvalPolicy,
      project?.trustLevel ?? null,
    );
  }

  const effectiveApprovalPolicy = effectivePolicy(
    (currentConversation
      ? currentConversation.approvalPolicyOverride
      : draftApprovalPolicy) ??
      composerProject?.approvalPolicy ??
      null,
    conversationDefaultsRef.current.approvalPolicy,
    composerProject?.trustLevel ?? null,
  );
  // A guided task pins its conversation to read-only access. The composer
  // shows that access locked, and /mode cannot change it either.
  const accessModeLocked =
    currentConversation?.approvalPolicyOverride === "read_only";
  const accessModeLockedReason = t(
    "This conversation stays read-only. Start a new conversation to choose another access mode.",
  );
  const agentModeAvailable = agentCapabilities?.sandboxAvailable ?? false;
  const agentModeStatus =
    agentCapabilities?.message ?? t("Checking sandbox availability");
  const toolCalls = currentConversationId
    ? (toolCallsByConversation[currentConversationId] ?? [])
    : [];
  const savedToolCalls = currentConversationId
    ? (savedToolCallsByConversation[currentConversationId] ?? EMPTY_SAVED_TOOL_CALLS)
    : EMPTY_SAVED_TOOL_CALLS;
  const taskPlan = currentConversationId
    ? (taskPlansByConversation[currentConversationId] ?? null)
    : null;
  const subagents = currentConversationId
    ? (subagentsByConversation[currentConversationId] ?? [])
    : [];
  const noticeConversationId = currentConversationId ?? NEW_THREAD;
  // A detached draft turn (the user asked for a fresh view while it was
  // still running) keeps its NEW_THREAD keys until a conversation id adopts
  // them. The fresh draft must not render that turn's terminal state.
  const newThreadTurnDetached =
    currentConversationId === null &&
    conversationTurnState(null)?.pendingNewTurn?.freshViewRequested === true;
  const storedNotices = currentConversationId
    ? (noticesByConversation[currentConversationId] ?? EMPTY_NOTICES)
    : newThreadTurnDetached
      ? EMPTY_NOTICES
      : (noticesByConversation[NEW_THREAD] ?? EMPTY_NOTICES);
  const openingNoticeText = terminalOpeningNotice(
    newThreadTurnDetached
      ? IDLE_TERMINAL_OPENING
      : terminalOpeningByConversation[noticeConversationId] ??
          IDLE_TERMINAL_OPENING,
  );
  const notices = openingNoticeText
    ? [
        ...storedNotices,
        {
          id: `terminal-opening-${noticeConversationId}`,
          text: openingNoticeText,
          createdAt: new Date().toISOString(),
        },
      ]
    : storedNotices;
  const terminalHandoffNotice = [...notices]
    .reverse()
    .find(
      (notice) =>
        [
          "Opening terminal…",
          conversationHandoffNotice("gui", "terminal_embedded"),
        ].includes(notice.text) ||
        notice.text.startsWith("Terminal failed to open —"),
    );
  const activeCompaction = currentConversationId
    ? (compactionsByConversation[currentConversationId] ?? null)
    : null;
  const pendingApproval = currentConversationId
    ? (pendingApprovals[currentConversationId] ?? null)
    : null;
  const visibleQueuedMessages = useMemo(
    () =>
      queuedMessages.filter(
        (item) =>
          item.conversationId === currentConversationId ||
          item.conversationId === null ||
          (item.conversationId === NEW_THREAD && currentConversationId === null),
      ),
    [currentConversationId, queuedMessages],
  );
  // A message that its terminal did not take waits in the composer or in the
  // held queue. Both must stay in view under the ended terminal.
  const unsentUnderTerminal = !shellTabVisible && currentConversationId !== null &&
    (terminalLeftMessage(terminalOpeningByConversation[currentConversationId]) ||
      (heldQueueConversationIds.has(currentConversationId) &&
        queuedMessages.some((item) => item.conversationId === currentConversationId)));
  const turnDiffs = currentConversationId
    ? (turnDiffsByConversation[currentConversationId] ?? [])
    : [];

  // The current project can replace the app theme (flag perProjectTheme).
  const themeProjectId =
    featureFlags.workspaceTabs && navigation.kind === "workspace"
      ? ((workspaceOverview.find((workspace) => workspace.id === navigation.workspaceId) ??
          workspaces.find((workspace) => workspace.id === navigation.workspaceId))?.projectId ??
        null)
      : currentConversation
        ? (currentConversation.projectId ?? null)
        : selectedProjectId;
  const themeProject =
    themeProjectId === null ? null : (projects.find((project) => project.id === themeProjectId) ?? null);
  const themeProjectRoot = themeProject?.rootPath ?? null;
  const projectTheme = useMemo(
    () =>
      featureFlags.perProjectTheme && themeProjectRoot !== null
        ? resolveProjectTheme(
            projectThemeChoice(projectThemes, { rootPath: themeProjectRoot }),
            customPalettes,
          )
        : null,
    [customPalettes, featureFlags.perProjectTheme, projectThemes, themeProjectRoot],
  );
  const appliedPalette = projectTheme ? projectTheme.palette : activeTheme;
  const fixedAppearance = projectTheme?.appearance ?? activeTheme?.appearance;

  // A layout effect: a switch to a project with its own palette paints once,
  // with the new palette.
  useLayoutEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

    function syncTheme() {
      const nextResolvedTheme = fixedAppearance ?? resolveThemePreference(
        themePreference,
        mediaQuery.matches,
      );
      setResolvedTheme(nextResolvedTheme);
      applyDocumentTheme(themePreference, nextResolvedTheme, appliedPalette);
    }

    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, themePreference);
    } catch {
      // Theme persistence is best effort; the DOM class is still applied.
    }

    syncTheme();

    if (fixedAppearance || themePreference !== "system") {
      return undefined;
    }

    mediaQuery.addEventListener("change", syncTheme);
    return () => mediaQuery.removeEventListener("change", syncTheme);
  }, [themePreference, appliedPalette, fixedAppearance]);

  useEffect(() => {
    const resolved = resolveLanguagePreference(
      languagePreference,
      readSystemLanguageTags(),
    );
    setActiveLocale(resolved);
    writeLanguagePreference(languagePreference);
    document.documentElement.lang = getLocaleDefinition(resolved).htmlLang;

    if (languagePreference !== "system") return undefined;

    function syncSystemLanguage() {
      const nextLocale = resolveLanguagePreference(
        "system",
        readSystemLanguageTags(),
      );
      setActiveLocale(nextLocale);
      document.documentElement.lang = getLocaleDefinition(nextLocale).htmlLang;
    }

    window.addEventListener("languagechange", syncSystemLanguage);
    return () =>
      window.removeEventListener("languagechange", syncSystemLanguage);
  }, [languagePreference]);

  // Native code keeps the UI language for list version 2 (ADR 0022). The
  // effect above sets the first locale, so this one runs after it.
  useEffect(() => {
    const sendLocale = () => void setAnalyticsLocale(getActiveLocale());
    sendLocale();
    return subscribeActiveLocale(sendLocale);
  }, []);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 767px)");
    const collapseForNarrowShell = (event: MediaQueryListEvent) => {
      if (event.matches) {
        setSidebarCollapsed(true);
      }
    };
    mediaQuery.addEventListener("change", collapseForNarrowShell);
    return () =>
      mediaQuery.removeEventListener("change", collapseForNarrowShell);
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      document.documentElement.classList.remove("theme-loading");
    });
    return () => window.cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    applyUiFontSize(readUiFontSize(), { persist: false });
  }, []);

  // Rust checks for updates (ADR 0012). Before an update restart, the
  // frontend sends its pending analytics.
  useEffect(() => appUpdateStore.registerFlush(() => flushAnalytics()), []);

  useEffect(function flushAnalyticsWhenVisible() {
    function flushWhenVisible() {
      if (document.visibilityState === "visible") {
        void flushAnalytics();
      }
    }

    void flushAnalytics();
    document.addEventListener("visibilitychange", flushWhenVisible);
    return () =>
      document.removeEventListener("visibilitychange", flushWhenVisible);
  }, []);

  useEffect(() => {
    function refreshGateOnFocus() {
      // The gate, the status and the model list share one read, so each
      // command runs once. The CLI probes are slow, even off the main thread.
      void refreshConnectGateAndModels("focus");
    }

    const refreshTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") refreshGateOnFocus();
    }, 5 * 60 * 1000);
    window.addEventListener("focus", refreshGateOnFocus);
    return () => { window.removeEventListener("focus", refreshGateOnFocus); window.clearInterval(refreshTimer); };
  }, []);

  useEffect(() => {
    setGateNowMs(Date.now());
  }, [status.account]);

  // A payment issue never opens a modal (ADR 0021). Settings > Account
  // shows the inline payment card with the "Fix payment" button.

  async function refreshStatus(
    read: Promise<StatusState> = readStatusState(),
  ) {
    try {
      const nextStatus = await read;
      setStatus((current) => mergeStatusState(current, nextStatus));
    } catch (error) {
      // A failed read does not change the known account or connection state.
      setStatus((current) => ({ ...current, error: errorMessage(error) }));
    }
  }

  async function refreshAccountEntitlements() {
    try {
      const account = await ipc.auth.refreshEntitlements();
      setStatus((current) => ({ ...current, account, error: null }));
    } catch (error) {
      setStatus((current) => ({ ...current, error: errorMessage(error) }));
    }
  }

  async function refreshSavingsTotals() {
    lastTodayDateRef.current = localDateKey();
    try {
      const [totals, today, week, activity] = await Promise.all([
        readSavingsTotals(),
        readSavingsToday(),
        readSavingsWeek(),
        readDailyTokenActivity(tokenActivitySinceIso()),
      ]);
      setSavingsTotals(totals);
      setTodaySavings(today);
      setWeeklySavings(week);
      setDailyTokenActivity(activity);
    } catch (error) {
      setStatus((current) => ({ ...current, error: errorMessage(error) }));
    }
  }

  async function loadAgentCapabilities() {
    try {
      setAgentCapabilities(await ipc.chat.agentCapabilities());
    } catch (error) {
      setAgentCapabilities({
        platform: "unknown",
        sandboxAvailable: false,
        message: errorMessage(error),
      });
    }
  }

  async function loadConversations() {
    const ticket = ++conversationReadClock.current;
    const rows = await ipc.storage.listConversations();
    // Even a still-pending newer read supersedes this snapshot.
    if (ticket !== conversationReadClock.current) return conversationsRef.current;
    replaceConversations(rows);
    // The decision belongs to the conversation, not to the refresh that
    // the attempt started. Only a current read issued after IPC settled
    // can publish the exact route and remove its hold, without dispatch.
    for (const row of rows) {
      const settled = settledSubscriptionRoutes.current.get(row.id);
      if (!settled || ticket <= settled.afterRead || !matchesChatSubscriptionRoute(row, settled.expected)) continue;
      publishSavedChatRoute(row, { ...settled.settings, agentSessionModel: row.agentSessionModel });
      settledSubscriptionRoutes.current.delete(row.id);
      writeChatRouteHold(browserStorage(), row.id, false);
    }
    return rows;
  }

  async function loadCredentialProfiles() {
    const ticket = connectionReads.start("profiles");
    const profiles = await ipc.storage.listCredentialProfiles();
    writeCredentialProfiles(ticket, profiles);
  }

  function handleCredentialProfileChange(
    credentialProfileId: string | null,
    conversation?: ConversationSummary,
  ) {
    if (conversation) {
      upsertConversationSummary(conversation);
      return;
    }
    setDraftCredentialProfileId(credentialProfileId);
  }

  // Settings > AI connections can connect an agent (Connect, Install &
  // connect, Add account, Sign in to account), so the models reload too.
  function refreshCredentialProfilesAfterSettingsChange(acpCommand?: string) {
    if (acpCommand?.trim()) {
      setTabCloseError((message) => afterAcpSave(message, acpHint, acpCommand));
      setChatBanner((banner) => ({
        ...banner,
        message: afterAcpSave(banner.message, acpHint, acpCommand),
      }));
    }
    void Promise.all([refreshConnectGateAndModels(), loadConversations()]).catch(
      () => undefined,
    );
  }

  function closeSettings() {
    setSettingsOpen(false);
    void loadCredentialProfiles().catch(() => undefined);
  }

  async function refreshAutomationUnreadCount() {
    try {
      setAutomationUnreadCount(
        await ipc.automation.unreadCount(),
      );
    } catch {
      // Automations are additive; a stale unread badge must not block startup.
    }
  }

  async function refreshCustomPrompts(projectRoot: string | null) {
    const requestId = customPromptRequestRef.current + 1;
    customPromptRequestRef.current = requestId;
    try {
      const prompts = await ipc.list.customPrompts({
        projectRoot,
      });
      if (customPromptRequestRef.current === requestId) {
        setCustomPrompts(prompts);
      }
    } catch {
      if (customPromptRequestRef.current === requestId) {
        setCustomPrompts([]);
      }
    }
  }

  function rememberProjectSelection(projectId: number | null) {
    projectSelectionPreferenceRef.current = projectId;
    writeProjectSelectionPreference(projectId);
  }

  function updateSelectedProjectId(projectId: number | null) {
    selectedProjectIdRef.current = projectId;
    setSelectedProjectId(projectId);
    // The funnel counts a project on any path, not only in the guided card.
    if (projectId !== null) void recordAnalyticsEvent("project_selected");
  }

  // The first completed task on any lane (ADR 0018). Native storage
  // deduplicates the event; the flag persists for the next launch.
  function markFirstResult() {
    if (firstResultSeenRef.current) return;
    firstResultSeenRef.current = true;
    setFirstResultSeen(true);
    writeFirstResultSeen();
    void recordAnalyticsEvent("first_task_completed");
  }

  async function loadProjects() {
    const rows = await ipc.project.list();
    setProjects(rows);
    setProjectsLoaded(true);
    setSelectedProjectId((current) => {
      if (current !== null && rows.some((project) => project.id === current)) {
        return current;
      }
      const preference = projectSelectionPreferenceRef.current;
      if (preference === null) {
        return null;
      }
      if (
        typeof preference === "number" &&
        rows.some((project) => project.id === preference)
      ) {
        return preference;
      }
      // The fallback is a guess, not a user pick; persisting it would pin
      // the wrong project for every later launch.
      const fallback = rows[0]?.id ?? null;
      return fallback;
    });
    return rows;
  }

  // The one-time scan of the folder projects from before ADR 0019. It runs
  // after the first project list, once per start, and only with the
  // Projects tree. The tree state marks each scanned root, so a later start
  // scans only the new roots.
  // Terminal adoption (ADR 0020) waits for this scan, so a terminal in a
  // repository of a folder goes to the repository project and not to the
  // folder project.
  const folderScanStartedRef = useRef(false);
  const [folderScanSettled, setFolderScanSettled] = useState(false);
  useEffect(() => {
    if (!projectsLoaded || !featureFlags.projectTree || folderScanStartedRef.current) return;
    folderScanStartedRef.current = true;
    void scanFolderProjectsOnce(projects, projectTreeStateStore.getSnapshot, folderScanDeps())
      .then(async (added) => {
        if (added.length === 0) return;
        await loadProjects();
        await refreshWorkspaceOverview();
      })
      .catch(() => undefined)
      .finally(() => setFolderScanSettled(true));
    // loadProjects reads only setters and refs.
  }, [featureFlags.projectTree, projects, projectsLoaded]);

  // A slow read must not change the workspace of a newer view.
  const workspacesReadRef = useRef(0);
  async function loadWorkspaces(
    projectId: number | null,
    conversationId: string | null,
  ) {
    const read = ++workspacesReadRef.current;
    if (projectId == null) {
      setWorkspaces([]);
      setSelectedWorkspaceId(null);
      return [];
    }
    try {
      const [rows, current] = await Promise.all([
        ipc.workspace.list({ projectId }),
        conversationId
          ? ipc.workspace.current({
              conversationId,
            })
          : Promise.resolve(null),
      ]);
      if (read !== workspacesReadRef.current) return rows;
      setWorkspaces(rows);
      const pending = pendingWorkspaceSelectionRef.current;
      const pendingId =
        pending?.projectId === projectId &&
        rows.some((workspace) => workspace.id === pending.workspaceId)
          ? pending.workspaceId
          : null;
      if (pending?.projectId === projectId) pendingWorkspaceSelectionRef.current = null;
      setSelectedWorkspaceId((selected) => {
        const next =
          current?.id ??
          pendingId ??
          (selected && rows.some((workspace) => workspace.id === selected)
            ? selected
            : rows.find((workspace) => workspace.kind === "primary")?.id ??
              rows[0]?.id ??
              null);
        selectedWorkspaceIdRef.current = next;
        return next;
      });
      setWorkspaceError(null);
      return rows;
    } catch (error) {
      if (read !== workspacesReadRef.current) return [];
      setWorkspaces([]);
      setSelectedWorkspaceId(null);
      setWorkspaceError(errorMessage(error));
      return [];
    }
  }

  async function loadLocalEnvironments(projectId: number | null) {
    if (projectId !== environmentProjectIdRef.current) return null;
    // A slow answer must not replace the list of a later request.
    const request = ++localEnvironmentsRequestRef.current;
    if (projectId == null) {
      setLocalEnvironments([]);
      setSelectedEnvironmentConfigPath(null);
      return null;
    }
    try {
      const rows = await ipc.local.environmentList({ projectId });
      if (request !== localEnvironmentsRequestRef.current) return null;
      setLocalEnvironments(rows);
      // Repository files can run scripts, so only a stored user choice selects one.
      setSelectedEnvironmentConfigPath(
        resolveLocalEnvironmentSelection(
          readLocalEnvironmentSelection(projectId, window.localStorage),
          rows,
        ),
      );
      return request;
    } catch (error) {
      if (request !== localEnvironmentsRequestRef.current) return null;
      setLocalEnvironments([]);
      setSelectedEnvironmentConfigPath(null);
      setWorkspaceError(errorMessage(error));
      return null;
    }
  }

  // The files can change on disk at any time, so a picker reads them again
  // when it opens.
  function handleWorkspaceSwitcherOpenChange(open: boolean) {
    setWorkspaceSwitcherOpen(open);
    if (open) void loadLocalEnvironments(composerProject?.id ?? null);
  }

  async function openLocalEnvironments() {
    // The read below can take a while; a focus moved meanwhile is not the trigger.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // The panel copies the selected file into its form when it opens.
    const request = await loadLocalEnvironments(composerProject?.id ?? null);
    if (request !== localEnvironmentsRequestRef.current) return;
    localEnvironmentsOpenerRef.current = opener;
    setLocalEnvironmentsOpen(true);
  }

  async function loadWorkspaceBaseRefs(projectId: number | null) {
    if (projectId == null) {
      setWorkspaceBaseRefs(["HEAD"]);
      setSelectedWorktreeBaseRef("HEAD");
      return;
    }
    try {
      const refs = await ipc.workspace.listBaseRefs({
        projectId,
      });
      const nextRefs = refs.length > 0 ? refs : ["HEAD"];
      setWorkspaceBaseRefs(nextRefs);
      setSelectedWorktreeBaseRef((current) =>
        nextRefs.includes(current) ? current : "HEAD",
      );
    } catch (error) {
      setWorkspaceBaseRefs(["HEAD"]);
      setSelectedWorktreeBaseRef("HEAD");
      setWorkspaceError(errorMessage(error));
    }
  }

  async function loadBranchStatus(
    projectId: number | null,
    workspaceId: string | null = selectedWorkspaceIdRef.current,
  ) {
    const read = ++branchReadRef.current;
    if (projectId == null) {
      setBranchStatus(null);
      setChatBranchStatus(null);
      return;
    }
    try {
      const status = await ipc.project.gitStatus({ id: projectId, workspaceId });
      if (read !== branchReadRef.current) return;
      setBranchStatus(status);
      setChatBranchStatus({ projectId, workspaceId, branch: status.branch ?? null });
      setPrMessage(null);
    } catch (error) {
      if (read !== branchReadRef.current) return;
      setChatBranchStatus(null);
      setBranchStatus({
        isGitRepo: false,
        branch: null,
        defaultBranch: null,
        clean: null,
        warning: errorMessage(error),
      });
    }
  }

  // Loads the data of one conversation. Only openConversation calls it
  // without a navigation generation, and only openConversation shows the
  // conversation (onApplied).
  async function loadMessages(
    conversationId: string,
    options: {
      preserveToolCalls?: boolean;
      navigationGeneration?: number;
      handoffRefresh?: { confirm: () => Promise<boolean>; applyRoute: () => boolean };
      replyEffort?: { text: string; effort: string; startedAt: number };
      onApplied?: () => void;
    } = {},
  ) {
    setUnviewedConversationIds((current) =>
      clearConversationUnviewed(current, conversationId),
    );
    const clearChatError = captureChatError(conversationId);
    const startsNavigation = options.navigationGeneration === undefined;
    if (startsNavigation && conversationId !== currentConversationIdRef.current) {
      setDotOpen(false);
      // The stored access of the conversation can change outside this view
      // (a read-only pin, another window). The composer shows the one the
      // backend applies, so opening it reads the summary again.
      void loadConversations().catch(() => undefined);
    }
    pendingConversationLoadRef.current = conversationId;
    const navigationGeneration =
      options.navigationGeneration ?? beginNavigation();
    const pendingNavigation = startsNavigation
      ? { conversationId, generation: navigationGeneration }
      : null;
    if (pendingNavigation) {
      pendingConversationNavigationRef.current = pendingNavigation;
    }
    try {
      const [
        rows,
        persistedTurnDiffs,
        persistedToolCalls,
        persistedTaskPlan,
        persistedSubagents,
        persistedCompaction,
        pendingHandoff,
      ] = await Promise.all([
        ipc.storage.getMessages({
          conversationId,
        }),
        ipc.chat.listTurnDiffs({
          conversationId,
        }),
        // The messages must open also when the command history does not load.
        ipc.chat.listTurnToolCalls({ conversationId }).catch((error) => {
          console.error("Command history load failed", error);
          return null;
        }),
        ipc.storage.getConversationTaskPlan({
          conversationId,
        }),
        ipc.chat.listSubagents({
          conversationId,
        }),
        ipc.storage.getLatestConversationCompaction({ conversationId }),
        runningTurnKeyForView(conversationId) || reattachedHandoffs.current.has(conversationId)
          ? null : ipc.agent.sessionPendingHandoff({ conversationId }).catch(() => undefined),
      ]);
      if (!navigationIsCurrent(navigationGeneration)) return null;
      if (options.handoffRefresh && (!await options.handoffRefresh.confirm() ||
          !navigationIsCurrent(navigationGeneration) || !options.handoffRefresh.applyRoute())) return null;
      const reply = rows[rows.length - 1];
      const reported = options.replyEffort;
      // Old replies do not store effort. Label only this confirmed reply.
      if (reported && reply?.role === "assistant" && !reply.error &&
          reply.content === reported.text && Date.parse(reply.createdAt) >= reported.startedAt) {
        const efforts = replyEffortsRef.current;
        efforts.set(reply.id, reported.effort);
        if (efforts.size > 512) efforts.delete(efforts.keys().next().value!);
      }
      const streamBuffer = conversationTurnStore
        .getSnapshot()
        .streamBuffersByConversation.get(conversationId);
      setMessages(
        mergePersistedMessagesWithStream(
          rows,
          conversationId,
          streamBuffer,
        ),
      );
      if (pendingHandoff !== null && !reattachedHandoffs.current.has(conversationId) &&
          !runningTurnKeyForView(conversationId)) {
        // A failed read is unknown. Wait for a descriptor before enabling Stop.
        setReattachedHandoff(conversationId, { pending: pendingHandoff ?? null, stopRequested: null, refreshing: false });
        // Keep Send, Retry and Edit off until the native claim ends. A
        // completion event can be lost during the reload, so read the claim.
        watchReattachedHandoff(conversationId);
      }
      markMessagesConversation(conversationId);
      if (!runningTurnKeyForView(conversationId)) {
        const turnScopes = new Set(persistedTurnDiffs.map(({ turnId }) =>
          turnReviewScope(conversationId, turnId)));
        reviewCommentStore.prune((key) =>
          isConversationReviewComment(key, conversationId) &&
          !turnScopes.has(key.split("\0", 1)[0]),
        );
      }
      conversationTurnStore.loadPersistedTurnDiffs(
        conversationId,
        persistedTurnDiffs,
      );
      if (persistedToolCalls) {
        setSavedToolCallsByConversation((current) => ({
          ...current,
          [conversationId]: persistedToolCalls,
        }));
      }
      setTaskPlansByConversation((current) => {
        const next = { ...current };
        if (persistedTaskPlan) {
          next[conversationId] = persistedTaskPlan;
        } else {
          delete next[conversationId];
        }
        return next;
      });
      setSubagentsByConversation((current) => ({
        ...current,
        [conversationId]: persistedSubagents,
      }));
      setCompactionsByConversation((current) => {
        const next = { ...current };
        if (persistedCompaction) {
          next[conversationId] = persistedCompaction;
        } else {
          delete next[conversationId];
        }
        return next;
      });
      switchComposerDraft(conversationId);
      options.onApplied?.();
      clearChatError(null);

      const conversation = conversationsRef.current.find(
        (item) => item.id === conversationId,
      );
      if (conversation) {
        const requestSettings = requestSettingsForConversation(conversation, false);
        if (modelCatalogAcceptedRef.current) {
          conversationRequestSettingsRef.current.set(
            conversationId,
            requestSettings,
          );
          provisionalConversationSettingsRef.current = null;
        } else {
          // No model read has published a catalog yet. Do not store a
          // model of the fallback list: the catalog resolves the saved
          // model when it comes.
          provisionalConversationSettingsRef.current = conversationId;
        }
        setSelectedModel(requestSettings.model);
        setSelectedEffort(requestSettings.effort);
        // Follow the conversation's project on screen, but do not persist:
        // the stored preference records only explicit project picks. A
        // conversation load here would otherwise overwrite it on every
        // navigation and the app would reopen on the wrong project.
        const conversationProjectId = conversation.projectId ?? null;
        setSelectedProjectId(conversationProjectId);
      }
      if (conversation?.projectId) {
        const reportChatError = captureChatError(conversationId);
        void ipc.project.open({ id: conversation.projectId })
          .then(() => loadProjects())
          .catch((error) => {
            // The chat still works; the user must see the project problem.
            console.error("project_open failed on conversation load", error);
            reportChatError(errorMessage(error));
          });
      }
      return rows;
    } finally {
      if (pendingConversationNavigationRef.current === pendingNavigation) {
        pendingConversationNavigationRef.current = null;
      }
      if (pendingConversationLoadRef.current === conversationId) {
        pendingConversationLoadRef.current = null;
      }
    }
  }

  async function loadSubagents(conversationId: string) {
    const threads = await ipc.chat.listSubagents({
      conversationId,
    });
    setSubagentsByConversation((current) => ({
      ...current,
      [conversationId]: threads,
    }));
    return threads;
  }

  const acpLabel = featureFlags.acpProvider ? t("ACP agent (experimental)") : undefined;
  useEffect(() => {
    const catalog = modelsRef.current;
    if (catalog.find((model) => model.agentBackend === "acp_session")?.label === acpLabel) return;
    const next = withAcpChatModel(catalog, acpLabel);
    modelsRef.current = next;
    setModels(next);
  }, [acpLabel]);

  function startModelRead() {
    const ticket = connectionReads.start("models", "accounts", "profiles", "terminalLanes");
    pendingModelReadRef.current = ticket;
    return ticket;
  }

  function endModelRead(ticket: number) {
    if (pendingModelReadRef.current === ticket) pendingModelReadRef.current = null;
  }

  function publishModels(
    ticket: number,
    { modelRows, laneOptions, probe, auth, profiles }: Omit<ModelInputsRead, "probe"> & {
      probe: AgentSessionProbe | null;
    },
  ) {
    if (!connectionReads.isLatest("models", ticket)) return false;
    if (!writeAgentAccounts(ticket, laneOptions, probe, profiles)) return false;
    // Publish the catalog with the lanes that can release the gate. Update
    // the ref now so conversation restore does not wait for a render.
    const nativeModels = modelRows.length > 0 ? modelRows : defaultModels;
    const nextModels = withAcpChatModel(
      composerModelsWithAgentSessions(nativeModels, laneOptions, probe),
      featureFlagStore.getSnapshot().acpProvider ? t("ACP agent (experimental)") : undefined,
    );
    modelContextRef.current = { laneOptions, auth };
    modelsRef.current = nextModels;
    setModels(nextModels);
    modelCatalogAcceptedRef.current = true;
    resolveProvisionalConversationSettings();
    return true;
  }

  // A conversation that opened before the first catalog keeps its saved
  // model until a catalog can resolve it. A choice of the user in the
  // composer stores settings for the conversation, and these win here.
  function resolveProvisionalConversationSettings() {
    const conversationId = provisionalConversationSettingsRef.current;
    provisionalConversationSettingsRef.current = null;
    if (!conversationId || conversationId !== currentConversationIdRef.current) return;
    const conversation = conversationsRef.current.find((item) => item.id === conversationId);
    if (!conversation) return;
    const requestSettings = requestSettingsForConversation(conversation, false);
    conversationRequestSettingsRef.current.set(conversationId, requestSettings);
    setSelectedModel(requestSettings.model);
    setSelectedEffort(requestSettings.effort);
  }

  function reconcileModelDefaults(keepDraftModel = false) {
    const context = modelContextRef.current;
    if (!context) return;
    const { laneOptions, auth } = context;
    const nextConnections = connectGateConnections(laneOptions, credentialProfilesRef.current);
    const nextVisibleModels = visibleComposerModels(modelsRef.current, {
      inTerminal: false,
      agentBackend: null,
      directApiModelsAvailable:
        nextConnections.openai || nextConnections.anthropic,
    });
    const currentDefaults = conversationDefaultsRef.current;
    const nextDefaults = resolveConversationDefaults(
      {
        defaultModel: hasExplicitDefaultModelRef.current ? currentDefaults.model : null,
        defaultEffort: currentDefaults.effort,
        defaultAgentMode: currentDefaults.agentMode,
        defaultApprovalPolicy: currentDefaults.approvalPolicy,
        defaultFastMode: currentDefaults.fastMode,
      },
      nextVisibleModels,
      nextConnections,
      auth,
    );
    if (!nextDefaults) return;
    conversationDefaultsRef.current = nextDefaults;
    const useHydratedDefaults = pendingModelHydrationRef.current;
    pendingModelHydrationRef.current = false;
    const draft = currentConversationIdRef.current === null;
    if (draft && (useHydratedDefaults || (!keepDraftModel && !hasExplicitDefaultModelRef.current))) {
      setSelectedModel(nextDefaults.model);
      if (useHydratedDefaults) setSelectedEffort(nextDefaults.effort);
    } else {
      setSelectedModel((current) =>
        nextVisibleModels.some((model) => model.id === current) ? current : nextDefaults.model,
      );
    }
  }

  useEffect(() => {
    let cancelled = false;

    async function loadStatus() {
      try {
        const nextStatus = await readStatusState();
        if (!cancelled) {
          setStatus((current) => mergeStatusState(current, nextStatus));
        }
      } catch (error) {
        // Like refreshStatus: a failed read on startup or on the 5 s timer
        // keeps the last good state and only shows the error. A cleared
        // account unmounts the connection screen and stops an active login.
        if (!cancelled) {
          setStatus((current) => ({ ...current, error: errorMessage(error) }));
        }
      }
    }

    function tickStatus() {
      void loadStatus();
      if (localDateKey() !== lastTodayDateRef.current) {
        void refreshSavingsTotals();
      }
    }

    function refreshEntitlements() {
      void refreshAccountEntitlements();
    }

    void loadStatus().then(() => {
      if (!cancelled) {
        refreshEntitlements();
      }
    });
    void refreshSavingsTotals();
    const statusInterval = window.setInterval(tickStatus, 5000);
    const entitlementInterval = window.setInterval(
      refreshEntitlements,
      4 * 60 * 60 * 1000,
    );

    return () => {
      cancelled = true;
      window.clearInterval(statusInterval);
      window.clearInterval(entitlementInterval);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadInitialData() {
      const ticket = startModelRead();
      const agentAccounts = readAgentAccounts();
      try {
        const [
          modelRead,
          preferences,
          accounts,
          auth,
          conversationRows,
        ] = await Promise.all([
          ipc.chat.listModels().then(
            (value) => ({ status: "fulfilled", value }) as const,
            (reason: unknown) => ({ status: "rejected", reason }) as const,
          ),
          ipc.preferences.get().catch(() => null),
          agentAccounts,
          ipc.auth.credentialStatus().catch(() => null),
          loadConversations(),
          loadProjects(),
          refreshSavingsTotals(),
          loadAgentCapabilities(),
          refreshAutomationUnreadCount(),
        ]);
        if (cancelled) {
          return;
        }
        // Preferences are independent of the catalog read. Apply them even
        // when focus or the wallet has already published a newer catalog.
        const useHydratedDefaults = !hasExplicitDefaultModelRef.current;
        const current = conversationDefaultsRef.current;
        if (useHydratedDefaults) {
          hasExplicitDefaultModelRef.current = preferences?.defaultModel != null;
          pendingModelHydrationRef.current = true;
        }
        conversationDefaultsRef.current = {
          model: useHydratedDefaults ? preferences?.defaultModel ?? current.model : current.model,
          effort: useHydratedDefaults ? preferences?.defaultEffort ?? current.effort : current.effort,
          agentMode: newConversationTools(preferences?.defaultAgentMode),
          approvalPolicy: preferences?.defaultApprovalPolicy ?? null,
          fastMode: preferences?.defaultFastMode ?? false,
        };
        if (modelRead.status === "fulfilled") {
          publishModels(ticket, {
            modelRows: modelRead.value,
            laneOptions: accounts.laneOptions.status === "fulfilled" ? accounts.laneOptions.value : [],
            probe: accounts.probe.status === "fulfilled" ? accounts.probe.value : null,
            auth,
            profiles: accounts.profiles.status === "fulfilled" ? accounts.profiles.value : null,
          });
        } else if (connectionReads.isLatest("models", ticket)) {
          void publishAgentAccounts(ticket, agentAccounts);
          captureChatError()(errorMessage(modelRead.reason));
        }
        endModelRead(ticket);
        if (pendingModelReadRef.current === null) reconcileModelDefaults();
        setDraftAgentMode(conversationDefaultsRef.current.agentMode);
        setDraftApprovalPolicy(preferences?.defaultApprovalPolicy ?? null);
        setDraftFastMode(preferences?.defaultFastMode ?? false);
        setShortcutOverrides(preferences?.keyboardShortcuts ?? {});
        setShowDotShortcut(dotShortcutVisible(preferences));
        setHeadroomEnabled(preferences?.headroomEnabled ?? false);
        const savedHeldQueues = await ipc.storage.listHeldQueues().catch(() => []);
        if (!cancelled) {
          restoreHeldQueues(
            savedHeldQueues,
            new Set(conversationRows.map((conversation) => conversation.id)),
          );
          restoreReturnedMessages(conversationRows);
        }
        const lastActiveConversationId = resolveLastActiveConversationId(
          readLastActiveConversationId(window.localStorage),
          conversationRows.map((conversation) => conversation.id),
        );
        const conversationIdToLoad = conversationIdToRestore({
          lastActiveConversationId,
          replayOnboarding: ONBOARDING_REPLAY_ENABLED,
        });
        // With workspace tabs, the tab restore picks the first view once
        // the tab facts are complete.
        if (conversationIdToLoad && !featureFlagStore.getSnapshot().workspaceTabs) {
          await openConversation(conversationIdToLoad);
        }
      } catch (error) {
        if (!cancelled) {
          void publishAgentAccounts(ticket, agentAccounts);
          captureChatError()(errorMessage(error));
        }
      } finally {
        endModelRead(ticket);
        if (!cancelled) {
          setInitialDataLoaded(true);
        }
      }
    }

    void loadInitialData();

    return () => {
      cancelled = true;
    };
  }, []);

  // This listener registers once for the app lifetime. A re-registration
  // opens an async gap that can drop deltas and terminal events.
  useEffect(() => {
    void conversationTurnStore.connect().catch((error) =>
      captureChatError()(errorMessage(error)),
    );

    return () => {
      conversationTurnStore.disconnect();
    };
  }, []);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    void ipc.events.listen<Automation>("automation_due", (payload) => {
      void runDueAutomation(payload);
    }).then((listener) => {
      if (disposed) listener();
      else unlisten = listener;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    void ipc.tray.setLabels({labels: {
      today: t("Saved today: {amount}", {amount:"{amount}"}),
      total: t("Saved all time: {amount}", {amount:"{amount}"}),
      quota: t("{provider} {window}: {percent}% left · resets in {reset}", {provider:"{provider}",window:"{window}",percent:"{percent}",reset:"{reset}"}),
      unavailable: t("{provider} {window}: unavailable", {provider:"{provider}",window:"{window}"}),
      checked: t("Last checked: {time}", {time:"{time}"}),
      loading: t("Loading usage…"),
      newChat: t("New chat"), show: t("Show Halv"), quit: t("Quit Halv"), stop: t("Quit and Stop Agents"),
    }}).catch(error => console.warn("Tray labels could not be updated", error));
  }, [t]);

  // "How Halv estimates savings" links in the meter and the drawer.
  useEffect(() => {
    const openSavingsMethodPage = () => {
      setSavingsDrawerOpen(false);
      setSettingsSavingsMethodFocusSignal((current) => current + 1);
      setSettingsOpen(true);
    };
    window.addEventListener(OPEN_SAVINGS_METHOD_EVENT, openSavingsMethodPage);
    return () =>
      window.removeEventListener(OPEN_SAVINGS_METHOD_EVENT, openSavingsMethodPage);
  }, []);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    void ipc.events.listen<void>("halv://tray/usage", () => setSavingsDrawerOpen(true)).then(listener => {
      if (disposed) listener(); else unlisten = listener;
    });
    return () => { disposed = true; unlisten?.(); };
  }, []);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    // This listener registers once; refs supply the current values.
    void ipc.events.listen<void>(TRAY_NEW_CHAT_EVENT, () => {
      startNewConversationForProjectRef.current(selectedProjectIdRef.current);
    }).then((listener) => {
      if (disposed) listener();
      else unlisten = listener;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    // Rust already started the check, so the menu only opens the card.
    void ipc.events.listen<void>(APP_MENU_CHECK_FOR_UPDATES_EVENT, () => {
      appUpdateStore.reveal();
    }).then((listener) => {
      if (disposed) listener();
      else unlisten = listener;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let unlisten: UnlistenFn | null = null;
    let disposed = false;
    // Rust keeps the request until the page takes it, so each request opens
    // Settings one time, also when it came before this listener.
    const takeRequest = async () => {
      if (!(await ipc.app.takeSettingsRequest())) return;
      setCommandPaletteOpen(false);
      setKeyboardShortcutsOpen(false);
      setSettingsOpen(true);
    };
    const reportError = (error: unknown) =>
      console.error("Open Settings from the app menu failed", error);
    void ipc.events
      .listen<void>(APP_MENU_SETTINGS_EVENT, () => {
        takeRequest().catch(reportError);
      })
      .then((listener) => {
        if (disposed) listener();
        else unlisten = listener;
        return takeRequest();
      })
      .catch(reportError);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    currentConversationIdRef.current = currentConversationId;
  }, [currentConversationId]);

  useEffect(() => {
    selectedWorkspaceIdRef.current = selectedWorkspaceId;
  }, [selectedWorkspaceId]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    if (currentConversationIdRef.current) {
      return;
    }
    const defaults = conversationDefaultsRef.current;
    setDraftAgentMode(conversationDefaultsRef.current.agentMode);
    setDraftApprovalPolicy(defaults.approvalPolicy);
  }, [selectedProjectId]);

  useEffect(() => {
    void refreshCustomPrompts(composerProject?.rootPath ?? null);
  }, [composerProject?.rootPath]);

  useEffect(() => {
    if (commandPaletteOpen) {
      void refreshCustomPrompts(composerProject?.rootPath ?? null);
    }
  }, [commandPaletteOpen]);

  useEffect(() => {
    function closeHeaderMenuOnPointerDown(event: PointerEvent) {
      if (!headerMenuRef.current?.contains(event.target as Node)) {
        headerMenuRef.current?.removeAttribute("open");
      }
    }
    function closeHeaderMenuOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        headerMenuRef.current?.removeAttribute("open");
      }
    }
    document.addEventListener("pointerdown", closeHeaderMenuOnPointerDown);
    document.addEventListener("keydown", closeHeaderMenuOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeHeaderMenuOnPointerDown);
      document.removeEventListener("keydown", closeHeaderMenuOnEscape);
    };
  }, []);

  useEffect(() => {
    void loadBranchStatus(composerProject?.id ?? null, selectedWorkspaceId);
  }, [composerProject?.id, selectedWorkspaceId]);

  useEffect(() => {
    if (!composerProject?.id || !selectedWorkspace?.id) {
      return;
    }
    const target = {
      projectId: composerProject.id,
      workspaceId: selectedWorkspace.id,
    };
    let current = true;
    void ipc.crux
      .workspaceOpen(target)
      .then((result) =>
        current ? offerCruxIndexApproval(t, target, result) : false,
      )
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [composerProject?.id, selectedWorkspace?.id]);

  useEffect(() => {
    void loadWorkspaces(composerProject?.id ?? null, currentConversationId);
  }, [composerProject?.id, currentConversationId]);

  // The tree overview reloads at start, after a project or worktree change
  // (each one reloads `projects` or `workspaces`), and on window focus,
  // because a terminal can switch a branch.
  const workspaceOverviewKey =
    featureFlags.projectTree || featureFlags.workspaceTabs
    ? [
        ...projects.map((project) => project.id),
        ...workspaces.map(
          (workspace) =>
            `${workspace.id}:${workspace.pinned}:${workspace.state}:${workspace.currentBranch ?? ""}`,
        ),
      ].join("|")
    : null;
  // A handoff or a worktree removal changes the workspaces now.
  async function refreshWorkspaceOverview() {
    const rows = await ipc.workspace.overview();
    workspaceOverviewRef.current = rows;
    setWorkspaceOverview(rows);
    syncTabFacts();
    return rows;
  }
  useEffect(() => {
    if (workspaceOverviewKey === null) return undefined;
    let disposed = false;
    let latest = 0;
    const refresh = () => {
      const request = ++latest;
      void ipc.workspace
        .overview()
        .then((rows) => {
          if (!disposed && request === latest) {
            workspaceOverviewRef.current = rows;
            setWorkspaceOverview(rows);
          }
        })
        .catch(() => undefined);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      disposed = true;
      window.removeEventListener("focus", refresh);
    };
  }, [workspaceOverviewKey]);

  // Workspace tabs (ADR 0010). The store reads its snapshot through its
  // queue. The App lists are its facts: views stay empty and no intent
  // writes until the lists loaded.
  const tabsOn = featureFlags.workspaceTabs;
  useEffect(() => {
    if (tabsOn) workspaceTabsStore.refresh();
  }, [tabsOn]);
  useEffect(() => {
    if (tabsOn) syncTabFacts();
    // syncTabFacts reads the refs that these lists update.
  }, [tabsOn, conversations, workspaceOverview]);
  useEffect(() => {
    const nav = navigationRef.current;
    if (!tabsOn && nav.kind !== "legacy") {
      navigate(legacyNavigation(currentConversationIdRef.current));
    } else if (tabsOn && nav.kind === "legacy") {
      tabsRestoredRef.current = false;
    }
    // navigate is stable in behavior; the flag alone drives this.
  }, [tabsOn]);

  // The first start with the flag seeds the strips once. Then the app
  // shows the workspace of the last session, else the last conversation,
  // else the primary workspace of the selected project.
  const tabsRestoredRef = useRef(false);
  const [tabsReady, setTabsReady] = useState(false);
  useEffect(() => {
    if (!tabsOn || tabsRestoredRef.current) return;
    if (
      !workspaceTabsSnapshot.loaded ||
      !workspaceTabsSnapshot.facts.complete ||
      agentSessionsState.loading
    ) {
      return;
    }
    tabsRestoredRef.current = true;
    void (async () => {
      if (!workspaceTabsStore.getSnapshot().seeded) {
        const terminals = await ipc.terminal.list().catch(() => []);
        await workspaceTabsStore.seedOnce({
          savedConversationScopes: savedConversationPanelScopes(conversationsRef.current),
          liveConversationIds: liveConversationIdsOf({
            agentEntries: agentSessionStore.getSnapshot().entries,
            terminals,
          }),
          lastActiveConversationId: readLastActiveConversationId(window.localStorage),
        });
      }
      restoreTabNavigation();
      setTabsReady(true);
    })();
    // The restore runs once, when the facts are complete.
  }, [
    agentSessionsState.loading,
    tabsOn,
    workspaceTabsSnapshot.facts.complete,
    workspaceTabsSnapshot.loaded,
  ]);

  // Terminal adoption (ADR 0020) runs once the tabs, the lists and the
  // agent sessions loaded. It pauses while the bottom terminal panel or the
  // Agent sessions panel shows terminals that it could move.
  const adoptionReady =
    featureFlags.workspaceTabs &&
    tabsReady &&
    projectsLoaded &&
    (folderScanSettled || !featureFlags.projectTree) &&
    workspaceTabsSnapshot.facts.complete &&
    !agentSessionsState.loading;
  const adoptionPaused = (terminalOpen && !showProTerminalSurface) || agentSessionsOpen;
  adoptionInputRef.current = adoptionReady
    ? {
        terminals: terminalSessions.filter((terminal) => !isPanelLoginTerminal(terminal.id)),
        workspaces: workspaceOverview,
        shellTabs: shellTabsOn,
        conversationHomes: new Map(
          [...liveConversationIds].map((id) => {
            const fact = workspaceTabsSnapshot.facts.conversations.get(id);
            return [id, fact ? conversationHome(fact, workspaceTabsSnapshot.facts.workspaces) : null];
          }),
        ),
        liveConversationIds,
        tabbedConversationIds: new Set(
          Object.values(workspaceTabsSnapshot.tabs.rows).flatMap((row) =>
            row.conversationId ? [row.conversationId] : [],
          ),
        ),
        paused: adoptionPaused,
      }
    : null;
  useEffect(() => {
    if (adoptionReady && !adoptionPaused) void runTerminalAdoption();
    // runTerminalAdoption reads adoptionInputRef, which follows these.
  }, [
    adoptionPaused,
    adoptionReady,
    liveConversationIds,
    navigation,
    shellTabsOn,
    terminalSessions,
    workspaceOverview,
    workspaceTabsSnapshot.facts,
    workspaceTabsSnapshot.tabs,
  ]);

  function restoreTabNavigation() {
    const facts = workspaceTabsStore.getSnapshot().facts;
    const pending = pendingTabOpenRef.current;
    if (pending) {
      void openConversation(pending);
      return;
    }
    const nav = navigationRef.current;
    if (nav.kind === "workspace" && facts.workspaces.has(nav.workspaceId)) {
      navigate(nav);
      return;
    }
    if (nav !== startNavigationRef.current && nav.kind === "loose") return;
    if (
      nav !== startNavigationRef.current &&
      nav.kind === "workspace" &&
      nav.composing &&
      !nav.workspaceId
    ) {
      // A new task started before the facts loaded: compose in the
      // primary workspace of the selected project.
      startComposing();
      return;
    }
    const lastActive = resolveLastActiveConversationId(
      readLastActiveConversationId(window.localStorage),
      conversationsRef.current.map((conversation) => conversation.id),
    );
    const lastFact = lastActive ? facts.conversations.get(lastActive) : undefined;
    if (lastActive && lastFact && conversationHome(lastFact, facts.workspaces)) {
      void openConversation(lastActive);
      return;
    }
    const projectId = selectedProjectIdRef.current;
    if (projectId !== null && facts.workspaces.has(`primary-${projectId}`)) {
      navigate(workspaceNavigation(`primary-${projectId}`));
      return;
    }
    const first = [...facts.workspaces.values()].find((workspace) => workspace.kind === "primary");
    navigate(first ? workspaceNavigation(first.id) : looseNavigation(null));
  }

  // A conversation that opened before the facts knew it gets its tab now.
  useEffect(() => {
    const pending = pendingTabOpenRef.current;
    if (!tabsOn || !pending || !tabsRestoredRef.current) return;
    const facts = workspaceTabsSnapshot.facts;
    const nav = navigationRef.current;
    if (!facts.complete || !facts.conversations.has(pending)) return;
    if (nav.kind !== "loose" || nav.conversationId !== pending) {
      pendingTabOpenRef.current = null;
      return;
    }
    void openConversation(pending, { load: messagesConversationIdRef.current !== pending });
    // openConversation reads refs; the facts drive this.
  }, [tabsOn, workspaceTabsSnapshot.facts]);

  // The visible tab can change without an open: a close, a cascade, the
  // restore. The composer and the messages then follow it.
  useEffect(() => {
    if (!tabsOn || !currentConversationId) return;
    if (messagesConversationIdRef.current === currentConversationId) return;
    if (pendingConversationLoadRef.current === currentConversationId) return;
    switchComposerDraft(currentConversationId);
    void loadMessages(currentConversationId, {
      navigationGeneration: beginNavigation(),
    });
    // The current conversation alone drives this.
  }, [currentConversationId, tabsOn]);

  // The workspace on screen is the composer workspace: its project and its
  // workspace pick follow navigation.
  const navigationWorkspace =
    tabsOn && navigation.kind === "workspace" ? navigation.workspaceId : null;
  useEffect(() => {
    if (!navigationWorkspace) return;
    const workspace = workspaceTabsSnapshot.facts.workspaces.get(navigationWorkspace);
    if (!workspace) return;
    if (selectedProjectIdRef.current !== workspace.projectId) {
      pendingWorkspaceSelectionRef.current = {
        projectId: workspace.projectId,
        workspaceId: navigationWorkspace,
      };
      updateSelectedProjectId(workspace.projectId);
      return;
    }
    if (
      selectedWorkspaceIdRef.current !== navigationWorkspace &&
      workspaces.some((item) => item.id === navigationWorkspace)
    ) {
      selectedWorkspaceIdRef.current = navigationWorkspace;
      setSelectedWorkspaceId(navigationWorkspace);
    } else if (selectedWorkspaceIdRef.current !== navigationWorkspace) {
      pendingWorkspaceSelectionRef.current = {
        projectId: workspace.projectId,
        workspaceId: navigationWorkspace,
      };
    }
    // The selection setters are stable.
  }, [navigationWorkspace, workspaceTabsSnapshot.facts, workspaces]);

  // A workspace notice or error is about the workspace that was on screen.
  const visibleWorkspaceId = tabsOn ? navigationWorkspace : selectedWorkspaceId;
  const workspaceVisitRef = useRef(0);
  useLayoutEffect(() => {
    workspaceVisitRef.current++;
  }, [visibleWorkspaceId]);
  const lastVisibleWorkspaceIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!visibleWorkspaceId) return;
    const previous = lastVisibleWorkspaceIdRef.current;
    lastVisibleWorkspaceIdRef.current = visibleWorkspaceId;
    if (previous && previous !== visibleWorkspaceId) setWorkspaceError(null);
    setWorkspaceNotice((notice) =>
      notice?.workspaceId === visibleWorkspaceId ? notice : null,
    );
  }, [visibleWorkspaceId]);

  useEffect(() => {
    void loadLocalEnvironments(composerProject?.id ?? null);
    void loadWorkspaceBaseRefs(composerProject?.id ?? null);
  }, [composerProject?.id]);

  useEffect(() => {
    if (
      selectedModelInfo &&
      !selectedModelInfo.reasoningEfforts.includes(selectedEffort)
    ) {
      setSelectedEffort(selectedModelInfo.defaultEffort);
    }
  }, [selectedEffort, selectedModelInfo]);

  useEffect(() => {
    function handleGlobalKeyDown(event: KeyboardEvent) {
      // The composer preventDefaults the keys it consumes (e.g. Esc to
      // dismiss the slash palette) — those must not reach global shortcuts.
      if (event.defaultPrevented) {
        return;
      }
      const matches = (id: string) =>
        shortcutMatchesEvent(
          event,
          shortcutForAction(id, shortcutOverrides),
        );
      const hasShortcutModifier = event.metaKey || event.ctrlKey;

      if (keyboardShortcutsOpen) {
        return;
      }

      if (matches("application.keyboard_shortcuts")) {
        event.preventDefault();
        setCommandPaletteOpen(false);
        setKeyboardShortcutsOpen(true);
        return;
      }

      if (matches("application.command_menu")) {
        event.preventDefault();
        setSettingsOpen(false);
        setCommandPaletteOpen((current) => !current);
        return;
      }

      if (commandPaletteOpen) {
        return;
      }

      if (matches("workspace.open_review")) {
        event.preventDefault();
        openDiffRail(true);
        return;
      }

      if (matches("workspace.toggle_review")) {
        event.preventDefault();
        toggleDiffRail();
        return;
      }

      // New task and Quick chat also work from a focused terminal (#855). A
      // terminal never gets Cmd, so only Cmd chords pass; Ctrl chords stay
      // with the shell.
      if (event.metaKey && !event.ctrlKey) {
        if (matches("task.new")) {
          event.preventDefault();
          setSettingsOpen(false);
          startNewConversation();
          return;
        }
        if (matches("task.quick_chat")) {
          event.preventDefault();
          setSettingsOpen(false);
          void handleSelectProject(null);
          return;
        }
      }

      if (
        event.target instanceof Element &&
        event.target.closest("[data-terminal-root]")
      ) {
        return;
      }

      if (matches("application.settings")) {
        event.preventDefault();
        setSettingsOpen((current) => !current);
        return;
      }

      if (
        pendingApproval &&
        !hasShortcutModifier &&
        (event.key === "Enter" || event.key === "Backspace")
      ) {
        // A held press is not a decision. It can start on a control that is no
        // longer on the page, such as "Show the full text".
        if (event.repeat) {
          return;
        }
        if (
          isInteractiveElementFocused() ||
          isModalDialogOpen() ||
          settingsOpen ||
          projectSwitcherOpen ||
          projectModal !== null ||
          trustPrompt !== null
        ) {
          return;
        }
        const card = document.querySelector("[data-approval-card='current']");
        if (!card || !elementIntersectsViewport(card)) {
          return;
        }
        event.preventDefault();
        const action = event.key === "Enter" ? "approve" : "deny";
        const button = card?.querySelector<HTMLButtonElement>(
          `[data-approval-action="${action}"]`,
        );
        button?.click();
        return;
      }

      if (matches("task.quick_chat")) {
        event.preventDefault();
        setSettingsOpen(false);
        void handleSelectProject(null);
        return;
      }

      if (matches("task.new")) {
        event.preventDefault();
        setSettingsOpen(false);
        startNewConversation();
        return;
      }

      if (matches("workspace.open_folder")) {
        event.preventDefault();
        setSettingsOpen(false);
        openAddFolderModal();
        return;
      }

      if (
        matches("navigation.back") ||
        matches("task.previous")
      ) {
        event.preventDefault();
        navigateRelativeTask(-1);
        return;
      }

      if (
        matches("navigation.forward") ||
        matches("task.next")
      ) {
        event.preventDefault();
        navigateRelativeTask(1);
        return;
      }

      if (matches("appearance.increase_font")) {
        event.preventDefault();
        applyUiFontSize(readUiFontSize() + 1);
        return;
      }

      if (matches("appearance.decrease_font")) {
        event.preventDefault();
        applyUiFontSize(readUiFontSize() - 1);
        return;
      }

      if (matches("application.toggle_sidebar")) {
        event.preventDefault();
        setSidebarCollapsed((current) => !current);
        return;
      }

      if (matches("workspace.open_browser")) {
        event.preventDefault();
        setWorkspaceView((current) =>
          current === "browser" ? "chat" : "browser",
        );
        return;
      }

      if (
        matches("workspace.toggle_bottom_panel") ||
        matches("workspace.toggle_terminal")
      ) {
        event.preventDefault();
        setTerminalOpen((current) => !current);
        return;
      }

      if (matches("task.search")) {
        event.preventDefault();
        setSidebarCollapsed(false);
        setSearchFocusSignal((current) => current + 1);
        return;
      }

      if (matches("task.find")) {
        event.preventDefault();
        if (currentConversationIdRef.current) {
          setTaskFindOpen(true);
        }
        return;
      }

      if (matches("input.dictation")) {
        event.preventDefault();
        setDictationSignal((current) => current + 1);
        return;
      }

      if (matches("input.stash_draft")) {
        event.preventDefault();
        setDraftStashRequest((current) => ({
          signal: current.signal + 1,
          text: "",
        }));
        return;
      }

      // A held Escape that just closed a dialog keeps repeating here: only a
      // new press may stop the turn.
      if (event.key === "Escape" && !event.repeat && !isModalDialogOpen()) {
        if (taskFindOpen) {
          event.preventDefault();
          setTaskFindOpen(false);
        } else if (
          conversationTurnState(currentConversationIdRef.current)
            ?.cancelAndRevertPending
        ) {
          event.preventDefault();
        } else if (
          conversationTurnStore.getSnapshot().runningConversationIds.has(
            conversationTurnKey(currentConversationIdRef.current),
          )
        ) {
          event.preventDefault();
          void handleCancel();
        } else if (queuedRef.current.length > 0) {
          event.preventDefault();
          dispatchNextQueuedMessage(currentConversationIdRef.current);
        }
      }
    }

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [
    commandPaletteOpen,
    conversations,
    currentConversationId,
    keyboardShortcutsOpen,
    openDiffRail,
    pendingApproval,
    projectModal,
    projectSwitcherOpen,
    settingsOpen,
    shortcutOverrides,
    taskFindOpen,
    toggleDiffRail,
    trustPrompt,
  ]);

  const paneKeyboardNav = featureFlags.paneKeyboardNav;
  const { announcement: paneAnnouncement, requestFocusRegion } = usePaneKeyboardNav({
    enabled: paneKeyboardNav,
    overrides: shortcutOverrides,
    suspended:
      keyboardShortcutsOpen || commandPaletteOpen || settingsOpen ||
      projectModal !== null || trustPrompt !== null,
    paletteOpen: commandPaletteOpen,
  });

  useEffect(() => {
    function cyclePinned(event: KeyboardEvent) {
      if (
        event.defaultPrevented || event.isComposing || keyboardShortcutsOpen ||
        commandPaletteOpen || settingsOpen || projectModal || trustPrompt ||
        (event.target instanceof Element && event.target.closest('[role="dialog"]'))
      ) return;
      const matches = (id: string) =>
        shortcutMatchesEvent(event, shortcutForAction(id, shortcutOverrides));
      const offset = matches("task.previous_pinned")
        ? -1
        : matches("task.next_pinned") ? 1 : null;
      if (offset === null) return;
      // Capture before xterm: these app shortcuts must never become PTY input,
      // including when there are no pins or the current pin is the only one.
      event.preventDefault();
      event.stopImmediatePropagation();
      const currentId =
        pendingConversationNavigationRef.current?.conversationId ??
        currentConversationIdRef.current;
      const target = nextPinnedConversation(conversationsRef.current, currentId, offset);
      if (!target || target === currentId) return;
      for (const terminal of terminalSessions) {
        if (terminal.conversationId === target) {
          terminalActivityStore.markViewed(terminal.id);
        }
      }
      setTaskFindOpen(false);
      void openConversation(target);
    }
    window.addEventListener("keydown", cyclePinned, true);
    return () => window.removeEventListener("keydown", cyclePinned, true);
  }, [
    keyboardShortcutsOpen,
    commandPaletteOpen,
    settingsOpen,
    projectModal,
    trustPrompt,
    shortcutOverrides,
    terminalSessions,
  ]);

  async function connectChatGpt() {
    const auth = await ipc.auth.loginChatgpt();
    setStatus((current) => ({ ...current, auth, error: null }));
    await refreshConnectGateAndModels();
  }

  async function handleChatGptLogin() {
    setLoginPending(true);
    try {
      await connectChatGpt();
    } catch (error) {
      setStatus((current) => ({
        ...current,
        error: errorMessage(error),
      }));
    } finally {
      setLoginPending(false);
    }
  }

  function handleAccountStatusChange(account: AccountAuthStatus) {
    setAccountFlowOpen((current) =>
      current === "paywall" && account.entitlements?.paymentIssue
        ? current
        : null,
    );
    setStatus((current) => ({ ...current, account, error: null }));
  }

  function handleTrialCheckoutOpened() {
    void recordAnalyticsEvent("checkout_opened");
  }

  async function handleAccountSignOut() {
    try {
      const account = await ipc.auth.signout();
      handleAccountStatusChange(account);
    } catch (error) {
      setStatus((current) => ({ ...current, error: errorMessage(error) }));
    }
  }

  async function handleAccountRefresh() {
    const account = await ipc.auth.refreshEntitlements();
    handleAccountStatusChange(account);
  }

  async function handleLogout() {
    if (
      !(await confirmDialog({
        message: t("Disconnect the active ChatGPT session from Halv?"),
      }))
    ) {
      return;
    }
    try {
      const auth = await ipc.auth.logout();
      setStatus((current) => ({ ...current, auth, error: null }));
      await refreshConnectGateAndModels();
    } catch (error) {
      setStatus((current) => ({ ...current, error: errorMessage(error) }));
    }
  }

  async function setOpenAiApiKey(apiKey: string) {
    const auth = await ipc.auth.setApiKey({ apiKey });
    setStatus((current) => ({ ...current, auth, error: null }));
    await refreshConnectGateAndModels();
  }

  async function setAnthropicApiKey(apiKey: string) {
    const anthropic = await ipc.auth.setAnthropicApiKey({ apiKey });
    const auth = await ipc.auth.credentialStatus();
    setStatus((current) => ({ ...current, anthropic, auth, error: null }));
    await refreshConnectGateAndModels();
  }

  async function addZaiApiKey(apiKey: string) {
    await ipc.credential.profileAdd({
      provider: "zai",
      name: "GLM Coding Plan",
      kind: "api_key",
      secret: apiKey,
    });
    await refreshConnectGateAndModels();
  }

  async function addGrokApiKey(apiKey: string) {
    await ipc.credential.profileAdd({
      provider: "xai",
      name: "Grok",
      kind: "api_key",
      secret: apiKey,
    });
    await refreshConnectGateAndModels();
  }

  // The gate connects an agent in this session: a CLI install, a CLI login
  // or a wallet sign-in. One read feeds the model list and the gate. The
  // models land in the same render as the lanes that pass the gate, so the
  // first composer has the new agent's models.
  async function refreshConnectGateAndModels(
    trigger: "connections" | "account-switch" | "focus" = "connections",
  ) {
    const ticket = startModelRead();
    const focusRead = trigger === "focus" ? readFocusRefresh() : null;
    const agentAccounts = focusRead?.agentAccounts ?? readAgentAccounts();
    if (focusRead) void refreshStatus(focusRead.status);
    try {
      const inputs = await (focusRead?.modelInputs ?? readModelInputs(agentAccounts));
      if (publishModels(ticket, inputs)) {
        reconcileModelDefaults(trigger === "account-switch");
      }
    } catch (error) {
      console.error("Model list refresh failed", error);
      // Keep the last catalog. A failed newest read does not make an older
      // one current. The gate can still use the account data from this read.
      await publishAgentAccounts(ticket, agentAccounts);
      if (connectionReads.isLatest("models", ticket) && pendingModelHydrationRef.current) {
        reconcileModelDefaults();
      }
    } finally {
      endModelRead(ticket);
    }
  }

  async function handleRestartSidecar() {
    if (sidecarRestartPendingRef.current) {
      return;
    }
    sidecarRestartPendingRef.current = true;
    setSidecarRestartPending(true);
    try {
      const sidecar = await ipc.sidecar.restart();
      const sidecarStats =
        sidecar.state === "running"
          ? await ipc.sidecar.stats().catch(() => null)
          : null;
      setStatus((current) => ({
        ...current,
        sidecar,
        sidecarStats,
        error: null,
      }));
      await refreshStatus();
    } catch (error) {
      const restartError = errorMessage(error);
      await refreshStatus();
      setStatus((current) => ({ ...current, error: restartError }));
    } finally {
      sidecarRestartPendingRef.current = false;
      setSidecarRestartPending(false);
    }
  }

  async function handleInstallHeadroom() {
    const sidecar = await ipc.sidecar.installHeadroom();
    const sidecarStats =
      sidecar.state === "running"
        ? await ipc.sidecar.stats().catch(() => null)
        : null;
    setStatus((current) => ({
      ...current,
      sidecar,
      sidecarStats,
      error: null,
    }));
    return sidecar;
  }

  async function handleUpdateHeadroom() {
    const sidecar = await ipc.sidecar.updateHeadroom();
    const sidecarStats =
      sidecar.state === "running"
        ? await ipc.sidecar.stats().catch(() => null)
        : null;
    setStatus((current) => ({
      ...current,
      sidecar,
      sidecarStats,
      error: null,
    }));
    return sidecar;
  }

  async function handleSelectProject(projectId: number | null) {
    const prepareFirstRunTask =
      firstRunProjectPickPendingRef.current && projectId !== null;
    firstRunProjectPickPendingRef.current = false;
    if (projectId === null) {
      rememberProjectSelection(null);
      updateSelectedProjectId(null);
      setProjectSwitcherOpen(false);
      setProjectError(null);
      // Quick chat is a chat without a project, also from a workspace whose
      // visible tab is a shell and from the project choice.
      if (
        projectChoiceStartsConversation() ||
        navigationRef.current.kind === "workspace" ||
        projectChoiceRef.current
      ) {
        startNewConversationForProject(null);
      }
      return;
    }
    try {
      const project = await ipc.project.open({ id: projectId });
      rememberProjectSelection(project.id);
      updateSelectedProjectId(project.id);
      setProjectSwitcherOpen(false);
      setProjectError(null);
      if (projectChoiceStartsConversation()) {
        startNewConversationForProject(project.id);
      }
      await loadProjects();
      if (prepareFirstRunTask) {
        prepareGuidedFirstTask();
      }
    } catch (error) {
      setProjectError(errorMessage(error));
    }
  }

  async function handleSwitchProjectByFragment(fragment: string) {
    const query = fragment.trim().toLowerCase();
    const project = projects.find(
      (item) =>
        item.name.toLowerCase().includes(query) ||
        item.rootPath.toLowerCase().includes(query),
    );
    if (!project) {
      throw new Error(t("No project matches: {fragment}", { fragment }));
    }
    await handleSelectProject(project.id);
  }

  function openAddFolderModal() {
    setProjectModal("add-folder");
    setProjectPathDraft("");
    setProjectError(null);
    setProjectSwitcherOpen(false);
  }

  function openCloneGithubModal() {
    setProjectModal("clone-github");
    setCloneUrlDraft("");
    setCloneDestParentDraft("~/programming");
    setProjectError(null);
    setProjectSwitcherOpen(false);
  }

  async function handleOnboardingPickProject() {
    if (firstRunProjectPickPendingRef.current) return;
    firstRunProjectPickPendingRef.current = true;
    setFirstRunProjectPending(true);
    setProjectError(null);
    let useManualPicker = false;
    try {
      const path = await open({
        directory: true,
        multiple: false,
        title: t("Choose a project folder"),
      });
      if (typeof path === "string") await handleAddFolder(path);
    } catch (error) {
      setProjectError(errorMessage(error));
      useManualPicker = true;
      openAddFolderModal();
    } finally {
      firstRunProjectPickPendingRef.current = useManualPicker;
      setFirstRunProjectPending(false);
    }
  }

  // "New project" at the top of the sidebar (#759): the folder picker, then
  // the launcher of the new project. The manual path form stays the fallback.
  async function startNewProject() {
    if (newProjectPickPendingRef.current) return;
    newProjectPickPendingRef.current = true;
    setProjectError(null);
    setProjectSwitcherOpen(false);
    try {
      const path = await open({
        directory: true,
        multiple: false,
        title: t("Choose a project folder"),
      });
      if (typeof path === "string") await handleAddFolder(path, { openLauncher: true });
    } catch (error) {
      setProjectError(errorMessage(error));
      openAddFolderModal();
    } finally {
      newProjectPickPendingRef.current = false;
    }
  }

  function prepareGuidedFirstTask(prompt = firstTaskPrompt(firstTaskGoal)) {
    firstRunProjectPickPendingRef.current = false;
    void recordAnalyticsEvent("project_selected");
    setGuidedTaskPhase("prepared");
    // The draft of the first task takes the mode that its card shows: an
    // agent terminal when new conversations start with tools.
    setDraft(prompt, { guidedTask: true });
    setGuidedTaskRunMode(null);
    guidedTerminalConversationIdRef.current = null;
    guidedTerminalSessionIdRef.current = null;
    guidedTerminalSawActiveRef.current = false;
    guidedTerminalSawSustainedOutputRef.current = false;
    guidedTerminalTrackingArmedRef.current = false;
    setComposerFocusSignal((current) => current + 1);
  }

  function dismissGuidedFirstTask() {
    firstRunProjectPickPendingRef.current = false;
    setGuidedTaskPhase("idle");
    setGuidedTaskRunMode(null);
    guidedTerminalConversationIdRef.current = null;
    guidedTerminalSessionIdRef.current = null;
    guidedTerminalSawActiveRef.current = false;
    guidedTerminalSawSustainedOutputRef.current = false;
    guidedTerminalTrackingArmedRef.current = false;
    // A snooze, not a dismissal: the guide returns on the next fresh launch.
    setOnboardingPreference("dismissed");
  }

  function closeGuidedTaskStatus() {
    if (guidedTaskPhase === "success") {
      setGuidedTaskPhase("idle");
      return;
    }
    dismissGuidedFirstTask();
  }

  async function handleAddFolder(path: string, options: { openLauncher?: boolean } = {}) {
    const prepareFirstRunTask = firstRunProjectPickPendingRef.current;
    const preparedPrompt =
      guidedTaskPhase === "prepared" ? draft : firstTaskPrompt(firstTaskGoal);
    setProjectBusy(true);
    setProjectError(null);
    try {
      const project = await ipc.project.addLocal({ path });
      if (featureFlags.projectTree) {
        // A folder that holds git repositories adds each one and groups
        // them under the folder (ADR 0019). A failed scan keeps the folder.
        await importNestedRepos(project, projects, folderScanDeps()).catch(() => undefined);
      }
      rememberProjectSelection(project.id);
      updateSelectedProjectId(project.id);
      setProjectModal(null);
      // A new project opens on its launcher (#759).
      if (options.openLauncher || projectChoiceStartsConversation()) {
        startNewConversationForProject(project.id);
      }
      await loadProjects();
      if (prepareFirstRunTask) {
        prepareGuidedFirstTask(preparedPrompt);
      }
    } catch (error) {
      setProjectError(errorMessage(error));
    } finally {
      setProjectBusy(false);
    }
  }

  async function handleCloneGithub(url: string, destParent: string) {
    const prepareFirstRunTask = firstRunProjectPickPendingRef.current;
    setProjectBusy(true);
    setProjectError(null);
    try {
      const project = await ipc.project.cloneGithub({
        url,
        destParent: destParent.trim() || null,
      });
      rememberProjectSelection(project.id);
      updateSelectedProjectId(project.id);
      setProjectModal(null);
      if (projectChoiceStartsConversation()) {
        startNewConversationForProject(project.id);
      }
      await loadProjects();
      if (prepareFirstRunTask) {
        prepareGuidedFirstTask();
      }
    } catch (error) {
      setProjectError(errorMessage(error));
    } finally {
      setProjectBusy(false);
    }
  }

  async function handleRemoveProject(projectId: number) {
    try {
      await removeProjectNow(projectId);
    } catch (error) {
      setProjectError(errorMessage(error));
    }
  }

  async function removeProjectNow(projectId: number) {
    const removed = projects.find((project) => project.id === projectId) ?? null;
    await ipc.project.remove({ id: projectId });
    // SQLite can give the id to the next project, so the removed project
    // leaves its group now.
    projectTreeStateStore.update((state) => withProjectInGroup(state, projectId, null));
    // Also its theme, with the flag on or off: adding the folder again
    // makes a new project, which starts with the app theme.
    if (removed) {
      updateProjectThemesRef.current((themes) =>
        projectThemeChoice(themes, removed) === APP_THEME
          ? themes
          : withProjectTheme(themes, removed, APP_THEME),
      );
    }
    if (selectedProjectId === projectId) {
      rememberProjectSelection(null);
      setSelectedProjectId(null);
    }
    setProjectError(null);
    await loadProjects();
    await loadConversations();
  }

  function appendNotice(
    conversationId: string,
    text: string,
    options: { copyable?: boolean } = {},
  ) {
    const notice: ThreadNotice = {
      id: `notice-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      text,
      createdAt: new Date().toISOString(),
      copyable: options.copyable,
    };
    setNoticesByConversation((current) => ({
      ...current,
      [conversationId]: [...(current[conversationId] ?? []), notice],
    }));
    return notice.id;
  }

  function appendTransientNotice(conversationId: string, text: string) {
    const noticeId = appendNotice(conversationId, text);
    window.setTimeout(() => {
      setNoticesByConversation((current) => {
        const notices = current[conversationId];
        if (!notices?.some((notice) => notice.id === noticeId)) {
          return current;
        }
        return {
          ...current,
          [conversationId]: notices.filter((notice) => notice.id !== noticeId),
        };
      });
    }, 2400);
  }

  // An agent conversation runs its first turn inside the embedded terminal, so the
  // terminal opens at send instead of after the first GUI response. Returns
  // false when the regular pipeline should handle the send.
  async function sendIntoConversationTerminal(input: {
    conversationId: string | null;
    chatErrorVisit: number | undefined;
    text: string;
    agentBackend: import("./types").AgentBackend | null;
    model: string;
    effort?: string;
    projectId: number | null;
    /** The workspace of the new conversation, when there is no conversation yet. */
    workspaceId: string | null;
    permissionMode: ApprovalPolicy;
    /** The explicit access mode of a new conversation, if any. */
    draftApprovalPolicy: ApprovalPolicy | null;
    waitForDelivery?: boolean;
    /** Runs when the terminal has the message, or when it cannot get it. */
    onSettled: (conversationId: string | null, delivered: boolean) => void;
  }): Promise<"sent" | "failed" | "unavailable"> {
    const { chatErrorVisit } = input;
    const reportChatError = (message: string) => publishChatError(chatErrorVisit, message);
    const agentKind = agentKindForBackend(input.agentBackend);
    if (!agentKind) return "unavailable";
    const snapshot = agentSessionStore.getSnapshot();
    const liveEntry = input.conversationId
      ? snapshot.entries.find(
          (entry) =>
            entry.session.conversationId === input.conversationId &&
            entry.session.mode === "terminal_embedded" &&
            ["starting", "running", "waiting_input"].includes(
              entry.session.status,
            ),
        ) ?? null
      : null;
    const project =
      projects.find((item) => item.id === input.projectId) ?? null;
    if (!liveEntry && !project) return "unavailable";
    let lane: AgentSessionCreateLane | null = null;
    if (!liveEntry) {
      try {
        lane = await resolveTerminalSplitAgentLane(
          snapshot.laneOptions,
          agentKind,
          () => agentSessionStore.refreshLaneOptions(),
        );
      } catch {
        return "unavailable";
      }
    }
    let conversationId = input.conversationId;
    try {
      let conversationSummary =
        conversationsRef.current.find((item) => item.id === conversationId) ??
        null;
      let conversationTitle = conversationSummary?.title ?? null;
      if (!conversationId) {
        let summary = await ipc.storage.setConversationGoal({
            conversationId: null,
            goal: null,
            model: input.model,
            projectId: input.projectId,
            workspaceId: input.workspaceId,
          });
        summary = await ipc.storage.setConversationMode({ conversationId: summary.id, mode: "agent" });
        summary = await ipc.storage.setConversationAgentBackend({
            conversationId: summary.id,
            agentBackend: input.agentBackend,
            agentSessionModel: input.model,
          });
        if (input.draftApprovalPolicy !== null) {
          // The chat pipeline persists the draft approval policy at
          // creation; without this, later resumes and splits fall back to
          // the default preset instead of the one the composer showed.
          summary = await ipc.storage.setConversationApprovalPolicy({ conversationId: summary.id, policy: input.draftApprovalPolicy });
        }
        upsertConversationSummary(summary);
        conversationId = summary.id;
        conversationSummary = summary;
        conversationTitle = summary.title;
        const stillVisible = chatErrorVisit === currentChatVisit();
        if (stillVisible) switchComposerDraft(conversationId, true);
        void openConversation(conversationId, {
          summary,
          load: false,
          activate: stillVisible,
          preserveChatVisit: stillVisible,
        });
        void loadConversations();
      }
      updateTerminalOpening(conversationId, { type: "start" });
      let sessionId: string;
      // A fresh CLI gets the message as its positional prompt argument;
      // typing into a booting TUI raced its raw-mode setup and lost text.
      let promptAtSpawn = false;
      if (liveEntry) {
        sessionId = liveEntry.session.id;
      } else {
        promptAtSpawn = agentSupportsInitialPrompt(agentKind);
        const created = await agentSessionStore.create({
          agentKind,
          lane: lane!,
          cwd: agentLaunchCwd({ conversation: conversationSummary, project: project! }),
          projectId: input.projectId ?? undefined,
          conversationId,
          conversationTitle: conversationTitle ?? t("Conversation"),
          model: input.model,
          effort: input.effort,
          mode: "terminal_embedded",
          cols: 100,
          rows: 24,
          permissionMode: input.permissionMode,
          initialPrompt: promptAtSpawn ? input.text : undefined,
        });
        sessionId = created.id;
      }
      setTerminalFocusSessionId(sessionId);
      if (guidedTerminalTrackingArmedRef.current) {
        guidedTerminalConversationIdRef.current = conversationId;
        guidedTerminalSessionIdRef.current = sessionId;
      }
      signalTerminalPromptSubmitted(sessionId);
      handleTerminalActivityChange(sessionId, "running");
      const target = conversationId;
      const delivery = (promptAtSpawn
        ? watchTerminalOpening(sessionId, target, reportChatError)
        : deliverTextToTerminal(sessionId, target, input.text, reportChatError)
      ).then((delivered) => {
        input.onSettled(target, delivered);
        return delivered;
      });
      if (input.waitForDelivery && !await delivery) return "failed";
      return "sent";
    } catch (error) {
      const message = errorMessage(error);
      if (conversationId) {
        updateTerminalOpening(conversationId, { type: "fail", message });
      }
      input.onSettled(conversationId, false);
      reportChatError(message);
      return "failed";
    }
  }

  // The message already rode along as the CLI's prompt argument; this only
  // waits for terminal output before it clears the opening spinner. Returns
  // false when the terminal closed or did not answer.
  function watchTerminalOpening(
    sessionId: string,
    conversationId: string,
    reportChatError: (message: string) => void,
  ): Promise<boolean> {
    // One watcher per session. The opening effect also starts one for the
    // paths that only learn the session from the store.
    const current = terminalOpeningWatchesRef.current.get(sessionId);
    if (current) return current;
    const watch = followTerminalOpening(sessionId, conversationId, reportChatError)
      // The dedupe covers one live watcher, not the session for good.
      .finally(() => terminalOpeningWatchesRef.current.delete(sessionId));
    terminalOpeningWatchesRef.current.set(sessionId, watch);
    return watch;
  }

  async function followTerminalOpening(
    sessionId: string,
    conversationId: string,
    reportChatError: (message: string) => void,
  ) {
    try {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const attached = await terminalAttachWithin(sessionId, deadline);
        const took = terminalTookMessage(attached);
        // The exit can fail the opening before this read. The surface then
        // shows an error, so the message must come back with it.
        const exitShown = attached.session.status !== "running" &&
          terminalOpeningRef.current[conversationId]?.phase === "error";
        if (took === false || exitShown) {
          throw new Error(t("The agent terminal exited while opening."));
        }
        if (took || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      updateTerminalOpening(conversationId, { type: "attach" });
      return true;
    } catch (error) {
      const phase = terminalOpeningRef.current[conversationId]?.phase;
      // The pane reads the session by itself. A slow read here is no news.
      if (phase === "attached" && error instanceof TerminalAttachTimeout) return true;
      // The exit of the session already failed the opening.
      if (phase !== "opening" && phase !== "attached") return false;
      const message = errorMessage(error);
      updateTerminalOpening(conversationId, { type: "undelivered", message });
      reportChatError(message);
      return false;
    }
  }

  // An attach that never answers must not hold the opening. Each read gets
  // the rest of the opening deadline, and at least a few seconds.
  function terminalAttachWithin(sessionId: string, deadline: number) {
    const waitMs = Math.max(5_000, deadline - Date.now());
    let timer: number | undefined;
    return Promise.race([
      ipc.terminal.attach({ sessionId }),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(
          () => reject(new TerminalAttachTimeout(t("The terminal service did not answer in time."))),
          waitMs,
        );
      }),
    ]).finally(() => window.clearTimeout(timer));
  }

  // The CLI must have its TUI up before input lands in its composer; text
  // and the Enter key go separately so the submit never races the paste.
  async function deliverTextToTerminal(
    sessionId: string,
    conversationId: string,
    text: string,
    reportChatError: (message: string) => void,
  ) {
    // An opening watcher that already follows the session keeps it.
    const ownsWatch = !terminalOpeningWatchesRef.current.has(sessionId);
    if (ownsWatch) terminalOpeningWatchesRef.current.set(sessionId, Promise.resolve(true));
    try {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const attached = await terminalAttachWithin(sessionId, deadline);
        if (attached.session.status !== "running") {
          throw new Error(
            t("The agent terminal exited before the message could be delivered."),
          );
        }
        if (terminalAnswered(attached)) {
          break;
        }
        if (Date.now() > deadline) {
          // A write to a terminal with no output lands in a raw shell.
          // Fail the delivery instead of writing blind.
          throw new Error(
            t(
              "The agent terminal did not become ready to receive the message.",
            ),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
      // The agent reads this text as typed input. Remove the control
      // characters, so pasted text cannot send escape sequences to it.
      await ipc.terminal.write({ sessionId, data: sanitizeTerminalPaste(text) });
      await new Promise((resolve) => setTimeout(resolve, 160));
      await ipc.terminal.write({ sessionId, data: "\r" });
      updateTerminalOpening(conversationId, { type: "attach" });
      return true;
    } catch (error) {
      // The opening already failed, for example with the session's exit,
      // and the surface shows that error. A second one adds nothing. An
      // opening handed to the pane still reports the lost message.
      if (terminalOpeningRef.current[conversationId]?.phase === "error") return false;
      const message = errorMessage(error);
      updateTerminalOpening(conversationId, { type: "undelivered", message });
      reportChatError(message);
      return false;
    } finally {
      if (ownsWatch) terminalOpeningWatchesRef.current.delete(sessionId);
    }
  }

  function updateTerminalOpening(
    conversationId: string,
    event: TerminalOpeningEvent,
  ) {
    // The start time lets the opening ignore a session of an earlier one.
    const timedEvent: TerminalOpeningEvent =
      event.type === "start" && event.at === undefined
        ? { type: "start", at: Date.now() }
        : event;
    setTerminalOpeningByConversation((current) => {
      const nextState = reduceTerminalOpening(
        current[conversationId] ?? IDLE_TERMINAL_OPENING,
        timedEvent,
      );
      return { ...current, [conversationId]: nextState };
    });
  }

  function keepReturnedMessage(conversationId: string) {
    writeReturnedMessage(browserStorage(), conversationId, true);
    updateTerminalOpening(conversationId, { type: "returned" });
  }

  function forgetReturnedMessage(conversationId: string) {
    writeReturnedMessage(browserStorage(), conversationId, false);
    if (terminalOpeningRef.current[conversationId]?.phase === "returned") {
      updateTerminalOpening(conversationId, { type: "clear" });
    }
  }

  function restoreReturnedMessages(rows: ConversationSummary[]) {
    for (const { id, draft } of rows) {
      if (!readReturnedMessage(browserStorage(), id)) continue;
      if (draft?.trim()) updateTerminalOpening(id, { type: "returned" });
      else writeReturnedMessage(browserStorage(), id, false);
    }
  }

  function moveTerminalOpening(fromId: string, toId: string) {
    setTerminalOpeningByConversation((current) =>
      moveTerminalOpeningState(current, fromId, toId),
    );
  }

  function appendSkippedMentionNotices(
    conversationId: string,
    skippedMentions: string[] | undefined,
  ) {
    for (const path of skippedMentions ?? []) {
      appendNotice(
        conversationId,
        t("⚠ Skipped @{mention} (outside project or unreadable)", {
          mention: `{${path}}`,
        }),
      );
    }
  }

  function applyFastResponseMetadata(response: ChatSendResponse) {
    if (response.serviceTier) {
      lastServiceTierByConversationRef.current.set(
        response.conversationId,
        response.serviceTier,
      );
    }
    if (response.fastModeFallback) {
      appendNotice(
        response.conversationId,
        t("Fast mode isn't available for your account — sent at standard speed."),
      );
    }
  }

  function activeGoalForConversation(conversationId: string) {
    const goal = conversationsRef.current
      .find((conversation) => conversation.id === conversationId)
      ?.goal?.trim();
    return goal || null;
  }

  async function clearGoalSilently(conversationId: string) {
    const summary = await ipc.storage.setConversationGoal({
        conversationId,
        goal: null,
        model: null,
        projectId: null,
      });
    upsertConversationSummary(summary);
    await loadConversations();
  }

  function handleGoalSignal(payload: ChatDeltaPayload) {
    const reportChatError = captureChatError(payload.conversationId);
    if (!payload.goalSignal) {
      return;
    }
    // Read the live translate function through the ref.
    const t = tRef.current;
    const goal = activeGoalForConversation(payload.conversationId);
    if (!goal) {
      return;
    }

    if (payload.goalSignal === "done") {
      appendNotice(payload.conversationId, t("Goal completed: {goal}", { goal }));
      void clearGoalSilently(payload.conversationId).catch((error) =>
        reportChatError(errorMessage(error)),
      );
      return;
    }

    // Goal signals are only attached to successful Done deltas, so cancelled or
    // failed turns never enter this auto-continue path.
    void sendMessageRef.current(GOAL_CONTINUE_TEXT, payload.conversationId, {
      origin: "goal",
      queueIfPending: true,
    });
  }

  function queuedMessageId() {
    return (
      window.crypto?.randomUUID?.() ??
      `queued-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
  }

  function applyHeldQueueStep(step: HeldQueueStep) {
    heldQueueStateRef.current = step.state;
    heldQueueWriter.apply(step.writes);
    for (const id of returnedDraftsRef.current.keys()) void releaseReturnedDraft(id);
  }

  function setQueueHeld(conversationId: string, held: boolean) {
    heldQueuesToAppendRef.current.delete(conversationId);
    const before = heldQueueStateRef.current.held;
    const step = setConversationHeld(
      heldQueueStateRef.current,
      queuedRef.current,
      conversationId,
      held,
    );
    if (step.state.held === before) return;
    applyHeldQueueStep(step);
    setHeldQueueConversationIds(new Set(step.state.held));
  }

  function saveHeldQueues() {
    applyHeldQueueStep(syncHeldQueues(heldQueueStateRef.current, queuedRef.current));
  }

  function replaceQueuedMessages(next: QueuedMessage[]) {
    for (const [id, settle] of queuedReviewResults.current) {
      if (next.some((item) => item.id === id)) continue;
      queuedReviewResults.current.delete(id);
      settle(false);
    }
    queuedRef.current = next;
    setQueuedMessages(next.filter((item) => !sendingHeldRef.current.has(item.id)));
    saveHeldQueues();
    copyNewTurnInputs();
  }

  // After a restart, every saved queue comes back held, so nothing sends it
  // until the user sends again.
  function restoreHeldQueues(
    saved: Array<{ conversationId: string; queue: string }>,
    conversationIds: ReadonlySet<string>,
  ) {
    const before = heldQueueStateRef.current.held;
    const step = restoreHeldQueuesFromStorage(
      heldQueueStateRef.current,
      queuedRef.current,
      saved,
      conversationIds,
    );
    applyHeldQueueStep(step);
    if (step.state.held === before) return;
    setHeldQueueConversationIds(new Set(step.state.held));
    for (const id of step.state.held) {
      const items = step.queued.filter((item) => item.conversationId === id);
      const draftOnly = conversationsRef.current.find((row) => row.id === id)?.draftOnly === true;
      if (!before.has(id) && restoredQueueAppends(items, draftOnly)) heldQueuesToAppendRef.current.add(id);
    }
    replaceQueuedMessages([...step.queued]);
  }

  function makeQueuedMessage(
    text: string,
    conversationId: string | null,
    origin: QueuedMessage["origin"] = "user",
    mentions: string[] = [],
    attachments: ImageAttachment[] = [],
    pinnedProjectId?: number | null,
    pinnedWorkspaceId?: string | null,
    referenceIds?: string[],
    editableText?: string,
    draftModes?: { approvalPolicy: ApprovalPolicy | null; workflowMode: WorkflowMode },
  ) {
    const id = queuedMessageId();
    // A new conversation takes its modes from the composer, which a project
    // switch or New task resets before the message goes out.
    const newConversation = conversationId === null || conversationId === NEW_THREAD;
    const modes = newConversation && draftModes
      ? { pinnedApprovalPolicy: draftModes.approvalPolicy, pinnedWorkflowMode: draftModes.workflowMode }
      : {};
    return {
      id,
      text,
      conversationId,
      origin,
      referenceIds,
      mentions: mentions.length > 0 ? mentions : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      pinnedProjectId,
      pinnedWorkspaceId,
      ...modes,
      editableText,
    };
  }

  function enqueueMessage(...args: Parameters<typeof makeQueuedMessage>) {
    replaceQueuedMessages([...queuedRef.current, makeQueuedMessage(...args)]);
  }

  function projectIdForQueuedTarget(conversationId: string | null) {
    if (conversationId && conversationId !== NEW_THREAD) {
      return (
        conversationsRef.current.find(
          (conversation) => conversation.id === conversationId,
        )?.projectId ?? null
      );
    }
    return selectedProjectId;
  }

  async function handleQueueMessage(
    text: string,
    mentions: string[] = [],
    attachments: ImageAttachment[] = [],
    conversationTarget = conversationTargetForNewInput(),
    waitForDelivery = false,
    referenceIds?: string[],
  ) {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) {
      return;
    }
    const inputProjectId = projectIdForQueuedTarget(conversationTarget);
    const inputRoute = resolveInputRoute(trimmed, inputProjectId);
    if (inputRoute.kind === "blocked_shell") {
      if (inputRoute.reason === "project_required") {
        setChatError(t("Shell mode requires a project."));
      }
      return;
    }
    if (inputRoute.kind === "shell" && attachments.length > 0) {
      setChatError(
        t("Image attachments are only available for chat messages, not shell commands."),
      );
      return;
    }
    const targetIsRunning =
      conversationSendRoute(
        conversationTarget,
        conversationTurnStore.getSnapshot().runningConversationIds,
        NEW_THREAD,
      ) === "queue" || (conversationTarget === null && newTurnKeepsInput());
    const targetTurnState = conversationTurnState(conversationTarget);
    const joinsReleasedQueue = !waitForDelivery && queueIsReleasing(conversationTarget);
    if (!targetIsRunning && !targetTurnState?.cancelAndRevertPending && !joinsReleasedQueue) {
      return sendMessage(trimmed, conversationTarget, { mentions, attachments, waitForDelivery, referenceIds });
    }
    const queuedConversationId =
      conversationTarget === null && targetIsRunning
        ? NEW_THREAD
        : conversationTarget;
    const item: QueuedMessage = makeQueuedMessage(
      trimmed,
      queuedConversationId,
      "user",
      mentions,
      attachments,
      inputProjectId,
      conversationTarget === null || queuedConversationId === NEW_THREAD
        ? selectedWorkspaceIdRef.current
        : null,
      referenceIds,
      // A turn review waits for its own delivery, and it keeps its own draft.
      waitForDelivery ? undefined : textWithoutReferences(trimmed, references),
      { approvalPolicy: draftApprovalPolicy, workflowMode: draftWorkflowMode },
    );
    if (!waitForDelivery && queuedConversationId && queuedConversationId !== NEW_THREAD) {
      await transferComposerDraft(queuedConversationId, item, "append");
      return;
    }
    if (conversationTarget === null) composerTurnRef.current?.input?.queuedIds.add(item.id);
    if (waitForDelivery) item.turnReview = true;
    replaceQueuedMessages([...queuedRef.current, item]);
    if (waitForDelivery) {
      return new Promise<boolean>((resolve) => queuedReviewResults.current.set(item.id, resolve));
    }
    holdForSend({
      discard() {
        setDraft("");
        setDraftAttachments([]);
        setReferenceIds([]);
      },
    }).stored();
  }

  async function handleSteerMessage(
    text: string,
    mentions: string[] = [],
    conversationId = conversationTargetForNewInput(),
    referenceIds?: string[],
  ) {
    const reportChatError = captureChatError(conversationId);
    if (!conversationId) {
      throw new Error(t("The conversation is not ready for steering yet."));
    }
    try {
      await ipc.chat.steer({
        conversationId,
        conversationContext: referenceIds?.length
          ? await loadReferenceContext(referenceIds, projectIdForQueuedTarget(conversationId), conversationId)
          : undefined,
        text,
        mentions: mentions.length > 0 ? mentions : undefined,
      });
      reportChatError(null);
      if (currentConversationIdRef.current === conversationId) {
        const conversation = conversationsRef.current.find(
          (item) => item.id === conversationId,
        );
        setMessages((current) => [
          ...current,
          {
            id: `local-steer-${Date.now()}`,
            conversationId,
            role: "user",
            content: text.trim(),
            createdAt: new Date().toISOString(),
            model: conversation?.agentSessionModel ?? conversation?.model,
            error: false,
          },
        ]);
        setTranscriptScrollSignal((current) => current + 1);
      }
    } catch (error) {
      reportChatError(errorMessage(error));
      throw error;
    }
  }

  function handleRemoveQueued(id: string) {
    replaceQueuedMessages(queuedRef.current.filter((item) => item.id !== id));
  }

  function handleDiscardQueued(id: string) {
    const conversationId = queuedRef.current.find((item) => item.id === id)?.conversationId;
    handleRemoveQueued(id);
    if (
      !conversationId ||
      queuedRef.current.some((item) => item.conversationId === conversationId) ||
      draftsByConversationRef.current.get(conversationId)?.trim() ||
      conversationsRef.current.find((row) => row.id === conversationId)?.draftOnly !== true
    ) return;
    // The queue kept an empty draft conversation. With the queue gone, the
    // empty draft removes it, as clearing the draft does.
    scheduleConversationDraftSave(conversationId, "");
  }

  /**
   * Moves a queued message back to the composer. A send that is already in its
   * checks stops, because it must find its item in the queue to continue. A
   * message in transfer stays, because storage can accept it at any time.
   */
  function handleEditQueued(id: string) {
    const item = queuedRef.current.find((queued) => queued.id === id);
    if (item?.editableText === undefined || sendingHeldRef.current.has(id)) return;
    handleRemoveQueued(id);
    loadTurnIntoComposer({ ...item, content: item.editableText });
    if (item.conversationId && showProTerminalSurface) keepReturnedMessage(item.conversationId);
  }

  function purgeQueuedForConversation(
    conversationId: string,
    includeNullBound: boolean,
  ) {
    replaceQueuedMessages(
      queuedRef.current.filter(
        (item) =>
          item.conversationId !== conversationId &&
          !(includeNullBound && item.conversationId === null),
      ),
    );
  }

  function purgeGoalKickoffs(conversationId: string) {
    replaceQueuedMessages(
      queuedRef.current.filter(
        (item) =>
          item.text !== GOAL_KICKOFF_TEXT ||
          item.conversationId !== conversationId,
      ),
    );
  }

  function queuedMessageTarget(
    item: QueuedMessage,
    fallbackConversationId: string | null,
  ) {
    if (item.conversationId === NEW_THREAD) {
      return null;
    }
    return item.conversationId ?? fallbackConversationId;
  }

  function chatSendIsHandoffBlocked(conversationId: string | null, handoff?: HandoffSend) {
    return Boolean(
      liveHandoffStopFor(conversationId) ||
      (conversationId && (reattachedHandoffs.current.has(conversationId) ||
        (replaying.current.has(conversationId) && !handoff))),
    );
  }

  function chatSendIsPending(conversationId: string | null) {
    return conversationSendRoute(
      conversationId,
      conversationTurnStore.getSnapshot().runningConversationIds,
      NEW_THREAD,
    ) === "queue" || conversationTurnState(conversationId)?.cancelAndRevertPending === true ||
      // The row can exist before its conversation opens. A second Send must not start another one.
      (conversationId === null && newTurnKeepsInput());
  }

  function queueIsReleasing(conversationId: string | null) {
    return conversationId !== null && heldQueueStateRef.current.releasing.has(conversationId);
  }

  function findQueuedMessage(
    turnConversationId: string | null,
    newThreadOnly: boolean,
    refusedTargets: ReadonlySet<string | null>,
  ) {
    const reservedTargets = new Set(queuedAdmissionsRef.current.values());
    const eligible = (item: QueuedMessage) => {
      const target = queuedMessageTarget(item, turnConversationId);
      // No conversation can hold a refused first message, so the item itself waits for the user.
      const waitsForUser = item.failedFirstSend && (item.conversationId === null || item.conversationId === NEW_THREAD);
      return !waitsForUser && !queuedAdmissionsRef.current.has(item.id) && !reservedTargets.has(target) &&
        !refusedTargets.has(target) && !chatRouteIsHeld(target) &&
        !(target !== null && (heldQueueStateRef.current.held.has(target) || heldQueueWriter.savingDraft.has(target))) &&
        !chatSendIsHandoffBlocked(target) && !chatSendIsPending(target);
    };
    if (newThreadOnly) {
      return queuedRef.current.find((item) => item.conversationId === NEW_THREAD && eligible(item));
    }
    return queuedRef.current.find((item) => item.conversationId !== NEW_THREAD &&
      (item.conversationId === turnConversationId || item.conversationId === null) && eligible(item)) ??
      queuedRef.current.find(eligible);
  }

  /** Takes a message out of its queue when storage has it, before its turn ends or after it fails. */
  async function acceptStoredMessage(admission: QueuedAdmission) {
    const { heldQueueId, queueConversationId } = admission;
    if (!heldQueueId || !queueConversationId) return;
    const rows = await ipc.storage.listHeldQueues().catch(() => null);
    const row = rows?.find((entry) => entry.conversationId === queueConversationId);
    const items = row && parseHeldQueue(queueConversationId, row.queue);
    if (rows && (!row || (items?.length && !items.some((item) => item.id === heldQueueId)))) {
      admission.accept();
    }
  }

  async function dispatchQueuedMessage(
    queuedMessage: QueuedMessage,
    fallbackConversationId: string | null,
    refusedTargets: Set<string | null>,
    // Another conversation sends the message. It stays in its own queue until then.
    elsewhere?: { conversationId: string | null; options: SendMessageOptions },
  ) {
    const targetConversationId = queuedMessageTarget(queuedMessage, fallbackConversationId);
    queuedAdmissionsRef.current.set(queuedMessage.id, targetConversationId);
    const released = elsewhere !== undefined ||
      (queuedMessage.conversationId !== null && queueIsReleasing(targetConversationId));
    const durable = targetConversationId !== null && queuedMessageIsSaved(queuedMessage, heldQueueStateRef.current);
    let admitted = false;
    let consumed = false;
    const consume = () => {
      consumed = true;
      queuedReviewResults.current.delete(queuedMessage.id);
      queuedAdmissionsRef.current.delete(queuedMessage.id);
      sendingHeldRef.current.delete(queuedMessage.id);
      replaceQueuedMessages(queuedRef.current.filter((item) => item.id !== queuedMessage.id));
    };
    const isCurrent = () => queuedRef.current.some((item) => item.id === queuedMessage.id);
    const keepsRefused = released || (queuedMessage.origin !== "goal" && !queuedMessage.turnReview);
    const admission = createQueuedAdmission({ durable, keepsRefused }, isCurrent, () => {
      admitted = true;
      // Hide the active item but keep its position in the saved queue.
      sendingHeldRef.current.add(queuedMessage.id);
      setQueuedMessages(queuedRef.current.filter((item) => !sendingHeldRef.current.has(item.id)));
    }, consume, queuedMessage.id, targetConversationId);
    const settleReview = queuedReviewResults.current.get(queuedMessage.id);
    let sent = false;
    try {
      if (elsewhere && targetConversationId) {
        lentAdmissionsRef.current.set(targetConversationId, admission);
        // Storage refuses the send if this save failed, because the head is not the same.
        await heldQueueWriter.flush(targetConversationId);
      }
      sent = (await (elsewhere ? sendMessage(
        queuedMessage.text, elsewhere.conversationId, elsewhere.options, admission,
      ) : sendMessageRef.current(queuedMessage.text, targetConversationId, {
        origin: queuedMessage.origin ?? "user",
        mentions: queuedMessage.mentions,
        ...(queuedMessage.referenceIds?.length ? { referenceIds: queuedMessage.referenceIds } : {}),
        attachments: queuedMessage.attachments,
        pinnedProjectId: queuedMessage.pinnedProjectId,
        pinnedWorkspaceId: queuedMessage.pinnedWorkspaceId,
        ...("pinnedApprovalPolicy" in queuedMessage
          ? { pinnedApprovalPolicy: queuedMessage.pinnedApprovalPolicy }
          : {}),
        ...(queuedMessage.pinnedWorkflowMode
          ? { pinnedWorkflowMode: queuedMessage.pinnedWorkflowMode }
          : {}),
        ...(queuedMessage.editableText !== undefined ? { editableText: queuedMessage.editableText } : {}),
        ...(settleReview ? { waitForDelivery: true } : {}),
      }, admission))) === true;
    } finally {
      if (elsewhere && targetConversationId) lentAdmissionsRef.current.delete(targetConversationId);
      sendingHeldRef.current.delete(queuedMessage.id);
      // An ordinary message that no send admitted keeps its place in the queue.
      if ((admission.rejected || (durable && (released || admitted))) && !consumed && admission.isCurrent()) {
        if (targetConversationId) setQueueHeld(targetConversationId, true);
        replaceQueuedMessages(markFailedHead(queuedRef.current, queuedMessage));
      }
      if (consumed || durable) {
        queuedReviewResults.current.delete(queuedMessage.id);
        settleReview?.(sent);
      }
      queuedAdmissionsRef.current.delete(queuedMessage.id);
    }
    if (elsewhere) {
      // The user can send to the first conversation while the other one works.
      if (consumed && queueIsReleasing(targetConversationId)) dispatchNextQueuedMessage(targetConversationId);
      return;
    }
    if (consumed || ((admitted || admission.rejected) && !released)) return;

    // Do not retry this conversation in the same drain, even if the guard
    // clears or there are more items for it. Leave its queue in place.
    refusedTargets.add(targetConversationId);
    const next = findQueuedMessage(fallbackConversationId, false, refusedTargets);
    if (next) await dispatchQueuedMessage(next, fallbackConversationId, refusedTargets);
  }

  function dispatchQueuedNewThreadMessage() {
    const refusedTargets = new Set<string | null>();
    const next = findQueuedMessage(null, true, refusedTargets);
    if (!next) return false;
    void dispatchQueuedMessage(next, null, refusedTargets);
    return true;
  }

  function dispatchNextQueuedMessage(turnConversationId: string | null): boolean {
    if (turnConversationId !== null &&
        (heldQueueWriter.savingDraft.has(turnConversationId) || chatRouteIsHeld(turnConversationId))) {
      missedDrainsRef.current.add(turnConversationId);
    }
    const refusedTargets = new Set<string | null>();
    const next = findQueuedMessage(turnConversationId, false, refusedTargets);
    if (!next) return false;
    void dispatchQueuedMessage(next, turnConversationId, refusedTargets);
    return true;
  }

  /** Takes a queued message out of a composer that changed while the queue was saved. */
  function removeSubmittedInput(id: string, item: QueuedMessage, submitted: string) {
    const text = draftsByConversationRef.current.get(id) ?? "";
    const rest = submitted ? text.slice(submitted.length).trimStart() : text;
    const attachments = draftAttachmentsByConversationRef.current.get(id) ?? [];
    restoreComposerDraftLocally(
      id,
      rest,
      attachments.filter((entry) => !item.attachments?.some((sent) => sent.id === entry.id)),
    );
    if (item.referenceIds?.length) {
      setReferenceIds((current) => current.filter((entry) => !item.referenceIds?.includes(entry)), referenceScope(id, null));
    }
    if (rest === text) return;
    scheduleConversationDraftSave(id, rest);
    // trackDraftSave reports storage errors.
    void flushConversationDraft(id).catch(() => undefined);
  }

  async function transferComposerDraft(id: string, item: QueuedMessage, placement: "retry" | "append") {
    const saving = heldQueueWriter.savingDraft.get(id);
    if (saving) {
      saving.recheck?.();
      return false;
    }
    const wasReleasing = heldQueueStateRef.current.releasing.has(id);
    const draft = draftsByConversationRef.current.get(id);
    const transfer = { edited: false, submitted: draft ?? "" };
    heldQueueWriter.savingDraft.set(id, transfer);
    waitingDraftSavesRef.current.get(id)?.();
    const insert = () => placement === "retry"
      ? withMessageAfterFailedFirst(queuedRef.current, id, item)
      : [...queuedRef.current, item];
    // Queue edits can continue in memory. Only the transfer can write until we know its outcome.
    let stored = heldQueueStateRef.current.saved.get(id);
    let transferred = false;
    try {
      const summary = await flushConversationDraft(id);
      const next = insert();
      if (!next || (placement === "retry" && !heldQueueStateRef.current.held.has(id))) return false;
      const savedDraft = draftWithReturnedMessage(id, draft ?? "");
      const draftRevision = summary && summary.draft === (savedDraft.trim() ? savedDraft : "")
        ? summary.draftRevision ?? 0 : undefined;
      const queue = await heldQueueWriter.transfer(
        id,
        item.id,
        next.filter((entry) => queuedMessageIsSaved(entry, heldQueueStateRef.current)),
        draftRevision,
      );
      if (queue === null) {
        if (currentConversationIdRef.current === id) setDraftSaveFailed(true);
        return false;
      }
      stored = queue;
      transferred = true;
    } catch {
      if (currentConversationIdRef.current === id) setDraftSaveFailed(true);
      return false;
    } finally {
      heldQueueWriter.savingDraft.delete(id);
      const saved = new Map(heldQueueStateRef.current.saved);
      if (stored === undefined) saved.delete(id);
      else saved.set(id, stored);
      heldQueueStateRef.current = { ...heldQueueStateRef.current, saved };
      if (!transferred) {
        if (heldQueueStateRef.current.releasing.has(id)) {
          setQueueHeld(id, true);
          heldQueuesToAppendRef.current.add(id);
        }
        saveHeldQueues();
        // The turn can end during a failed save. Older messages still go out.
        if (!chatSendIsPending(id) && missedDrainsRef.current.delete(id)) dispatchNextQueuedMessage(id);
      }
    }
    if (deletedConversationIdsRef.current.has(id)) return false;
    holdForSend({
      // Until React renders, the field still shows the queued text, and the next message would include it.
      discard: () => flushSync(() => {
        if (transfer.edited) {
          removeSubmittedInput(id, item, transfer.submitted);
        } else if (draftsByConversationRef.current.get(id) === draft) {
          clearComposerDraftLocally(id);
          if (item.referenceIds?.length) setReferenceIds([], referenceScope(id, null));
        }
      }),
    }).stored();
    // The last in-flight item can finish while SQLite saves the append.
    if (wasReleasing && !heldQueueStateRef.current.held.has(id) && !heldQueueStateRef.current.releasing.has(id)) {
      const releasing = new Set(heldQueueStateRef.current.releasing).add(id);
      heldQueueStateRef.current = { ...heldQueueStateRef.current, releasing };
    }
    replaceQueuedMessages(insert() ?? [...queuedRef.current, item]);
    if (heldQueuesToAppendRef.current.has(id)) setQueueHeld(id, false);
    if (placement === "append" && !chatSendIsPending(id) &&
        (queueIsReleasing(id) || missedDrainsRef.current.delete(id))) {
      dispatchNextQueuedMessage(id);
    }
    return true;
  }

  async function sendMessage(
    text: string,
    targetConversationId?: string | null,
    options: SendMessageOptions = {},
    queuedAdmission?: QueuedAdmission,
  ) {
    const trimmedText = text.trim();
    const attachments = options.attachments ?? [];
    if (!trimmedText && attachments.length === 0) {
      queuedAdmission?.reject();
      return;
    }
    const startingConversationId =
      targetConversationId !== undefined
        ? targetConversationId
        : conversationTargetForNewInput();
    if (chatSendIsHandoffBlocked(startingConversationId, options.handoff)) return;
    const queueConversationId = queuedAdmission?.queueConversationId ?? startingConversationId;
    // Read before the first wait: text typed after Send is not part of this message.
    const submittedDraft = options.clearComposerDraft
      ? startingConversationId
        ? draftsByConversationRef.current.get(startingConversationId) ?? ""
        : draftRef.current
      : "";
    const lent = startingConversationId && !queuedAdmission
      ? lentAdmissionsRef.current.get(startingConversationId) : undefined;
    if (lent) await acceptStoredMessage(lent);
    const retryItem: QueuedMessage | null =
      startingConversationId && !queuedAdmission && !options.handoff && !options.waitForDelivery &&
      options.origin !== "goal" && heldQueueStateRef.current.held.has(startingConversationId) &&
      !chatSendIsPending(startingConversationId)
        ? {
            id: queuedMessageId(),
            text: trimmedText,
            conversationId: startingConversationId,
            origin: "user",
            referenceIds: options.referenceIds?.length ? options.referenceIds : undefined,
            mentions: options.mentions?.length ? options.mentions : undefined,
            attachments: attachments.length > 0 ? attachments : undefined,
            editableText: options.clearComposerDraft
              ? draftsByConversationRef.current.get(startingConversationId) ?? trimmedText
              : options.editableText,
          }
        : null;
    const retryQueue = startingConversationId && retryItem
      ? withMessageAfterFailedFirst(queuedRef.current, startingConversationId, retryItem)
      : null;
    const chatErrorVisit = !options.background && conversationTargetForNewInput() === startingConversationId
      ? currentChatVisit() : undefined;
    const reportChatError = (message: string | null) => {
      if (options.outcome && message) options.outcome.error = message;
      publishChatError(chatErrorVisit, message);
    };
    if (startingConversationId && retryQueue && retryItem) {
      if (heldQueueWriter.savingDraft.has(startingConversationId)) return;
      if (chatRouteIsHeld(startingConversationId)) {
        reportChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
        return;
      }
      if (heldQueuesToAppendRef.current.has(startingConversationId)) {
        if (options.clearComposerDraft) {
          await transferComposerDraft(startingConversationId, retryItem, "append");
          return;
        }
        replaceQueuedMessages([...queuedRef.current, retryItem]);
      } else if (options.clearComposerDraft) {
        if (!await transferComposerDraft(startingConversationId, retryItem, "retry")) return;
      } else {
        replaceQueuedMessages(retryQueue);
      }
      setQueueHeld(startingConversationId, false);
      dispatchNextQueuedMessage(startingConversationId);
      return;
    }
    const startingTurnKey = conversationTurnKey(startingConversationId);
    const inputProjectId = requestProjectIdForInput(
      startingConversationId !== null,
      projectIdForQueuedTarget(startingConversationId),
      options.pinnedProjectId,
    );
    // The modes a new conversation starts with: the ones saved with a queued
    // message, else the composer's.
    const requestDraftApprovalPolicy = options.pinnedApprovalPolicy !== undefined
      ? options.pinnedApprovalPolicy
      : draftApprovalPolicy;
    const requestDraftWorkflowMode = options.pinnedWorkflowMode ?? draftWorkflowMode;
    const queueBehindPendingTurn = () => {
      if (options.queueIfPending && !queuedAdmission) {
        enqueueMessage(
          trimmedText,
          startingConversationId ?? NEW_THREAD,
          options.origin ?? "user",
          options.mentions,
          attachments,
          inputProjectId,
          options.pinnedWorkspaceId ?? selectedWorkspaceIdRef.current,
          options.referenceIds,
          undefined,
          { approvalPolicy: requestDraftApprovalPolicy, workflowMode: requestDraftWorkflowMode },
        );
      }
    };
    if (chatSendIsPending(startingConversationId)) {
      queueBehindPendingTurn();
      return;
    }

    if (chatRouteIsHeld(startingConversationId)) {
      reportChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
      return;
    }
    let context: string | undefined;
    const sourceProject = options.referenceIds?.length ? inputProjectId : null;
    if (options.referenceIds?.length) {
      try {
        context = await loadReferenceContext(options.referenceIds, sourceProject, startingConversationId);
      } catch (error) {
        reportChatError(errorMessage(error));
        queuedAdmission?.reject();
        return;
      }
      if (chatSendIsPending(startingConversationId) || (queuedAdmission && !queuedAdmission.isCurrent())) return;
    }
    let savedDraftSummary: ConversationSummary | null = null;
    let sentDraftSave: Promise<ConversationSummary | null> | undefined;
    if (startingConversationId && queueConversationId) {
      let saved = false;
      if (options.clearComposerDraft) composerSendsRef.current.add(startingConversationId);
      try {
        saved = !queuedAdmission?.durable || await heldQueueWriter.flush(queueConversationId);
        if (saved) {
          const flushed = flushConversationDraft(startingConversationId, Boolean(queuedAdmission));
          sentDraftSave = draftSavePromisesRef.current.get(startingConversationId);
          savedDraftSummary = await flushed;
        }
      } catch {
        // Storage clears the draft when it gets the message, so a refused save does not stop an ordinary send.
        // A conversation that storage could not create has no draft here.
        saved = !queuedAdmission && draftsByConversationRef.current.has(startingConversationId);
      } finally {
        composerSendsRef.current.delete(startingConversationId);
      }
      if (!saved) {
        // No later turn sends an ordinary queue that storage refused.
        if (queuedAdmission?.durable && !queueIsReleasing(queueConversationId)) {
          setQueueHeld(queueConversationId, true);
          heldQueuesToAppendRef.current.add(queueConversationId);
        }
        return;
      }
    }
    if (queuedAdmission && !queuedAdmission.isCurrent()) return;
    if (startingConversationId) {
      if (chatRouteIsHeld(startingConversationId)) {
        if (queuedAdmission) missedDrainsRef.current.add(startingConversationId);
        reportChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
        return;
      }
      if (
        liveHandoffStopFor(startingConversationId) ||
        reattachedHandoffs.current.has(startingConversationId) ||
        (options.handoff && runningTurnKeyForView(startingConversationId)) ||
        deletedConversationIdsRef.current.has(startingConversationId) ||
        (queuedAdmission && replaying.current.has(startingConversationId))
      ) return;
      // Another send can start its turn during the wait.
      if (chatSendIsPending(startingConversationId)) {
        queueBehindPendingTurn();
        return;
      }
    }

    // A new request hides the stop card. A continue keeps it, so that a
    // continue that cannot start leaves the other choices.
    if (startingConversationId && !options.handoff) {
      clearTurnStop(startingConversationId);
    }
    const stopBeforeSend = startingConversationId ? turnStopsRef.current.get(startingConversationId) : undefined;
    const turnNavigationGeneration = navigationGenerationRef.current;
    const startingConversation = startingConversationId
      ? (conversationsRef.current.find(
          (conversation) => conversation.id === startingConversationId,
        ) ??
        savedDraftSummary)
      : null;
    const liveProjectId =
      startingConversation?.projectId ??
      (startingConversationId ? null : selectedProjectId);
    const requestProjectId = requestProjectIdForInput(
      startingConversationId !== null,
      liveProjectId,
      options.pinnedProjectId,
    );
    if (context && requestProjectId !== sourceProject) {
      reportChatError(t("Conversation is no longer available."));
      queuedAdmission?.reject();
      return;
    }
    let responseConversationId: string | null = null;
    let turnFailed = false;
    let handoffDispatched = false;
    const requestSettings = startingConversation
      ? requestSettingsForConversation(
          startingConversation,
          currentConversationIdRef.current === startingConversationId,
        )
      : startingConversationId
        ? {
            model: conversationDefaultsRef.current.model,
            effort: conversationDefaultsRef.current.effort,
          }
        : {
            model: options.background ? conversationDefaultsRef.current.model : selectedModelRef.current,
            effort: options.background ? conversationDefaultsRef.current.effort : selectedEffortRef.current,
          };
    const handoff = options.handoff ?? null;
    let requestModelSelection = handoff?.modelId ?? requestSettings.model;
    let requestModelInfo = modelsRef.current.find(
      (model) => model.id === requestModelSelection,
    );
    let requestModel =
      handoff?.model ??
      requestSettings.agentSessionModel ??
      requestModelForChatModel(requestModelInfo, requestModelSelection);
    const targetsProjectFreeDraft =
      requestProjectId === null &&
      (startingConversation === null || startingConversation.draftOnly);
    const requestConversationMode = targetsProjectFreeDraft
      ? "chat"
      : startingConversation
        ? modeForConversationSelection(startingConversation)
        : modeForComposerDraft(options.guidedTask === true, draftAgentMode);
    let requestAgentBackend =
      handoff?.agentBackend ??
      requestSettings.agentBackend ??
      agentBackendForModel(
        requestModelInfo,
        requestConversationMode === "agent",
      );
    if ((requestAgentBackend === "acp_session" || requestModel === "acp") && !featureFlagStore.getSnapshot().acpProvider) {
      reportChatError(t("Choose another model to send a message."));
      return;
    }
    let requestEffort = handoff?.effort ?? requestSettings.effort;
    // A continue keeps its account for the later turns of this
    // conversation only, and only on the backend of the continue (#126).
    const savedSubscriptionAccount = startingConversation?.agentBackend === requestAgentBackend
      ? startingConversation?.subscriptionAccountId : null;
    let requestAccountId =
      handoff?.accountId ?? savedSubscriptionAccount ??
      conversationAccountOverride(
        conversationAccountOverridesRef.current,
        startingConversationId,
        requestAgentBackend,
      );
    const provider = requestAgentBackend === "claude_session" ? "claude" : requestAgentBackend === "codex_session" ? "codex" : null;
    let subscriptionOnly = handoff ? handoff.returning === true : Boolean(savedSubscriptionAccount);
    // A first send can choose a subscription instead of the composer route.
    let firstSubscriptionReroute = false;
    if (!handoff && !subscriptionOnly && provider && (!startingConversation || startingConversation.messageCount === 0) &&
        !draftCredentialProfileId && resolveInputRoute(trimmedText, requestProjectId).kind === "chat" &&
        featureFlagStore.getSnapshot().agentChat && autoContinueSetting.getSnapshot().enabled) {
      const wallet = walletStore.getSnapshot().state;
      const state = wallet?.[provider];
      const id = requestAccountId ?? state?.activeId ?? null;
      const email = id && id !== SYSTEM_ACCOUNT_ID ? state?.accounts.find((item) => item.id === id)?.email ?? null : state?.systemDefault.email ?? null;
      if (usageLimitMemory.isLimited(provider, id, email)) {
        const target = automaticTargets({ agentKind: provider, laneKind: provider === "claude" ? "claudeSubscription" : "codexChatGpt",
          reason: "usageLimit", progress: "none", accountId: id, agentSessionId: "" }, wallet, modelsRef.current, usageLimitMemory)[0];
        const launch = target && handoffLaunch(target, provider === "claude" ? requestModel : modelsRef.current.find((model) => model.agentBackend === "claude_session")?.id ?? "");
        const model = launch && modelsRef.current.find((model) => model.agentBackend === launch.agentBackend && requestModelForChatModel(model, model.id) === launch.model);
        if (!launch || !model) {
          // An unavailable subscription is a send error, not a held route.
          queuedAdmission?.reject();
          reportChatError(t("No connected subscription is available. Check the usage limits in AI connections."));
          return;
        }
        requestModelInfo = model;
        requestModelSelection = model.id;
        requestModel = launch.model;
        requestAgentBackend = launch.agentBackend;
        requestEffort = model.defaultEffort;
        requestAccountId = launch.accountId;
        subscriptionOnly = true;
        firstSubscriptionReroute = true;
      }
    }
    const requestAgentSessionEffort =
      (requestModelInfo?.reasoningEfforts.length ?? 0) > 1
        ? requestEffort
        : undefined;
    const requestFastMode = startingConversation?.fastMode ?? draftFastMode;
    const requestCredentialProfileId =
      startingConversationId === null ? draftCredentialProfileId : null;
    const requestWorkflowMode = startingConversation
      ? startingConversation.workflowMode
      : requestDraftWorkflowMode;
    const inputRoute =
      requestWorkflowMode === "plan"
        ? ({ kind: "chat" } as const)
        : resolveInputRoute(trimmedText, requestProjectId);
    if (inputRoute.kind === "blocked_shell") {
      queuedAdmission?.reject();
      if (inputRoute.reason === "project_required") {
        reportChatError(t("Shell mode requires a project."));
      }
      return;
    }
    if (inputRoute.kind === "shell" && attachments.length > 0) {
      queuedAdmission?.reject();
      reportChatError(
        t("Image attachments are only available for chat messages, not shell commands."),
      );
      return;
    }
    const firstSubscriptionId = firstSubscriptionReroute && inputRoute.kind === "chat"
      ? startingConversationId ?? window.crypto.randomUUID()
      : null;
    if (firstSubscriptionId && !writeChatRouteHold(browserStorage(), firstSubscriptionId, true)) {
      reportChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
      return;
    }
    // The route and draft checks are complete. This send now owns the item.
    queuedAdmission?.admit();
    let finishFirstSubscriptionAttempt: () => void = () => {};
    if (firstSubscriptionId) {
      const attempt = new Promise<void>((resolve) => { finishFirstSubscriptionAttempt = resolve; });
      firstSubscriptionAttempts.current.set(firstSubscriptionId, attempt);
    }
    const submittedReferences = options.referenceIds ?? [];
    // References are not in the draft, so a message of references alone has no text.
    const unsentText = (options.editableText ?? submittedDraft) ||
      (options.clearComposerDraft && submittedReferences.length > 0 ? "" : trimmedText);
    let unsentReturned = false;
    let unsentTarget = startingConversationId;
    let terminalConversationId: string | null = null;
    const givenBack: Pick<WorkspaceBusyRetryRequest, "restoredDraft" | "queuedMessageId"> = {};
    // Do not put the unsent message over input composed while its turn was pending.
    const composerIsEmpty = (id: string | null) => id
      ? !draftsByConversationRef.current.get(id) && !draftAttachmentsByConversationRef.current.get(id)?.length
      : !draftRef.current && !draftAttachmentsRef.current.length;
    const queueUnsentMessage = (id: string, conversationId: string) => {
      replaceQueuedMessages(withFailedFirst(queuedRef.current, {
        id,
        text: trimmedText,
        conversationId,
        origin: "user",
        referenceIds: submittedReferences.length > 0 ? submittedReferences : undefined,
        mentions: options.mentions?.length ? options.mentions : undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        ...(conversationId === NEW_THREAD ? {
          pinnedProjectId: requestProjectId,
          pinnedWorkspaceId: newConversationWorkspaceId,
          pinnedApprovalPolicy: requestDraftApprovalPolicy,
          pinnedWorkflowMode: requestDraftWorkflowMode,
        } : {}),
        editableText: options.clearComposerDraft || conversationId === NEW_THREAD ? unsentText : options.editableText,
      }));
    };
    // The queue must not go out before the message that the composer offers again.
    // A message in transfer from the composer is not in the queue yet.
    const holdQueueBehindUnsent = (id: string | null) => {
      if (id && (heldQueueWriter.savingDraft.has(id) ||
          queuedRef.current.some((item) => item.conversationId === id))) setQueueHeld(id, true);
    };
    const returnToComposer = (id: string | null) => {
      if (!composerIsEmpty(id)) return false;
      const savedDraft = conversationsRef.current.find((conversation) => conversation.id === id)?.draft;
      restoreComposerDraftLocally(id, unsentText, attachments);
      if (submittedReferences.length > 0) {
        setReferenceIds((current) => [...new Set([...submittedReferences, ...current])]);
      }
      // A scheduled or running save still has the draft without this message.
      if (id && (startingConversation?.draftOnly || draftSaveTimersRef.current.has(id) ||
          draftSavePromisesRef.current.has(id) || unsentText !== (savedDraft ?? ""))) {
        scheduleConversationDraftSave(id, unsentText);
      }
      givenBack.restoredDraft = unsentText;
      return true;
    };
    const unsentViewIsOpen = () => currentConversationIdRef.current === unsentTarget && !options.background &&
      // A terminal send opens its own view.
      (terminalConversationId !== null || (navigationIsCurrent(turnNavigationGeneration) &&
        (startingConversationId !== null || chatErrorVisit === currentChatVisit())));
    const receipt = holdForSend({
      clear() {
        if (!options.clearComposerDraft) return;
        const id = startingConversationId;
        const text = id ? draftsByConversationRef.current.get(id) ?? "" : "";
        const newerText = text.startsWith(submittedDraft) ? text.slice(submittedDraft.length).trimStart() : text;
        const newerAttachments = (id ? draftAttachmentsByConversationRef.current.get(id) ?? [] : [])
          .filter((entry) => !attachments.some((sent) => sent.id === entry.id));
        // The saved draft stays until storage has the message.
        if (id) {
          unsavedDraftsRef.current.delete(id);
          draftClearsRef.current.add(id);
        }
        clearComposerDraftLocally(id);
        if (newerText || newerAttachments.length > 0) restoreComposerDraftLocally(id, newerText, newerAttachments);
        // A save that started after Send still has the text of this message.
        const lastSave = id ? draftSavePromisesRef.current.get(id) : undefined;
        if (id && (draftSaveTimersRef.current.has(id) || (lastSave && lastSave !== sentDraftSave))) {
          scheduleConversationDraftSave(id, newerText);
        }
        if (submittedReferences.length > 0) {
          setReferenceIds(
            (current) => current.filter((entry) => !submittedReferences.includes(entry)),
            referenceScope(id, inputProjectId),
          );
        }
      },
      discard() {
        if (unsentTarget && (options.clearComposerDraft || composerIsEmpty(unsentTarget))) {
          forgetReturnedMessage(unsentTarget);
        }
        // Storage clears the draft of a chat message itself. A terminal message has no row.
        const id = terminalConversationId;
        if (!id && startingConversationId) saveDraftAfterMessage(startingConversationId);
        if (!id || options.waitForDelivery || queuedAdmission?.durable) return;
        void ipc.storage.consumeConversationDraft({ conversationId: id }).then((summary) => {
          upsertConversationSummary(summary);
          const newerText = draftsByConversationRef.current.get(id);
          if (newerText) scheduleConversationDraftSave(id, newerText);
        }).catch((error) => reportChatError(errorMessage(error)));
      },
      giveBack() {
        // The goal, a handoff, the review card and a background retry keep their own copy.
        // So does the queue of a saved message.
        if (unsentReturned || handoff || options.origin === "goal" || options.waitForDelivery || options.outcome ||
            queuedAdmission?.durable || (unsentTarget && deletedConversationIdsRef.current.has(unsentTarget))) return;
        unsentReturned = true;
        const fromComposer = options.clearComposerDraft || options.editableText !== undefined;
        if (fromComposer && unsentViewIsOpen() && returnToComposer(unsentTarget)) {
          if (unsentTarget && opensTerminalForSend) keepReturnedMessage(unsentTarget);
          holdQueueBehindUnsent(unsentTarget);
          return;
        }
        // The card of the guided task offers its own retry.
        if (options.guidedTask && !startingConversation?.draftOnly) return;
        const id = queuedMessageId();
        givenBack.queuedMessageId = id;
        if (!unsentTarget) {
          queueUnsentMessage(id, NEW_THREAD);
          return;
        }
        const conversationId = unsentTarget;
        setQueueHeld(conversationId, true);
        queueUnsentMessage(id, conversationId);
        if (!options.clearComposerDraft) return;
        // With the message in the saved queue, a restart must not show it as a draft too.
        void heldQueueWriter.flush(conversationId).then(async (saved) => {
          if (!saved || deletedConversationIdsRef.current.has(conversationId)) return;
          if (!draftsByConversationRef.current.get(conversationId)) {
            scheduleConversationDraftSave(conversationId, "");
            return;
          }
          // Newer text has its own save. The next Send would wait for a second one, so repeat only a refused save.
          await draftSavePromisesRef.current.get(conversationId)?.catch(() => undefined);
          if (!unsavedDraftsRef.current.has(conversationId) || deletedConversationIdsRef.current.has(conversationId)) return;
          await flushConversationDraft(conversationId);
        }).catch(() => undefined);
      },
    });
    const requestSessionMode = handoff || subscriptionOnly
      ? "gui"
      : requestConversationMode === "agent"
        ? agentTerminalMode(
            agentTerminalAppStore.getSnapshot(),
            probeForGhostty(connectGateProbe),
          )
        : "gui";
    const opensTerminalForSend =
      inputRoute.kind === "chat" &&
      isSessionBackend(requestAgentBackend) &&
      requestSessionMode !== "gui";
    // A queued message can go out after the user moved to another project. The
    // workspace on screen belongs to that project, so it is not used here.
    const newConversationWorkspaceId = options.pinnedWorkspaceId ??
      (requestProjectId === selectedProjectIdRef.current ? selectedWorkspaceIdRef.current : null);
    const requestAgentMode =
      !targetsProjectFreeDraft &&
      (options.guidedTask === true ||
        (startingConversation ? startingConversation.agentMode : draftAgentMode));
    // An agent conversation: the terminal opens at send and the turn runs inside it —
    // no GUI turn to wait through before the surface appears.
    if (
      opensTerminalForSend &&
      requestSessionMode === "terminal_embedded" &&
      options.origin !== "goal" &&
      requestWorkflowMode !== "plan" &&
      attachments.length === 0
    ) {
      // The policy comes from the project of the message, not the one on screen.
      const requestProject = requestProjectId === (composerProject?.id ?? null)
        ? composerProject
        : (projects.find((project) => project.id === requestProjectId) ?? null);
      const terminalDelivery = await sendIntoConversationTerminal({
        conversationId: startingConversationId,
        chatErrorVisit,
        text: context ? `${trimmedText}\n\n${context}` : trimmedText,
        agentBackend: requestAgentBackend,
        model: requestModel,
        effort: requestAgentSessionEffort,
        projectId: requestProjectId,
        workspaceId: newConversationWorkspaceId,
        draftApprovalPolicy: requestDraftApprovalPolicy,
        waitForDelivery: queuedAdmission?.durable || options.waitForDelivery,
        onSettled(conversationId, delivered) {
          terminalConversationId = conversationId;
          unsentTarget = conversationId;
          if (delivered) receipt.stored();
          else receipt.refused();
        },
        permissionMode: options.guidedTask ? "read_only" : effectivePolicy(
          (startingConversation
            ? startingConversation.approvalPolicyOverride
            : requestDraftApprovalPolicy) ??
            requestProject?.approvalPolicy ??
            null,
          conversationDefaultsRef.current.approvalPolicy,
          requestProject?.trustLevel ?? null,
        ),
      });
      if (terminalDelivery === "sent") queuedAdmission?.accept();
      if (terminalDelivery !== "unavailable") return terminalDelivery === "sent";
    }
    const optimisticConversationId = startingConversationId ?? "pending";
    const pendingNewTurn: PendingNewTurn | null =
      startingConversationId === null
        ? {
            conversationId: null,
            freshViewRequested: options.background === true,
            cancelDispatched: false,
            navigationGeneration: turnNavigationGeneration,
            knownConversationIds: new Set(
              [
                ...conversationsRef.current.map(
                  (conversation) => conversation.id,
                ),
                ...[
                  ...conversationTurnStore.getSnapshot()
                    .runningConversationIds,
                ].filter(
                  (conversationId) => conversationId !== NEW_THREAD,
                ),
              ],
            ),
          }
        : null;
    if (pendingNewTurn && !options.background && currentConversationIdRef.current === null) {
      const projectId = selectedProjectIdRef.current;
      pendingNewTurn.input = {
        projectId, ended: false, queuedIds: new Set(),
        copy: waitingDraftScope(window.crypto.randomUUID(), projectId),
      };
      composerTurnRef.current = pendingNewTurn;
      newTurnInputsRef.current.add(pendingNewTurn.input);
      copyNewTurnInputs();
    }
    const handoffStopKey = pendingNewTurn ?? startingTurnKey;
    const handoffStop: ReturnType<typeof createHandoffStop> | null = handoff && createHandoffStop({
      requestId: window.crypto.randomUUID(),
      isCurrent: () => liveHandoffStops.current.get(handoffStopKey) === handoffStop,
      conversationId: () => pendingNewTurn?.conversationId ?? startingConversationId,
      readPending: (conversationId) => ipc.agent.sessionPendingHandoff({ conversationId }),
      cancel: (conversationId, handoffAttemptId) => ipc.chat.cancel({ conversationId, handoffAttemptId }),
      schedule: (callback, delayMs) => { window.setTimeout(callback, delayMs); },
    });
    if (handoffStop) liveHandoffStops.current.set(handoffStopKey, handoffStop);
    const turnIsVisible = (conversationId: string | null) =>
      navigationIsCurrent(turnNavigationGeneration) &&
      (pendingNewTurn === null || chatErrorVisit === currentChatVisit()) &&
      pendingNewTurn?.freshViewRequested !== true &&
      (currentConversationIdRef.current === conversationId ||
        (startingConversationId === null &&
          currentConversationIdRef.current === null));
    const requestStartedAt = Date.now();
    const chatDispatch = !handoff && inputRoute.kind === "chat"
      ? createChatDispatch(firstSubscriptionId ?? startingConversationId)
      : undefined;
    conversationTurnStore.setConversationTurnState(startingTurnKey, {
      chatDispatch,
      startedAt: requestStartedAt,
      chatErrorVisit,
      pendingNewTurn,
      cancelRequested: false,
      normalCancelRequested: false,
      cancelAndRevertRequested: false,
      cancelAndRevertDispatched: false,
      cancelAndRevertPending: false,
      cancelAndRevertTurn: false,
      cancelAndRevertDrain: false,
      stopAndRevertAvailable:
        !handoff && requestProjectId !== null &&
        requestWorkflowMode !== "plan" &&
        (inputRoute.kind === "shell" || requestAgentMode),
    });
    conversationRequestSettingsRef.current.set(
      startingTurnKey,
      handoff
        ? {
            model: requestModelSelection,
            effort: requestEffort,
            agentBackend: requestAgentBackend,
            agentSessionModel: requestModel,
          }
        : requestSettings,
    );
    // The IPC result can be on either side of the native route write. It
    // only makes this conversation eligible for proof from a later read.
    const recordSubscriptionSettlement = (conversationId: string) => {
      if (conversationId !== firstSubscriptionId || explicitRouteWrites.current.has(conversationId) ||
          deletedConversationIdsRef.current.has(conversationId)) return;
      settledSubscriptionRoutes.current.set(conversationId, {
        expected: { conversationId, agentBackend: requestAgentBackend, accountId: requestAccountId, model: requestModel },
        settings: { model: requestModelSelection, effort: requestEffort,
          agentBackend: requestAgentBackend, agentSessionModel: requestModel },
        afterRead: conversationReadClock.current,
      });
    };
    setConversationRunning(startingConversationId, true);
    if (startingConversationId) missedDrainsRef.current.delete(startingConversationId);
    const prepareTranscript = () => {
      if (turnIsVisible(startingConversationId)) reportChatError(null);
      if (!startingConversationId) return;
      conversationTurnStore.setStreamBuffer(startingConversationId, "");
      setReasoningByConversation((current) => ({
        ...current,
        [startingConversationId]: "",
      }));
      setToolCallsByConversation((current) => {
        const next = { ...current };
        delete next[startingConversationId];
        return next;
      });
      setTaskPlansByConversation((current) => {
        const next = { ...current };
        delete next[startingConversationId];
        return next;
      });
      setPendingApprovals((current) => {
        const next = { ...current };
        delete next[startingConversationId];
        return next;
      });
    };
    // Keep the source transcript state and retry action until dispatch.
    if (!handoffStop) prepareTranscript();
    const optimisticConversationVisible =
      !options.background && currentConversationIdRef.current === startingConversationId;
    const optimisticMessageId = `local-${handoffStop?.requestId ?? Date.now()}`;
    if (optimisticConversationVisible) {
      setMessages((current) => [
        ...current,
        {
          id: optimisticMessageId,
          conversationId: optimisticConversationId,
          role: "user",
          content: trimmedText,
          createdAt: new Date().toISOString(),
          model: requestModel,
          error: false,
          attachments: attachments.length > 0 ? attachments : undefined,
        },
      ]);
      if (
        options.origin !== "goal" ||
        trimmedText === GOAL_KICKOFF_TEXT
      ) {
        setTranscriptScrollSignal((current) => current + 1);
      }
    }

    let settleFirstSend = () => {};
    if (startingConversationId && startingConversation?.draftOnly) {
      const id = startingConversationId;
      let resolveFirstSend = () => {};
      const firstSend = new Promise<void>((resolve) => { resolveFirstSend = resolve; });
      firstSendsInFlightRef.current.set(id, firstSend);
      settleFirstSend = () => {
        if (firstSendsInFlightRef.current.get(id) === firstSend) firstSendsInFlightRef.current.delete(id);
        resolveFirstSend();
      };
    }
    if (startingConversationId && !queuedAdmission) setQueueHeld(startingConversationId, false);
    let undelivered = false;
    // Stop ended the turn before the CLI had the message. Give it back once.
    const returnUnsentMessage = (id: string | null) => {
      if (!id || unsentReturned || handoff || options.origin === "goal" ||
          deletedConversationIdsRef.current.has(id)) return;
      unsentReturned = true;
      if (queuedAdmission?.durable) {
        // Its queue still has the message, unless a read during the turn took it out.
        if (queuedAdmission.isCurrent() || !queuedAdmission.heldQueueId || !queueConversationId) return;
        setQueueHeld(queueConversationId, true);
        queueUnsentMessage(queuedAdmission.heldQueueId, queueConversationId);
        return;
      }
      // The review card and a retry in a new worktree keep their own copy.
      if (options.waitForDelivery || options.outcome) return;
      const isOpen = currentConversationIdRef.current === id;
      if (!composerIsEmpty(id) || (submittedReferences.length > 0 && !isOpen)) {
        setQueueHeld(id, true);
        const itemId = queuedMessageId();
        // Storage put the message in the draft.
        returnedDraftsRef.current.set(id, itemId);
        queueUnsentMessage(itemId, id);
        return;
      }
      restoreComposerDraftLocally(id, unsentText, attachments);
      if (unsentText) void persistConversationDraft(id, unsentText);
      if (isOpen) {
        if (submittedReferences.length > 0) {
          setReferenceIds((current) => [...new Set([...submittedReferences, ...current])]);
        }
        setComposerFocusSignal((current) => current + 1);
      }
      holdQueueBehindUnsent(id);
    };
    const storageHasMessage = async (conversationId: string | null) => {
      const storedText = inputRoute.kind === "shell" ? `!${inputRoute.command}` : trimmedText;
      const ids = conversationId ? [conversationId]
        : (await ipc.storage.listConversations().catch(() => []))
          .filter((row) => pendingNewTurn && !pendingNewTurn.knownConversationIds.has(row.id) &&
            row.projectId === requestProjectId)
          .map((row) => row.id);
      for (const id of ids) {
        const messages = await ipc.storage.getMessages({ conversationId: id }).catch(() => []);
        if (messages.some((stored) => stored.role === "user" && stored.content === storedText &&
            Date.parse(stored.createdAt) >= requestStartedAt)) return true;
      }
      return false;
    };
    try {
      let requestWorkspaceId = newConversationWorkspaceId;
      if (startingConversationId) {
        const workspace = workspaceIdForConversation(startingConversationId);
        const resolved = await (chatDispatch ? chatDispatch.prepare(workspace) : workspace);
        if (resolved === undefined) return;
        requestWorkspaceId = resolved;
      }
      if (firstSubscriptionId && startingConversationId === null) {
        // Reserve a durable ID before IPC can start a restricted turn. The
        // existing draft command also preserves the mode of a new conversation.
        const draft = ipc.storage.createConversationDraft({
          conversationId: firstSubscriptionId, draft: trimmedText, model: requestModelSelection,
          projectId: requestProjectId, workspaceId: requestWorkspaceId,
          mode: requestConversationMode, agentMode: requestAgentMode, workflowMode: requestWorkflowMode,
          credentialProfileId: null, agentBackend: null, agentSessionModel: null,
          approvalPolicy: requestDraftApprovalPolicy, fastMode: requestFastMode,
        });
        await (chatDispatch ? chatDispatch.prepare(draft) : draft);
        if (chatDispatch?.stopped) {
          void recoverStoppedDraft(draft, submittedDraft || trimmedText, {
            restore(value) {
              if (!turnIsVisible(firstSubscriptionId)) return;
              if (!composerIsEmpty(null)) {
                queueUnsentMessage(queuedMessageId(), NEW_THREAD);
                return;
              }
              // setDraft would immediately create another conversation.
              draftRef.current = value;
              setDraftState(value);
              setDraftAttachments(attachments);
              if (options.referenceIds?.length) setReferenceIds(options.referenceIds);
              setComposerFocusSignal((current) => current + 1);
            },
            clearDraft: ipc.storage.setConversationDraft,
            remove(id) {
              writeChatRouteHold(browserStorage(), id, false);
              removeDraftConversation(id);
            },
          }).catch((error) => reportChatError(errorMessage(error)));
          return;
        }
      }
      if (handoffStop?.stopped || chatDispatch?.stopped) return;
      if (opensTerminalForSend) updateTerminalOpening(startingTurnKey, { type: "start" });
      if (handoffStop) prepareTranscript();
      if (handoff) {
        handoffDispatched = true;
        handoff.outcome.sent = true;
      }
      const queueArgs = queuedAdmission?.heldQueueId ? { heldQueueId: queuedAdmission.heldQueueId } : {};
      const sendChat = () => ipc.chat.send({
        ...queueArgs,
        ...(queueConversationId && queueConversationId !== startingConversationId
          ? { heldQueueConversationId: queueConversationId } : {}),
        // The goal, a handoff, the review card and the queue of a saved message keep their own copy.
        ...(handoff || options.origin === "goal" || options.waitForDelivery || queuedAdmission?.durable ? {}
          : { unsentDraft: (!options.outcome && unsentText) || trimmedText }),
        conversationId: firstSubscriptionId ?? startingConversationId,
        ...(chatDispatch ? { dispatchId: chatDispatch.id } : {}),
        text: trimmedText,
        model: requestModel,
        effort: requestEffort,
        agentSessionEffort: requestAgentSessionEffort,
        fastMode: requestFastMode,
        projectId: requestProjectId,
        workspaceId: requestWorkspaceId,
        agentMode: requestAgentMode,
        approvalPolicy:
          options.guidedTask
            ? "read_only"
            : startingConversationId === null ? requestDraftApprovalPolicy : null,
        workflowMode: requestWorkflowMode,
        ...(requestCredentialProfileId
          ? { credentialProfileId: requestCredentialProfileId }
          : {}),
        userInitiated: options.origin !== "goal",
        conversationContext: context,
        mentions: options.mentions?.length ? options.mentions : undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        agentBackend: requestAgentBackend,
        conversationMode:
          startingConversationId === null ? requestConversationMode : undefined,
        ...(requestAccountId ? { accountId: requestAccountId } : {}),
        ...(handoffStop ? { freshSession: true, handoffRequestId: handoffStop.requestId } : {}),
        ...(handoff?.automatic ? { automaticContinuation: true } : {}),
        ...(subscriptionOnly ? { subscriptionOnly: true } : {}),
      });
      const transport = inputRoute.kind === "shell"
        ? ipc.chat.runShell({
            ...queueArgs,
            conversationId: startingConversationId,
            command: inputRoute.command,
            model: requestModel,
            projectId: inputRoute.projectId,
            workspaceId: requestWorkspaceId,
            agentMode: requestAgentMode,
            approvalPolicy:
              options.guidedTask
                ? "read_only"
                : startingConversationId === null ? requestDraftApprovalPolicy : null,
            fastMode: requestFastMode,
          })
        : handoffStop ? handoffStop.dispatch(sendChat) : chatDispatch?.dispatch(sendChat);
      if (!transport) return;
      const response = await (firstSubscriptionId ? transport.then(
        (result) => {
          recordSubscriptionSettlement(result.conversationId);
          return result;
        },
        (error) => {
          recordSubscriptionSettlement(firstSubscriptionId);
          throw error;
        },
      ) : transport);
      responseConversationId = response.conversationId;
      undelivered = response.promptNotDelivered === true;
      if (!undelivered) {
        receipt.stored();
        if (options.outcome) options.outcome.accepted = true;
        // Release the reservation before the finally block drains the next item.
        queuedAdmission?.accept();
      } else if (startingConversationId) {
        returnUnsentMessage(startingConversationId);
      }
      if (options.guidedTask) {
        guidedChatConversationIdRef.current = response.conversationId;
      }
      if (opensTerminalForSend && guidedTerminalTrackingArmedRef.current) {
        guidedTerminalConversationIdRef.current = response.conversationId;
      }
      if (opensTerminalForSend) {
        moveTerminalOpening(startingTurnKey, response.conversationId);
      }
      if (isSessionBackend(requestAgentBackend)) {
        await agentSessionStore.refreshSessions().catch(() => undefined);
      }
      if (opensTerminalForSend && requestSessionMode === "terminal_ghostty") {
        updateTerminalOpening(response.conversationId, { type: "attach" });
      }
        if (requestCredentialProfileId && inputRoute.kind === "chat") {
        setDraftCredentialProfileId((current) =>
          current === requestCredentialProfileId ? null : current,
        );
      }
      applyFastResponseMetadata(response);
      if (pendingNewTurn) {
        resolvePendingNewTurnConversation(
          pendingNewTurn,
          response.conversationId,
        );
      }
      appendSkippedMentionNotices(response.conversationId, response.skippedMentions);
      if (firstSubscriptionId) {
        await loadConversations().catch(() => undefined);
      }
      if (turnIsVisible(response.conversationId)) {
        switchComposerDraft(response.conversationId, true);
        void openConversation(response.conversationId, { load: false, preserveChatVisit: pendingNewTurn !== null });
        if (undelivered) returnUnsentMessage(response.conversationId);
        await loadMessages(response.conversationId, {
          preserveToolCalls: true,
          navigationGeneration: turnNavigationGeneration,
          replyEffort: { text: response.assistantMessage, effort: requestEffort, startedAt: requestStartedAt },
        });
      }
      if (!firstSubscriptionId) await loadConversations();
      await refreshStatus();
      await refreshSavingsTotals();
    } catch (error) {
      if (handoffStop?.stopped && !handoffDispatched) return;
      turnFailed = true;
      // A provider can fail after SQLite commits the user message and removes its queue ID.
      if (queuedAdmission && !responseConversationId) await acceptStoredMessage(queuedAdmission);
      const firstSendFailed = Boolean(!queuedAdmission?.durable && startingConversationId && startingConversation?.draftOnly);
      if (startingConversationId && firstSendFailed) {
        setQueueHeld(startingConversationId, true);
      }
      // The transcript has the message, so the composer and the queue must not
      // offer it again. After a failed read the text stays available.
      const messageStored = !queuedAdmission?.durable && !handoff && !responseConversationId &&
        await storageHasMessage(pendingNewTurn?.conversationId ?? startingConversationId);
      const rejection = handoff?.automatic && handoffDispatched ? parsePreSubmitRejection(error) : null;
      if (handoff) {
        handoff.outcome.failed = true;
        if (rejection) handoff.outcome.preSubmitRejection = rejection;
      }
      let requestConversationId =
        responseConversationId ??
        pendingNewTurn?.conversationId ??
        startingConversationId;
      const takeBackError = takeBackFailure(error);
      const message = rejection?.message ?? (takeBackError === null ? errorMessage(error)
        : t("The agent did not get the message. Halv could not remove it from the conversation: {error}", { error: takeBackError }));
      if (takeBackError !== null) holdQueueBehindUnsent(requestConversationId);
      if (opensTerminalForSend) {
        updateTerminalOpening(
          responseConversationId ??
            pendingNewTurn?.conversationId ??
            startingTurnKey,
          { type: "fail", message },
        );
      }
      const workspaceBusyFailure =
        message.toLowerCase().includes(WORKSPACE_BUSY_ERROR_TEXT) &&
        inputRoute.kind === "chat";
      let conversationsReloaded = false;
      if (
        workspaceBusyFailure &&
        !requestConversationId &&
        pendingNewTurn &&
        requestProjectId !== null
      ) {
        const conversationRows = await loadConversations().catch(() => null);
        conversationsReloaded = conversationRows !== null;
        const createdConversation = conversationRows?.find(
          (conversation) =>
            !pendingNewTurn.knownConversationIds.has(conversation.id) &&
            conversation.projectId === requestProjectId &&
            conversation.messageCount === 0,
        );
        if (createdConversation) {
          resolvePendingNewTurnConversation(
            pendingNewTurn,
            createdConversation.id,
          );
          requestConversationId = createdConversation.id;
        }
      }
      let firstSubscriptionRows: ConversationSummary[] | null = null;
      if (firstSubscriptionId) {
        firstSubscriptionRows = await loadConversations().catch(() => null);
        if (!requestConversationId && pendingNewTurn && firstSubscriptionRows?.some((row) => row.id === firstSubscriptionId)) {
          resolvePendingNewTurnConversation(pendingNewTurn, firstSubscriptionId);
          requestConversationId = firstSubscriptionId;
        }
        conversationsReloaded = true;
      }
      // The new conversation can hold the message although its reply failed.
      // Open it, so the message and the error do not stay in an empty view.
      // If the user left that view, only the input that waits goes there.
      if (
        pendingNewTurn && !handoff && !workspaceBusyFailure &&
        inputRoute.kind === "chat" && !opensTerminalForSend &&
        (turnIsVisible(requestConversationId) || pendingNewTurn.input?.left) &&
        !conversationTurnState(requestConversationId)?.cancelAndRevertTurn
      ) {
        const rows = firstSubscriptionId ? firstSubscriptionRows : await loadConversations().catch(() => null);
        conversationsReloaded ||= rows !== null;
        const candidates = (rows ?? []).filter((row) =>
          row.messageCount > 0 && !deletedConversationIdsRef.current.has(row.id) &&
          (requestConversationId
            ? row.id === requestConversationId
            : !pendingNewTurn.knownConversationIds.has(row.id) &&
              row.projectId === requestProjectId &&
              (newConversationWorkspaceId === null || row.workspaceId === newConversationWorkspaceId)));
        const summary = candidates.length === 1 ? candidates[0] : null;
        const opensSummary = turnIsVisible(requestConversationId);
        if (summary && (opensSummary || pendingNewTurn.input?.left)) {
          resolvePendingNewTurnConversation(pendingNewTurn, summary.id);
          requestConversationId = summary.id;
        }
        if (summary && opensSummary) {
          // An empty composer must not hide a draft that this conversation has.
          switchComposerDraft(summary.id, draftRef.current !== "" || draftAttachmentsRef.current.length > 0);
          void openConversation(summary.id, { summary, load: false, preserveChatVisit: true });
          await loadMessages(summary.id, {
            preserveToolCalls: true,
            navigationGeneration: turnNavigationGeneration,
          }).catch(() => undefined);
        }
      }
      // Load the stored reply of the failed turn, with the user message ID
      // and the turn diffs. A turn that wrote files before it failed keeps
      // its Turn Diff card, and its reply offers Retry. Load before the
      // error is set, as a failed Retry does: a load clears the error.
      if (
        startingConversationId !== null &&
        requestConversationId === startingConversationId &&
        !opensTerminalForSend &&
        turnIsVisible(startingConversationId) &&
        !deletedConversationIdsRef.current.has(startingConversationId)
      ) {
        await loadMessages(startingConversationId, {
          preserveToolCalls: true,
          navigationGeneration: turnNavigationGeneration,
        }).catch(() => undefined);
      }
      const failedTurnState = conversationTurnState(requestConversationId);
      if (options.outcome) {
        options.outcome.error = message;
        // Stop and revert already gives the text back.
        if (failedTurnState?.cancelAndRevertTurn) options.outcome.accepted = true;
      }
      let busyRetry: WorkspaceBusyRetryRequest | null = null;
      if (
        chatErrorVisit === currentChatVisit() &&
        (takeBackError !== null || (!failedTurnState?.cancelAndRevertTurn && !failedTurnState?.cancelRequested)) &&
        turnIsVisible(requestConversationId) &&
        (!requestConversationId ||
          !deletedConversationIdsRef.current.has(requestConversationId))
      ) {
        if (
          workspaceBusyFailure &&
          requestConversationId &&
          requestProjectId !== null
        ) {
          busyRetry = {
            conversationId: requestConversationId,
            projectId: requestProjectId,
            text: trimmedText,
            options: { ...options, attachments },
            queuedMessageId: queuedAdmission?.isCurrent() ? queuedAdmission.heldQueueId : undefined,
          };
          workspaceBusyRetryRef.current = busyRetry;
        } else {
          workspaceBusyRetryRef.current = null;
        }
        reportChatError(message);
      }
      if (!conversationsReloaded) {
        await loadConversations().catch(() => undefined);
      }
      unsentTarget = startingConversationId === null && currentConversationIdRef.current === null &&
        chatErrorVisit === currentChatVisit() ? null : requestConversationId;
      if (messageStored) receipt.stored();
      const returnsToComposer = options.clearComposerDraft && !handoff && !responseConversationId &&
        !unsentReturned && unsentText !== "";
      if (messageStored || failedTurnState?.cancelAndRevertTurn) {
        // The history has the message of an ongoing conversation, and the
        // composer offers it again. The queue does not, because it would send it twice.
        if (returnsToComposer && startingConversationId && !(messageStored && firstSendFailed) && unsentViewIsOpen()) {
          returnToComposer(startingConversationId);
        }
      } else if (!responseConversationId) {
        receipt.refused();
        if (unsentReturned && startingConversationId === null) {
          setMessages((current) => current.filter((entry) => entry.id !== optimisticMessageId));
        }
      }
      if (busyRetry) Object.assign(busyRetry, givenBack);
      await refreshStatus().catch(() => undefined);
      await refreshSavingsTotals().catch(() => undefined);
    } finally {
      settleFirstSend();
      if (pendingNewTurn?.input) {
        pendingNewTurn.input.ended = true;
        giveNewTurnInput(pendingNewTurn);
        copyNewTurnInputs();
      }
      const drainConversationId =
        responseConversationId ??
        pendingNewTurn?.conversationId ??
        startingConversationId;
      const finishedTurnState = conversationTurnState(drainConversationId);
      const wasCancelRequested = finishedTurnState?.cancelRequested ?? false;
      const wasCancelAndRevert =
        finishedTurnState?.cancelAndRevertTurn ?? false;
      const cancelAndRevertDrain =
        finishedTurnState?.cancelAndRevertDrain ?? false;
      setConversationRunning(drainConversationId, false);
      if (handoffStop && liveHandoffStops.current.get(handoffStopKey) === handoffStop) {
        liveHandoffStops.current.delete(handoffStopKey);
      }
      const stoppedBeforeSend = chatDispatch?.stopped || (handoffStop?.stopped === true && !handoffDispatched);
      if ((stoppedBeforeSend || undelivered) && optimisticConversationVisible) {
        setMessages((current) => current.filter((message) => message.id !== optimisticMessageId));
      }
      if (chatDispatch?.stopped) {
        // Typing created the draft row before Send. It goes back to how it was.
        if (firstSubscriptionId && startingConversationId && startingConversation?.draftOnly &&
            startingConversation.messageCount === 0 &&
            !deletedConversationIdsRef.current.has(startingConversationId)) {
          writeChatRouteHold(browserStorage(), startingConversationId, false);
        }
        returnUnsentMessage(startingConversationId);
      } else if (undelivered) {
        returnUnsentMessage(responseConversationId);
      }
      if (handoff) {
        handoff.outcome.cancelled = handoffStop?.stopped || wasCancelRequested || wasCancelAndRevert;
        if (handoff.outcome.preSubmitRejection && drainConversationId) {
          const turn = conversationTurnStore.getSnapshot();
          handoff.outcome.observedProgress = Boolean(
            turn.streamBuffersByConversation.get(drainConversationId) ||
              turn.toolCallsByConversation[drainConversationId]?.length,
          );
        }
      }
      if (drainConversationId && !stoppedBeforeSend) {
        conversationTurnStore.deleteStreamBuffer(drainConversationId);
      }
      if (drainConversationId === null) {
        conversationRequestSettingsRef.current.delete(NEW_THREAD);
      }
      clearConversationTurnState(drainConversationId);
      const newStop = drainConversationId ? turnStopsRef.current.get(drainConversationId) : undefined;
      if (handoff && newStop !== stopBeforeSend) handoff.outcome.stop = newStop;
      if (firstSubscriptionId) {
        firstSubscriptionAttempts.current.delete(firstSubscriptionId);
        finishFirstSubscriptionAttempt();
      }
      // Confirmation makes the route eligible for later user actions. The
      // first restricted attempt never starts a continuation or queue drain.
      if (!firstSubscriptionId && !handoff && drainConversationId && newStop && newStop !== stopBeforeSend && turnFailed &&
          !wasCancelRequested && !wasCancelAndRevert && inputRoute.kind === "chat" && !opensTerminalForSend &&
          featureFlagStore.getSnapshot().agentChat && autoContinueSetting.getSnapshot().enabled) {
        void continueAutomatically(drainConversationId, newStop);
      }
      if (queuedAdmission?.durable && (undelivered || !responseConversationId) && queueConversationId &&
          queueIsReleasing(queueConversationId) &&
          queuedRef.current.some((item) => item.conversationId === queueConversationId)) {
        setQueueHeld(queueConversationId, true);
      }
      const drains = cancelAndRevertDrain || (!stoppedBeforeSend && !undelivered && !wasCancelAndRevert &&
        (!turnFailed || wasCancelRequested || handoffStop?.stopped));
      if (pendingNewTurn && (!drains || firstSubscriptionId)) moveNewTurnQueue(pendingNewTurn);
      if (drains && !firstSubscriptionId) {
        dispatchNextQueuedMessage(drainConversationId);
      } else if (drains && drainConversationId) {
        missedDrainsRef.current.add(drainConversationId);
      }
    }
    return responseConversationId !== null && !undelivered;
  }

  sendMessageRef.current = sendMessage;
  startNewConversationForProjectRef.current = startNewConversationForProject;

  function handleSendTurnReview(conversationId: string, text: string) {
    const key = JSON.stringify([conversationId, text]);
    const pending = pendingTurnReviews.current.get(key);
    if (pending) return pending;
    if (conversationId !== currentConversationId) return Promise.resolve(false);
    const action = composerPrimaryAction({
      attachmentCount: 0,
      cancelAndRevertPending,
      hasText: true,
      inputRoute: "chat",
      proxyDown: status.sidecar?.state === "error",
      queueAvailable: composerQueueAvailable,
      sendPending: composerSendPending,
      slashCommand: false,
      steerAvailable: composerSteerAvailable,
    });
    if (action.disabledReason || action.kind === "stop") return Promise.resolve(false);

    const send = (action.kind === "steer"
      ? deliverTurnReview({
          deliver: () => handleSteerMessage(text, [], conversationId).then(() => true),
        })
      : deliverTurnReview({
          deliver: () => handleQueueMessage(text, [], [], conversationId, true),
          countStored: () => ipc.storage.countUserMessages({ conversationId, text }),
        })
    ).finally(() => pendingTurnReviews.current.delete(key));
    pendingTurnReviews.current.set(key, send);
    return send;
  }

  function handleSend(
    mentions: string[] = [],
    attachments: ImageAttachment[] = [],
  ) {
    const text = referencedText(draft, references);
    if (!text && attachments.length === 0) {
      return;
    }
    const rewind = activeRewind(
      conversationRewindsRef.current,
      conversationTargetForNewInput(),
      messages,
    );
    if (rewind) {
      if (
        conversationTurnStore
          .getSnapshot()
          .runningConversationIds.has(rewind.conversationId)
      ) {
        setChatError(t("Wait for the current turn to finish before sending the rewound message."));
        return;
      }
      void sendRewoundDraft(rewind, text, mentions, attachments);
      return;
    }
    const currentConversationId = currentConversationIdRef.current;
    const currentConversation = currentConversationId
      ? conversationsRef.current.find(
          (conversation) => conversation.id === currentConversationId,
        )
      : null;
    const shouldTrackGuidedTask =
      guidedTaskPhase === "prepared" &&
      (currentConversationId === null ||
        currentConversation?.draftOnly === true ||
        currentConversation === undefined);
    if (shouldTrackGuidedTask) {
      setGuidedTaskCancelled(false);
      guidedTaskPromptRef.current = text;
      guidedChatConversationIdRef.current = currentConversationId;
      const terminalMode = activeAgentMode;
      setGuidedTaskRunMode(terminalMode ? "terminal" : "chat");
      guidedTerminalTrackingArmedRef.current = terminalMode;
      guidedTerminalConversationIdRef.current = null;
      guidedTerminalSessionIdRef.current = null;
      guidedTerminalSawActiveRef.current = false;
      guidedTerminalSawSustainedOutputRef.current = false;
    }
    const targetConversationId = conversationTargetForNewInput();
    // The first Send still waits for the draft save.
    if (targetConversationId && composerSendsRef.current.has(targetConversationId)) return;
    const pendingTransfer = targetConversationId && heldQueueWriter.savingDraft.get(targetConversationId);
    if (pendingTransfer) {
      pendingTransfer.recheck?.();
      return;
    }
    // A send never waits for an account (ADR 0021).
    void recordAnalyticsEvent("active_day");
    // The funnel counts the first task on any path (native dedupes it).
    void recordAnalyticsEvent("first_task_started");
    // The released messages go first, also before the turn of the first one starts.
    if (chatSendIsPending(targetConversationId) || queueIsReleasing(targetConversationId)) {
      void handleQueueMessage(text, mentions, attachments, targetConversationId, false, referenceIds);
    } else {
      void sendMessage(text, targetConversationId, {
        mentions,
        referenceIds,
        attachments,
        clearComposerDraft: true,
        guidedTask: shouldTrackGuidedTask,
      });
    }
    if (shouldTrackGuidedTask) {
      setGuidedTaskPhase("waiting");
    }
  }

  function handleSuggestion(text: string) {
    setDraft(text);
    setComposerFocusSignal((current) => current + 1);
  }

  // Edit and Rewind change the history of the open conversation only while
  // no turn, handoff or cancel-and-revert owns it.
  function historyChangeIsBlocked(message: UiMessage) {
    if (
      reattachedHandoffs.current.has(message.conversationId) || liveHandoffStopFor(message.conversationId) ||
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(message.conversationId) ||
      conversationTurnState(message.conversationId)?.cancelAndRevertPending ||
      message.role !== "user" ||
      currentConversationIdRef.current !== message.conversationId
    ) {
      return true;
    }
    if (chatRouteIsHeld(message.conversationId)) {
      setChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
      return true;
    }
    return false;
  }

  // Deletes the message and every later one from Halv's view of the
  // conversation and reloads the thread. Project files and the agent's own
  // history are not touched. Returns the removed user message (a lookup miss
  // retries once against the refreshed thread), or null when nothing changed
  // or the conversation is no longer on screen.
  async function truncateConversationFrom(message: UiMessage): Promise<UiMessage | null> {
    const editNavigationGeneration = navigationGenerationRef.current;
    const editIsVisible = () =>
      navigationIsCurrent(editNavigationGeneration) &&
      currentConversationIdRef.current === message.conversationId;
    let editTarget = message;
    let summary: ConversationSummary | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        summary = await ipc.storage.truncateFrom({
          conversationId: editTarget.conversationId,
          messageId: editTarget.id,
        });
        break;
      } catch (error) {
        console.error("Failed to truncate a message during Edit", error);
        if (!isMissingEditMessageError(error)) {
          if (editIsVisible()) {
            setChatError(storageTruncateErrorMessage(error));
          }
          return null;
        }

        let refreshedMessages: StoredMessage[] | null = null;
        try {
          refreshedMessages = await loadMessages(message.conversationId, {
            navigationGeneration: editNavigationGeneration,
          });
        } catch (refreshError) {
          console.error("Failed to refresh messages after an Edit lookup miss", refreshError);
        }
        await loadConversations().catch((refreshError) =>
          console.error("Failed to refresh conversations after an Edit lookup miss", refreshError),
        );
        await refreshSavingsTotals().catch((refreshError) =>
          console.error("Failed to refresh savings after an Edit lookup miss", refreshError),
        );
        if (!editIsVisible()) {
          return null;
        }

        const retryTarget = refreshedMessages
          ? findEditRetryMessage(editTarget, refreshedMessages)
          : null;
        if (attempt === 0 && retryTarget) {
          editTarget = retryTarget;
          continue;
        }
        setChatError(
          t(
            "That message is no longer in this conversation — it may have been reverted. Refreshing the thread.",
          ),
        );
        return null;
      }
    }

    if (!summary) {
      return null;
    }
    try {
      upsertConversationSummary(summary);
      const messagesApplied = await loadMessages(message.conversationId, {
        navigationGeneration: editNavigationGeneration,
      });
      await loadConversations();
      await refreshSavingsTotals();
      if (!messagesApplied || !editIsVisible()) {
        return null;
      }
      return editTarget;
    } catch (error) {
      if (editIsVisible()) {
        setChatError(errorMessage(error));
      }
      return null;
    }
  }

  async function handleEditMessage(message: UiMessage) {
    if (historyChangeIsBlocked(message)) {
      return;
    }
    const editTarget = await truncateConversationFrom(message);
    if (!editTarget) {
      return;
    }
    endConversationRewind(message.conversationId);
    loadTurnIntoComposer(editTarget);
  }

  function loadTurnIntoComposer(
    message: Pick<UiMessage, "content" | "attachments" | "mentions"> &
      Pick<QueuedMessage, "referenceIds">,
  ) {
    setReferenceIds(message.referenceIds ?? []);
    setDraft(message.content);
    setDraftAttachments(message.attachments ?? []);
    setComposerMentionSeed((current) => ({
      signal: current.signal + 1,
      mentions: message.mentions ?? [],
    }));
    setComposerFocusSignal((current) => current + 1);
  }

  function endConversationRewind(conversationId: string) {
    const next = endRewind(conversationRewindsRef.current, conversationId);
    conversationRewindsRef.current = next;
    setConversationRewinds(next);
  }

  // Rewind (#1027): nothing is deleted now. The turn goes back into the
  // composer, the later turns show as discarded, and the next send removes
  // them like Edit does. Undo restores the previous draft.
  function handleRewindMessage(message: UiMessage) {
    if (!canRewindMessage(message) || historyChangeIsBlocked(message)) {
      return;
    }
    // Flush any debounced typing while the cache still holds the original draft.
    // trackDraftSave reports storage errors.
    void flushConversationDraft(message.conversationId).catch(() => undefined);
    const next = startRewind(conversationRewindsRef.current, {
      conversationId: message.conversationId,
      messageId: message.id,
      restoreDraft: draftRef.current,
      restoreAttachments: draftAttachments,
      restoreReferenceIds: referenceIds,
    });
    conversationRewindsRef.current = next;
    setConversationRewinds(next);
    loadTurnIntoComposer(message);
  }

  function handleUndoRewind() {
    const conversationId = currentConversationIdRef.current;
    const rewind = conversationId
      ? conversationRewindsRef.current.get(conversationId)
      : undefined;
    if (!conversationId || !rewind) {
      return;
    }
    endConversationRewind(conversationId);
    setReferenceIds(rewind.restoreReferenceIds ?? []);
    setDraft(rewind.restoreDraft);
    setDraftAttachments(rewind.restoreAttachments);
    setComposerFocusSignal((current) => current + 1);
  }

  // The send of a rewound draft: the discarded turns leave first, then the
  // draft goes out as a normal send.
  async function sendRewoundDraft(
    rewind: ConversationRewind,
    text: string,
    mentions: string[],
    attachments: ImageAttachment[],
  ) {
    // A second Enter while the first one truncates must not truncate again.
    if (rewindSendsPendingRef.current.has(rewind.conversationId)) {
      return;
    }
    const anchor = messages.find((message) => message.id === rewind.messageId);
    if (!anchor || historyChangeIsBlocked(anchor)) {
      return;
    }
    rewindSendsPendingRef.current.add(rewind.conversationId);
    try {
      const removed = await truncateConversationFrom(anchor);
      if (!removed) {
        return;
      }
      endConversationRewind(rewind.conversationId);
      // Resume normal draft recovery if the send fails. sendMessage flushes it.
      scheduleConversationDraftSave(rewind.conversationId, text);
      await sendMessage(text, rewind.conversationId, {
        mentions,
        referenceIds,
        attachments,
        clearComposerDraft: true,
      });
    } finally {
      rewindSendsPendingRef.current.delete(rewind.conversationId);
    }
  }

  async function handleRegenerateMessage(message: UiMessage) {
    if (
      reattachedHandoffs.current.has(message.conversationId) ||
      conversationTurnState(message.conversationId)?.cancelAndRevertPending ||
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(message.conversationId) ||
      message.role !== "assistant" ||
      currentConversationIdRef.current !== message.conversationId
    ) {
      return;
    }

    const conversationId = message.conversationId;
    const chatErrorVisit = currentConversationIdRef.current === conversationId
      ? currentChatVisit()
      : undefined;
    const reportChatError = (message: string | null) => publishChatError(chatErrorVisit, message);
    const regenerateNavigationGeneration = navigationGenerationRef.current;
    const regenerateIsVisible = () =>
      navigationIsCurrent(regenerateNavigationGeneration) &&
      currentConversationIdRef.current === conversationId;
    if (chatRouteIsHeld(conversationId)) {
      reportChatError(t("The subscription route was not confirmed. Choose a model before sending again."));
      return;
    }
    const regenerateStop = turnStopsRef.current.get(message.conversationId);
    if (regenerateStop) usageLimitMemory.retry(regenerateStop, walletStore.getSnapshot().state);
    clearTurnStop(message.conversationId);
    const regenerateConversation = conversationsRef.current.find(
      (conversation) => conversation.id === conversationId,
    );
    if (!regenerateConversation) {
      reportChatError(t("Conversation is no longer available."));
      return;
    }
    if (regenerateConversation.agentBackend === "acp_session" && !featureFlagStore.getSnapshot().acpProvider) {
      reportChatError(t("Choose another model to send a message."));
      return;
    }
    const requestSettings = requestSettingsForConversation(
      regenerateConversation,
      true,
    );
    const requestModelInfo = modelsRef.current.find(
      (model) => model.id === requestSettings.model,
    );
    const requestModel =
      requestSettings.agentSessionModel ??
      requestModelForChatModel(requestModelInfo, requestSettings.model);
    const requestEffort = requestSettings.effort;
    const requestStartedAt = Date.now();
    let turnFailed = false;
    conversationTurnStore.setConversationTurnState(conversationId, {
      startedAt: requestStartedAt,
      chatErrorVisit,
      pendingNewTurn: null,
      cancelRequested: false,
      normalCancelRequested: false,
      cancelAndRevertRequested: false,
      cancelAndRevertDispatched: false,
      cancelAndRevertPending: false,
      cancelAndRevertTurn: false,
      cancelAndRevertDrain: false,
      stopAndRevertAvailable: Boolean(
        regenerateConversation.agentMode &&
          regenerateConversation.workflowMode !== "plan" &&
          typeof regenerateConversation.projectId === "number",
      ),
    });
    conversationRequestSettingsRef.current.set(
      conversationId,
      requestSettings,
    );
    setConversationRunning(conversationId, true);
    conversationTurnStore.setStreamBuffer(conversationId, "");
    reportChatError(null);
    setReasoningByConversation((current) => ({
      ...current,
      [conversationId]: "",
    }));
    setToolCallsByConversation((current) => {
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
    setTaskPlansByConversation((current) => {
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
    setPendingApprovals((current) => {
      const next = { ...current };
      delete next[conversationId];
      return next;
    });
    if (regenerateIsVisible()) {
      const retriedMessage = [...messages]
        .reverse()
        .find((item) => item.role === "user");
      setSavedToolCallsByConversation((current) => ({
        ...current,
        [conversationId]: withoutToolCallsOfMessage(
          current[conversationId] ?? [],
          retriedMessage?.id ?? null,
        ),
      }));
      setMessages((current) => removeTrailingAssistantMessages(current));
    }

    try {
      // The account that a continue chose for this conversation (#126).
      const savedSubscriptionAccount = regenerateConversation.subscriptionAccountId;
      const regenerateAccountId = savedSubscriptionAccount ?? conversationAccountOverride(
        conversationAccountOverridesRef.current,
        conversationId,
        requestSettings.agentBackend ?? regenerateConversation.agentBackend,
      );
      const response = await ipc.chat.regenerate({
        conversationId,
        model: requestModel,
        effort: requestEffort,
        agentSessionEffort:
          (requestModelInfo?.reasoningEfforts.length ?? 0) > 1
            ? requestEffort
            : undefined,
        ...(regenerateAccountId ? { accountId: regenerateAccountId } : {}),
        ...(savedSubscriptionAccount ? { subscriptionOnly: true } : {}),
      });
      applyFastResponseMetadata(response);
      appendSkippedMentionNotices(conversationId, response.skippedMentions);
      if (regenerateIsVisible()) {
        await loadMessages(conversationId, {
          preserveToolCalls: true,
          navigationGeneration: regenerateNavigationGeneration,
          replyEffort: { text: response.assistantMessage, effort: requestEffort, startedAt: requestStartedAt },
        });
      }
      await loadConversations();
      await refreshStatus();
      await refreshSavingsTotals();
    } catch (error) {
      turnFailed = true;
      if (regenerateIsVisible()) {
        await loadMessages(conversationId, {
          preserveToolCalls: true,
          navigationGeneration: regenerateNavigationGeneration,
        }).catch(() => undefined);
      }
      if (
        !conversationTurnState(conversationId)?.cancelAndRevertTurn &&
        regenerateIsVisible() &&
        !deletedConversationIdsRef.current.has(conversationId)
      ) {
        reportChatError(errorMessage(error));
      }
      await loadConversations().catch(() => undefined);
      await refreshStatus().catch(() => undefined);
      await refreshSavingsTotals().catch(() => undefined);
    } finally {
      conversationTurnStore.deleteStreamBuffer(conversationId);
      const finishedTurnState = conversationTurnState(conversationId);
      const wasCancelRequested = finishedTurnState?.cancelRequested ?? false;
      const wasCancelAndRevert =
        finishedTurnState?.cancelAndRevertTurn ?? false;
      const cancelAndRevertDrain =
        finishedTurnState?.cancelAndRevertDrain ?? false;
      setConversationRunning(conversationId, false);
      clearConversationTurnState(conversationId);
      const newStop = turnStopsRef.current.get(conversationId);
      if (newStop && turnFailed && !wasCancelRequested && !wasCancelAndRevert &&
          featureFlagStore.getSnapshot().agentChat && autoContinueSetting.getSnapshot().enabled) {
        void continueAutomatically(conversationId, newStop);
      }
      if (cancelAndRevertDrain) {
        dispatchNextQueuedMessage(conversationId);
      } else if (
        !wasCancelAndRevert &&
        (!turnFailed || wasCancelRequested)
      ) {
        dispatchNextQueuedMessage(conversationId);
      }
    }
  }

  // After a reload, no send of this view owns the running handoff. The
  // Stop goes to the native claim of the conversation, which ends the
  // handoff turn and the session that it opened (`chat_cancel`).
  async function stopReattachedHandoff(conversationId: string) {
    const handoff = reattachedHandoffs.current.get(conversationId);
    if (!handoff?.pending || handoff.stopRequested || handoff.refreshing) return;
    const handoffAttemptId = handoff.pending.attemptId;
    const reportChatError = captureChatError(conversationId);
    setReattachedHandoff(conversationId, { ...handoff, stopRequested: "pending" });
    const getStopping = () => {
      const current = reattachedHandoffs.current.get(conversationId);
      return current?.stopRequested === "pending" && current.pending?.attemptId === handoffAttemptId
        ? current : null;
    };
    try {
      await ipc.chat.cancel({ conversationId, handoffAttemptId });
      const current = getStopping();
      if (current) setReattachedHandoff(conversationId, { ...current, stopRequested: "sent" });
    } catch (error) {
      const current = getStopping();
      if (current) {
        setReattachedHandoff(conversationId, { ...current, stopRequested: null });
        reportChatError(errorMessage(error));
      }
    }
  }

  async function handleCancel() {
    const viewedConversationId = currentConversationIdRef.current;
    const turnKey = runningTurnKeyForView(viewedConversationId);
    if (!turnKey) {
      if (viewedConversationId && reattachedHandoffs.current.has(viewedConversationId)) {
        await stopReattachedHandoff(viewedConversationId);
      }
      return;
    }
    if (guidedTaskPhase === "waiting" && guidedTaskRunMode === "chat" &&
        viewedConversationId === guidedChatConversationIdRef.current) {
      setGuidedTaskCancelled(true);
      void recordAnalyticsEvent("first_task_failed", "cancelled");
    }
    const turnConversationId = turnKey === NEW_THREAD ? null : turnKey;
    const viewedTurnState = conversationTurnState(turnConversationId);
    if (
      !viewedTurnState ||
      viewedTurnState.cancelAndRevertRequested
    ) {
      return;
    }
    const pendingNewTurn = viewedTurnState.pendingNewTurn;
    const handoffStop = liveHandoffStopFor(turnConversationId);
    if (handoffStop) {
      if (handoffStop.settled) return;
      handoffStop.stop();
      // Do not set cancelRequested. It can dispatch an ordinary Stop
      // when the first delta assigns a conversation ID to a new turn.
      updateConversationTurnState(turnConversationId, { normalCancelRequested: true });
      return;
    }
    const cancelRemote = viewedTurnState.chatDispatch?.stop() ?? true;
    updateConversationTurnState(turnConversationId, {
      cancelRequested: true,
      normalCancelRequested: true,
    });
    if (!cancelRemote) return;
    const conversationId =
      pendingNewTurn?.conversationId ?? viewedTurnState.chatDispatch?.conversationId ??
      (pendingNewTurn ? null : turnConversationId);
    if (!conversationId) {
      if (!pendingNewTurn) {
        updateConversationTurnState(turnConversationId, {
          cancelRequested: false,
          normalCancelRequested: false,
        });
      }
      return;
    }
    await requestChatCancel(
      conversationId,
      viewedTurnState.cancelRequested ? null : pendingNewTurn,
      viewedTurnState.chatDispatch?.id,
    );
  }

  async function handleCancelAndRevert() {
    const viewedConversationId = currentConversationIdRef.current;
    const turnKey = runningTurnKeyForView(viewedConversationId);
    if (!turnKey) {
      return;
    }
    if (guidedTaskPhase === "waiting" && guidedTaskRunMode === "chat" &&
        viewedConversationId === guidedChatConversationIdRef.current) {
      setGuidedTaskCancelled(true);
      void recordAnalyticsEvent("first_task_failed", "cancelled");
    }
    const turnConversationId = turnKey === NEW_THREAD ? null : turnKey;
    const viewedTurnState = conversationTurnState(turnConversationId);
    if (
      !viewedTurnState ||
      liveHandoffStopFor(turnConversationId) ||
      viewedTurnState.cancelAndRevertRequested ||
      viewedTurnState.cancelRequested
    ) {
      return;
    }
    updateConversationTurnState(turnConversationId, {
      cancelAndRevertRequested: true,
      cancelAndRevertDispatched: false,
      cancelAndRevertDrain: false,
      cancelAndRevertPending: true,
      cancelRequested: false,
      normalCancelRequested: false,
    });

    const pendingNewTurn = viewedTurnState.pendingNewTurn;
    const conversationId =
      pendingNewTurn?.conversationId ??
      (pendingNewTurn ? null : turnConversationId);
    if (!conversationId) {
      if (!pendingNewTurn) {
        updateConversationTurnState(turnConversationId, {
          cancelAndRevertRequested: false,
          cancelAndRevertTurn: false,
          cancelAndRevertPending: false,
          stopAndRevertAvailable: false,
        });
      }
      return;
    }
    await requestChatCancelAndRevert(conversationId, pendingNewTurn);
  }

  async function handleDeleteConversation(conversationId: string) {
    const shouldCancelStream =
      conversationId === currentConversationIdRef.current ||
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(conversationId);
    purgeQueuedForConversation(
      conversationId,
      Boolean(conversationTurnState(conversationId)?.pendingNewTurn),
    );
    deletedConversationIdsRef.current.add(conversationId);
    settledSubscriptionRoutes.current.delete(conversationId);
    const tabsOn = featureFlagStore.getSnapshot().workspaceTabs;
    // ADR 0010: a delete stops the processes of the conversation first.
    // The foreign key cascade then removes its tab. The next tab shows.
    let successorKey: TabKey | null = null;
    let deletedHome: string | null = null;
    try {
      if (tabsOn) {
        const handle = terminalPanelRegistry.request(conversationPanelScope(conversationId));
        if (handle) await handle.closeAll({ park: false });
        else await stopConversationSessions(conversationId);
        const snapshot = workspaceTabsStore.getSnapshot();
        const key = conversationTabKey(conversationId);
        const row = snapshot.tabs.rows[key];
        deletedHome = row ? homeWorkspaceId(row, snapshot.facts) : null;
        if (deletedHome) {
          const view = stripView(snapshot.tabs, snapshot.facts, deletedHome);
          if (view.activeKey === key) successorKey = closeSuccessor(view, key);
        }
      }
      if (shouldCancelStream) {
        await ipc.chat.cancel({ conversationId }).catch(() => undefined);
      }
      await flushConversationDraft(conversationId).catch(() => undefined);
      const draftTimer = draftSaveTimersRef.current.get(conversationId);
      if (draftTimer !== undefined) {
        window.clearTimeout(draftTimer);
        draftSaveTimersRef.current.delete(conversationId);
      }
      await ipc.storage.deleteConversation({ conversationId });
      forgetReturnedMessage(conversationId);
      for (const input of newTurnInputsRef.current) {
        if (input.unsaved?.conversationId === conversationId) input.unsaved = undefined;
      }
      copyNewTurnInputs();
      // Its stashed drafts go with it (#833).
      try {
        writeDraftStash(browserDraftStashStorage(), `conversation:${conversationId}`, []);
      } catch {}
      reviewCommentStore.prune((key) => isConversationReviewComment(key, conversationId));
      // Deletion is not route proof. A pending first Send may still use the ID.
      conversationTurnStore.forgetNativeContextReset(conversationId);
      if (tabsOn) {
        const wasVisible = conversationId === currentConversationIdRef.current;
        workspaceTabsStore.close(conversationTabKey(conversationId));
        workspaceTabsStore.refresh();
        const successor = parseTabKey(successorKey);
        const after = workspaceTabsStore.getSnapshot();
        const emptyHome =
          deletedHome &&
          stripView(after.tabs, after.facts, deletedHome).keys.length === 0
            ? deletedHome
            : null;
        if (wasVisible && successor?.kind === "conversation") {
          void openConversation(successor.id);
        } else if (wasVisible && emptyHome) {
          // An empty strip shows the launcher (ADR 0020).
          switchComposerDraft(null);
          markMessagesConversation(null);
          setMessages([]);
          navigate(workspaceNavigation(emptyHome));
          focusVisibleTab();
        } else if (wasVisible) {
          startNewConversation();
        }
      } else if (conversationId === currentConversationIdRef.current) {
        startNewConversation();
      }
      draftsByConversationRef.current.delete(conversationId);
      draftAttachmentsByConversationRef.current.delete(conversationId);
      setToolCallsByConversation((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setTaskPlansByConversation((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setSubagentsByConversation((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setPendingApprovals((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setSavedToolCallsByConversation((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setTurnDiffsByConversation((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setCompactionsByConversation((current) => {
        const next = { ...current };
        delete next[conversationId];
        return next;
      });
      setConversationRunning(conversationId, false);
      clearConversationTurnState(conversationId);
      conversationTurnStore.deleteStreamBuffer(conversationId);
      setUnviewedConversationIds((current) =>
        clearConversationUnviewed(current, conversationId),
      );
      await loadConversations();
      await refreshSavingsTotals();
    } catch (error) {
      deletedConversationIdsRef.current.delete(conversationId);
      setChatError(errorMessage(error));
    }
  }

  async function handleRenameConversation(title: string) {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open a conversation before renaming it."));
    }
    const summary = await ipc.storage.setConversationTitle({ conversationId, title });
    upsertConversationSummary(summary);
    await loadConversations();
    appendTransientNotice(
      conversationId,
      t("Renamed to “{title}”", { title: summary.title }),
    );
  }

  async function handleDeleteCurrentConversation() {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open a conversation before deleting it."));
    }
    const conversation = conversationsRef.current.find(
      (item) => item.id === conversationId,
    );
    if (
      !(await confirmDialog({
        danger: true,
        message: conversation?.title
          ? t("Delete “{title}”? Token savings remain in your totals.", {
              title: conversation.title,
            })
          : t("Delete “this conversation”? Token savings remain in your totals."),
      }))
    ) {
      return;
    }
    await handleDeleteConversation(conversationId);
  }

  async function handleSetConversationArchived(
    conversationId: string,
    archived: boolean,
  ) {
    const summary = await ipc.storage.setConversationArchived({ conversationId, archived });
    upsertConversationSummary(summary);
    await loadConversations();
  }

  async function handleSetConversationPinned(
    conversationId: string,
    pinned: boolean,
  ) {
    try {
      const summary = await ipc.storage.setConversationPinned({ conversationId, pinned });
      upsertConversationSummary(summary);
      await loadConversations();
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  async function handleUnarchiveConversation(conversationId: string) {
    try {
      await handleSetConversationArchived(conversationId, false);
      const nav = navigationRef.current;
      if (
        featureFlagStore.getSnapshot().workspaceTabs &&
        nav.kind === "loose" &&
        nav.conversationId === conversationId
      ) {
        // The view moves into the strip. The loose panel gives up the scope.
        await openConversation(conversationId, { load: false });
      }
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  async function handleArchiveCurrentConversation() {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open a conversation before archiving it."));
    }
    await archiveConversation(conversationId);
  }

  // Archives a conversation: the current one (command palette), or a row of
  // the tree.
  async function archiveConversation(conversationId: string) {
    if (
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(conversationId)
    ) {
      throw new Error(t("Wait for the current turn to finish before archiving."));
    }

    if (featureFlagStore.getSnapshot().workspaceTabs) {
      // ADR 0010: the tab closes first (one prompt, park, the next tab
      // shows). An archived conversation then opens in the loose view only.
      const key = conversationTabKey(conversationId);
      const hasTab = Boolean(workspaceTabsStore.getSnapshot().tabs.rows[key]);
      if (hasTab && !(await closeWorkspaceTab(key))) return;
      await ipc.storage.setConversationArchived({ conversationId, archived: true });
      await loadConversations();
      workspaceTabsStore.refresh();
      if (!hasTab && currentConversationIdRef.current === conversationId) {
        startNewConversation();
      }
      return;
    }

    const wasCurrent = currentConversationIdRef.current === conversationId;
    await ipc.storage.setConversationArchived({
      conversationId,
      archived: true,
    });
    const rows = await loadConversations();
    if (!wasCurrent) return;
    const next = rows.find((conversation) => conversation.archivedAt == null);
    if (next) {
      await openConversation(next.id);
    } else {
      startNewConversation();
    }
  }

  async function handleCopyLastResponse() {
    const latest = [...messages]
      .reverse()
      .find((message) => message.role === "assistant" && !message.error);
    if (!latest?.content.trim()) {
      throw new Error(t("There is no assistant response to copy."));
    }
    if (!(await copyText(latest.content))) {
      throw new Error(t("The response could not be copied."));
    }
    appendTransientNotice(
      currentConversationIdRef.current ?? NEW_THREAD,
      t("Copied latest response"),
    );
  }

  async function forkConversationAt(
    conversationId: string,
    uptoSequence: number,
  ) {
    if (currentConversationIdRef.current !== conversationId) {
      throw new Error(t("Open the source conversation before forking it."));
    }
    if (
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(conversationId)
    ) {
      throw new Error(t("Wait for the current turn to finish before forking."));
    }

    const navigationGeneration = beginNavigation();
    const summary = await ipc.fork.conversation({
      conversationId,
      uptoSequence,
    });
    upsertConversationSummary(summary);
    if (!navigationIsCurrent(navigationGeneration)) {
      return;
    }

    const pendingNavigation = {
      conversationId: summary.id,
      generation: navigationGeneration,
    };
    pendingConversationNavigationRef.current = pendingNavigation;
    try {
      await openConversation(summary.id, { summary, navigationGeneration });
    } finally {
      if (pendingConversationNavigationRef.current === pendingNavigation) {
        pendingConversationNavigationRef.current = null;
      }
    }
  }

  async function handleForkMessage(message: UiMessage) {
    const uptoSequence = userMessageForkSequence(message);
    if (uptoSequence === null) {
      setChatError(t("Wait for this user turn to be persisted before forking."));
      return;
    }
    try {
      await forkConversationAt(message.conversationId, uptoSequence);
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  async function handleForkLatestUserTurn() {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open a conversation before forking it."));
    }
    const uptoSequence = resolveLatestUserForkSequence(messages);
    if (uptoSequence === null) {
      throw new Error(t("No persisted user turn is available to fork."));
    }
    await forkConversationAt(conversationId, uptoSequence);
  }

  function showCommandStatus() {
    const conversation = conversationsRef.current.find(
      (item) => item.id === currentConversationIdRef.current,
    );
    const values = {
      model: selectedModelRef.current,
      effort: selectedEffortRef.current,
      fastModeStatus: fastModeStatusText(),
      mode: chatModeFor(activeAgentMode, effectiveApprovalPolicy).replace("_", " "),
      workflow: activeWorkflowMode,
      messages: conversation?.messageCount ?? messages.length,
    };
    appendTransientNotice(
      currentConversationIdRef.current ?? NEW_THREAD,
      composerProject
        ? t(
            "Model {model} · effort {effort} · {fastModeStatus} · mode {mode} · workflow {workflow} · project {project} · messages {messages}",
            { ...values, project: composerProject.name },
          )
        : t(
            "Model {model} · effort {effort} · {fastModeStatus} · mode {mode} · workflow {workflow} · project none · messages {messages}",
            values,
          ),
    );
  }

  async function handleApproveLastDenied() {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open a conversation before approving an action."));
    }
    const approved = await ipc.chat.approveLastDenied({
      conversationId,
    });
    if (!approved) {
      appendTransientNotice(conversationId, t("Nothing to approve"));
      return;
    }
    await sendMessage(APPROVED_RETRY_TEXT, conversationId, {
      queueIfPending: true,
    });
  }

  async function handlePersonalityCommand(
    personality: PersonalityPreference | null,
  ) {
    const preferences = personality
      ? await ipc.preferences.setPersonality({
          personality,
        })
      : await ipc.preferences.get();
    appendTransientNotice(
      currentConversationIdRef.current ?? NEW_THREAD,
      preferences.personality === "friendly"
        ? t("Personality: friendly")
        : preferences.personality === "pragmatic"
          ? t("Personality: pragmatic")
          : t("Personality: none"),
    );
  }

  async function handlePonytailCommand(mode: PonytailMode | null) {
    const preferences = mode
      ? await ipc.preferences.setPonytail({ mode })
      : await ipc.preferences.get();
    appendTransientNotice(
      currentConversationIdRef.current ?? NEW_THREAD,
      preferences.ponytail === "off"
        ? t("Ponytail: off")
        : preferences.ponytail === "lite"
          ? t("Ponytail: lite")
          : preferences.ponytail === "full"
            ? t("Ponytail: full")
            : t("Ponytail: ultra"),
    );
  }

  function openMemoriesSettings() {
    setSettingsMemoriesFocusSignal((current) => current + 1);
    setSettingsOpen(true);
  }

  function openPrivacySettings() {
    setSettingsPrivacyFocusSignal((current) => current + 1);
    setSettingsOpen(true);
  }

  // Open AI connections and optionally start a wallet sign-in.
  function openConnectionsSettings(provider: WalletProvider | null, target?: WalletAccount) {
    setSettingsConnectionsRequest((current) => ({
      signal: (current?.signal ?? 0) + 1,
      add: provider ? { provider, target } : null,
    }));
    setSavingsDrawerOpen(false);
    setSettingsOpen(true);
  }

  async function handleConversationMemoriesMode(mode: "off" | "on") {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(
        t("Open a conversation before changing its memories setting."),
      );
    }
    const summary = await ipc.storage.setConversationMemoriesMode({ conversationId, mode });
    upsertConversationSummary(summary);
    appendTransientNotice(
      conversationId,
      mode === "on"
        ? t("Memories on for this conversation")
        : t("Memories off for this conversation"),
    );
  }

  function fastModeStatusText(auth: AuthStatus | null = status.auth) {
    const conversation = conversationsRef.current.find(
      (item) => item.id === currentConversationIdRef.current,
    );
    const enabled = conversation?.fastMode ?? draftFastMode;
    const subscriptionSupported = auth !== null && "chatgpt" in auth;
    const modelSupported = Boolean(
      models.find((model) => model.id === selectedModelRef.current)
        ?.supportsFastMode,
    );
    const effective = enabled && subscriptionSupported && modelSupported;
    const actualTier = currentConversationIdRef.current
      ? lastServiceTierByConversationRef.current.get(
          currentConversationIdRef.current,
        )
      : undefined;
    const values = {
      enabled: enabled ? t("on") : t("off"),
      auth: subscriptionSupported ? t("supported") : t("unsupported"),
      model: modelSupported ? t("supported") : t("unsupported"),
      request: effective ? t("fast") : t("standard"),
    };
    return actualTier
      ? t(
          "Fast mode {enabled} · auth {auth} · model {model} · request {request} · last response {actualTier}",
          { ...values, actualTier },
        )
      : t(
          "Fast mode {enabled} · auth {auth} · model {model} · request {request}",
          values,
        );
  }

  function showFastModeStatus() {
    appendNotice(
      currentConversationIdRef.current ?? NEW_THREAD,
      fastModeStatusText(),
    );
  }

  async function handleFastModeChange(enabled: boolean, announce = true) {
    const conversationId = currentConversationIdRef.current;
    if (conversationId) {
      const summary = await ipc.storage.setConversationFastMode({ conversationId, enabled });
      upsertConversationSummary(summary);
    } else {
      setDraftFastMode(enabled);
    }
    await persistConversationDefaults({ fastMode: enabled });
    if (announce) {
      appendNotice(
        conversationId ?? NEW_THREAD,
        enabled ? t("Fast mode on") : t("Fast mode off"),
      );
    }
  }

  async function showCommandDoctor() {
    const noticeConversationId =
      currentConversationIdRef.current ?? NEW_THREAD;
    const [
      version,
      account,
      auth,
      anthropic,
      sidecar,
      capabilities,
      extensions,
    ] = await Promise.all([
      getVersion(),
      ipc.auth.status(),
      ipc.auth.credentialStatus(),
      ipc.auth.anthropicStatus(),
      ipc.sidecar.status(),
      ipc.chat.agentCapabilities(),
      ipc.extensions.snapshot({
        projectId: composerProject?.id ?? null,
        workspaceId: selectedWorkspaceIdRef.current,
      }),
    ]);
    const sidecarHealthy =
      sidecar.state === "running"
        ? await ipc.sidecar.stats()
            .then(() => true)
            .catch(() => false)
        : false;
    const mcpStates = await Promise.all(
      extensions.mcpServers.map(async (server) => {
        if (!server.enabled) {
          return t("{serverName}: disabled", {
            serverName: server.name.replace(/\s+/g, " "),
          });
        }
        const connected = await ipc.mcp.serverTest({
          serverId: server.id,
          projectId: composerProject?.id ?? null,
          workspaceId: selectedWorkspaceIdRef.current,
        })
          .then(() => true)
          .catch(() => false);
        return connected
          ? t("{serverName}: enabled · connected", {
              serverName: server.name.replace(/\s+/g, " "),
            })
          : t("{serverName}: enabled · unreachable", {
              serverName: server.name.replace(/\s+/g, " "),
            });
      }),
    );
    const providers = [
      "chatgpt" in auth ? t("OpenAI ChatGPT") : null,
      "apiKey" in auth ? t("OpenAI API key") : null,
      anthropic.configured ? t("Anthropic API key") : null,
    ].filter((provider): provider is string => provider !== null);
    const conversation = conversationsRef.current.find(
      (item) => item.id === currentConversationIdRef.current,
    );
    const sidecarDetails =
      sidecar.state === "running"
        ? t(
            "state running · port {port} · managed {managed} · health {health} · version {version} · pinned {pinnedVersion}",
            {
              port: sidecar.port,
              managed: sidecar.managedByHalv ? t("yes") : t("no"),
              health: sidecarHealthy ? t("healthy") : t("unhealthy"),
              version: sidecar.version ?? t("unknown"),
              pinnedVersion: sidecar.pinnedVersion,
            },
          )
        : t(
            "state {state} · port {port} · managed unavailable · health unavailable · pinned unavailable",
            { state: sidecar.state, port: sidecar.port },
          );
    const report = [
      t("Halv diagnostics"),
      t("App: {version} · platform {platform}", {
        version,
        platform: capabilities.platform,
      }),
      t("Model: {model} · effort {effort}", {
        model: selectedModelRef.current,
        effort: selectedEffortRef.current,
      }),
      t("Fast: {status}", { status: fastModeStatusText(auth) }),
      capabilities.sandboxAvailable
        ? t("Approval: {approval} · sandbox available", {
            approval: effectiveApprovalPolicy,
          })
        : t("Approval: {approval} · sandbox unavailable", {
            approval: effectiveApprovalPolicy,
          }),
      t("Proxy: {details}", { details: sidecarDetails }),
      providers.length > 0
        ? account.signedIn
          ? t("Auth: Halv account signed in · providers {providers}", {
              providers: providers.join(", "),
            })
          : t("Auth: Halv account signed out · providers {providers}", {
              providers: providers.join(", "),
            })
        : account.signedIn
          ? t("Auth: Halv account signed in · providers none")
          : t("Auth: Halv account signed out · providers none"),
      t("MCP:"),
      ...(mcpStates.length > 0
        ? mcpStates.map((state) => t("  - {state}", { state }))
        : [t("  - none configured")]),
      t(
        "Context: conversation {conversation} · project {project} · workspace {workspace}",
        {
          conversation: conversation?.id ?? t("none"),
          project: conversation?.projectId ?? composerProject?.id ?? t("none"),
          workspace: selectedWorkspaceIdRef.current ?? t("primary/none"),
        },
      ),
    ].join("\n");
    appendNotice(noticeConversationId, report, { copyable: true });
    setTranscriptScrollSignal((current) => current + 1);
  }

  function showCommandUsage() {
    const stats = status.sidecarStats;
    const week = stats?.planWindows?.find((window) => window.label === "7d");
    const values = {
      today: formatMoney(todaySavings?.dollarsUsd ?? 0),
      allTime: formatMoney(savingsTotals?.dollarsUsd ?? 0),
      tokens: formatTokens(savingsTotals?.tokensSaved ?? 0),
      requests: stats?.requestsTotal ?? 0,
      input: formatTokens(stats?.processInputTokens ?? 0),
      output: formatTokens(stats?.outputTokens ?? 0),
    };
    appendTransientNotice(
      currentConversationIdRef.current ?? NEW_THREAD,
      week
        ? t(
            "{today} saved today · {allTime} saved all time at API prices ({tokens} tokens) · {requests} proxied requests · {input} input tokens · {output} output tokens · 7d {percent}% left",
            {
              ...values,
              percent: Math.max(0, Math.round(100 - week.usedPercent)),
            },
          )
        : t(
            "{today} saved today · {allTime} saved all time at API prices ({tokens} tokens) · {requests} proxied requests · {input} input tokens · {output} output tokens · 7d unavailable",
            values,
          ),
    );
  }

  async function handleCompactConversation() {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open a conversation before compacting its context."));
    }
    if (
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(conversationId)
    ) {
      throw new Error(
        t("Wait for the current turn to finish before compacting context."),
      );
    }
    if (completedTurnCount(messages) < 2) {
      throw new Error(
        t("At least 2 completed turns are required before compacting context."),
      );
    }

    const compaction = await ipc.compact.conversation({
        conversationId,
        model: selectedModelRef.current,
        effort: selectedEffortRef.current,
      });
    setCompactionsByConversation((current) => ({
      ...current,
      [conversationId]: compaction,
    }));
    setChatError(null);
  }

  function focusSubagentActivity(missingPanelIsError = true) {
    const panel = document.querySelector<HTMLElement>(
      '[aria-label="Subagent activity"]',
    );
    if (!panel) {
      if (missingPanelIsError) {
        throw new Error(t("This conversation has no subagent activity yet."));
      }
      return;
    }
    panel.scrollIntoView({ behavior: "smooth", block: "center" });
    panel.focus({ preventScroll: true });
  }

  async function handleExportConversation(
    conversationId: string,
    format: ConversationExportFormat,
  ) {
    try {
      const exported = await ipc.export.conversationToFile({
        conversationId,
        format,
      });
      if (exported) {
        setChatError(null);
        appendTransientNotice(
          currentConversationIdRef.current ?? NEW_THREAD,
          format === "markdown" ? t("Exported markdown") : t("Exported JSON"),
        );
      }
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  function startNewConversationForProject(
    projectId: number | null,
    options: { text?: boolean; newTask?: boolean } = {},
  ) {
    setDotOpen(false);
    beginNavigation();
    // An explicit New task also ends a visit from an empty composer.
    resetChatVisit(chatVisitRef.current.key);
    textDraftRef.current = options.text === true;
    setTextDraft(textDraftRef.current);
    // A failed save belongs to the composer it left: New task opens the
    // launcher again (#855).
    setDraftSaveFailed(false);
    projectChoiceRef.current = newTaskChoosesProject({
      projectId,
      newTask: options.newTask === true,
      textDraft: textDraftRef.current,
      workspaceTabs: featureFlagStore.getSnapshot().workspaceTabs,
    });
    setProjectChoice(projectChoiceRef.current);
    pendingConversationNavigationRef.current = null;
    const pendingNewTurn = conversationTurnState(null)?.pendingNewTurn;
    if (anySendPending && pendingNewTurn) {
      pendingNewTurn.freshViewRequested = true;
    }
    switchComposerDraft(null);
    startComposing(projectId);
    // The draft tab shows the composer: the user types next.
    if (featureFlagStore.getSnapshot().workspaceTabs) {
      setComposerFocusSignal((current) => current + 1);
      // A launcher that mounts with this render missed the signal: send
      // it once more after the frame, so its first row takes the focus.
      if (!textDraftRef.current) {
        window.requestAnimationFrame(() => setComposerFocusSignal((current) => current + 1));
      }
    }
    setMessages([]);
    setDraft("");
    setDraftAttachments([]);
    setComposerMentionSeed((current) => ({
      signal: current.signal + 1,
      mentions: [],
    }));
    const defaults = conversationDefaultsRef.current;
    setSelectedModel(defaults.model);
    setSelectedEffort(defaults.effort);
    setDraftCredentialProfileId(null);
    setDraftAgentMode(conversationDefaultsRef.current.agentMode);
    setDraftApprovalPolicy(defaults.approvalPolicy);
    setDraftWorkflowMode("default");
    setDraftFastMode(defaults.fastMode);
    setTaskFindOpen(false);
  }

  // "New task" (the button, Cmd+N, the command): the launcher of the
  // selected project, or the project choice without one (#855).
  // The ref, not the state: the shortcut handler keeps an older closure,
  // and New task must open the launcher of the project selected now.
  function startNewConversation() {
    startNewConversationForProject(selectedProjectIdRef.current, { newTask: true });
  }

  // A project row of the project choice: that project's launcher.
  async function chooseNewTaskProject(projectId: number) {
    await handleSelectProject(projectId);
    if (selectedProjectIdRef.current !== projectId) return;
    startNewConversationForProject(projectId, { newTask: true });
  }

  // "Text conversation" (ADR 0020): the composer of the visible workspace
  // starts a chat conversation. The user picks the agent
  // and the model in the composer.
  function startTextConversation() {
    startNewConversationForProject(selectedProjectIdRef.current, { text: true });
    focusVisibleTab();
  }

  function navigateRelativeTask(offset: -1 | 1) {
    if (conversations.length === 0) return;
    const currentIndex = conversations.findIndex(
      (conversation) => conversation.id === currentConversationIdRef.current,
    );
    const nextIndex =
      currentIndex === -1
        ? offset > 0
          ? 0
          : conversations.length - 1
        : currentIndex + offset;
    const target = conversations[nextIndex];
    if (!target) return;
    setTaskFindOpen(false);
    void openConversation(target.id);
  }

  async function handleSetConversationGoal(goal: string | null) {
    const visit = currentChatVisit();
    const reportChatError = captureChatError();
    try {
      const creatingConversation = currentConversationIdRef.current === null;
      let summary = await ipc.storage.setConversationGoal({
          conversationId: currentConversationIdRef.current,
          goal,
          model: selectedModel,
          projectId:
            currentConversation?.projectId ??
            (currentConversationIdRef.current ? null : selectedProjectId),
          workspaceId: currentConversationIdRef.current
            ? null
            : selectedWorkspaceIdRef.current,
        });
      if (creatingConversation) {
        summary = await ipc.storage.setConversationMode({
            conversationId: summary.id,
            mode: "chat",
          });
      }
      if (creatingConversation && draftAgentMode && summary.projectId != null) {
        summary = await ipc.chat.setAgentMode({
          conversationId: summary.id,
          enabled: true,
        });
      }
      if (creatingConversation && draftWorkflowMode === "plan") {
        summary = await ipc.chat.setWorkflowMode({
          conversationId: summary.id,
          mode: "plan",
        });
      }
      if (creatingConversation && draftApprovalPolicy !== null) {
        summary = await ipc.storage.setConversationApprovalPolicy({
            conversationId: summary.id,
            policy: draftApprovalPolicy,
          });
      }
      if (creatingConversation && draftFastMode) {
        summary = await ipc.storage.setConversationFastMode({
            conversationId: summary.id,
            enabled: true,
          });
      }
      const stillVisible = visit === currentChatVisit();
      if (stillVisible) switchComposerDraft(summary.id, creatingConversation);
      void openConversation(summary.id, {
        summary,
        load: false,
        activate: stillVisible,
        preserveChatVisit: creatingConversation && stillVisible,
      });
      reportChatError(null);
      upsertConversationSummary(summary);
      purgeGoalKickoffs(summary.id);
      if (goal !== null) {
        appendNotice(summary.id, t("Goal set: {goal}", { goal }));
        if (
          conversationTurnStore
            .getSnapshot()
            .runningConversationIds.has(summary.id)
        ) {
          enqueueMessage(GOAL_KICKOFF_TEXT, summary.id, "goal");
        } else {
          void sendMessage(GOAL_KICKOFF_TEXT, summary.id, { origin: "goal" });
        }
      } else {
        appendNotice(summary.id, t("Goal cleared"));
      }
      await loadConversations();
    } catch (error) {
      reportChatError(errorMessage(error));
    }
  }

  async function enableAgentModeForCurrentTarget(project: Project) {
    if (currentConversationIdRef.current) {
      const summary = await ipc.chat.setAgentMode({
        conversationId: currentConversationIdRef.current,
        enabled: true,
      });
      setConversations((current) => upsertConversation(current, summary));
      await loadConversations();
    } else {
      setDraftAgentMode(true);
    }
  }

  async function handleAgentModeChange(enabled: boolean): Promise<boolean> {
    setChatError(null);
    if (accessModeLocked) {
      setChatError(accessModeLockedReason);
      return false;
    }
    if (!enabled) {
      if (currentConversationIdRef.current) {
        try {
          const summary = await ipc.chat.setAgentMode({
            conversationId: currentConversationIdRef.current,
            enabled: false,
          });
          setConversations((current) => upsertConversation(current, summary));
          await loadConversations();
          await persistConversationDefaults({ agentMode: false });
          return true;
        } catch (error) {
          setChatError(errorMessage(error));
          return false;
        }
      }
      setDraftAgentMode(false);
      await persistConversationDefaults({ agentMode: false });
      return true;
    }

    if (!agentModeAvailable) {
      setChatError(agentModeStatus);
      return false;
    }
    if (!composerProject) {
      setChatError(t("Agent mode requires a project."));
      return false;
    }

    try {
      await enableAgentModeForCurrentTarget(composerProject);
      await persistConversationDefaults({ agentMode: true });
      return true;
    } catch (error) {
      setChatError(errorMessage(error));
      return false;
    }
  }

  async function handleWorkflowModeChange(mode: WorkflowMode): Promise<void> {
    setChatError(null);
    if (!currentConversationIdRef.current) {
      setDraftWorkflowMode(mode);
      return;
    }
    try {
      const summary = await ipc.chat.setWorkflowMode({
        conversationId: currentConversationIdRef.current,
        mode,
      });
      upsertConversationSummary(summary);
      await loadConversations();
    } catch (error) {
      setChatError(errorMessage(error));
      throw error;
    }
  }

  async function handleTrustDecision(level: "trusted" | "untrusted") {
    if (!trustPrompt) {
      return;
    }
    setTrustBusy(true);
    setProjectError(null);
    try {
      const project = await ipc.project.setTrust({
        id: trustPrompt.id,
        level,
      });
      setProjects((current) =>
        current.map((item) => (item.id === project.id ? project : item)),
      );
      setTrustPrompt(null);
      await loadProjects();
      await enableAgentModeForCurrentTarget(project);
    } catch (error) {
      setProjectError(errorMessage(error));
    } finally {
      setTrustBusy(false);
    }
  }

  async function handleToolDecision(
    callId: string,
    decision: "approved" | "approvedForSession" | "denied",
    paths?: string[],
    elicitationContent?: Record<string, McpElicitationValue>,
  ) {
    if (approvalDecisionsPendingRef.current.has(callId)) {
      return;
    }
    const pending = new Set(approvalDecisionsPendingRef.current);
    pending.add(callId);
    approvalDecisionsPendingRef.current = pending;
    setApprovalDecisionsPending(pending);
    setChatError(null);
    const submittedApproval = Object.values(pendingApprovals).find(
      (approval) => approval.callId === callId,
    );
    try {
      if (
        submittedApproval?.toolKind === "mcp_elicitation" &&
        decision !== "denied" &&
        submittedApproval.elicitationMode === "url" &&
        submittedApproval.elicitationUrl
      ) {
        await openExternalLink(submittedApproval.elicitationUrl);
      }
      const payload = submittedApproval?.toolKind === "mcp_elicitation"
        ? {
            mcpElicitation: {
              action:
                decision === "denied"
                  ? ("decline" as const)
                  : ("accept" as const),
              content:
                decision === "denied" || submittedApproval.elicitationMode === "url"
                  ? null
                  : (elicitationContent ?? {}),
            },
          }
        : paths && paths.length > 0
          ? {
              approvedPaths: {
                paths,
                remember: decision === "approvedForSession",
              },
            }
          : decision;
      await ipc.chat.toolDecision({ callId, decision: payload });
      setPendingApprovals((current) => {
        const activeApproval = Object.values(current).find(
          (approval) => approval.callId === callId,
        );
        return activeApproval === submittedApproval
          ? removePendingApprovalByCallId(current, callId)
          : current;
      });
    } catch (error) {
      setChatError(errorMessage(error));
    } finally {
      const remaining = new Set(approvalDecisionsPendingRef.current);
      remaining.delete(callId);
      approvalDecisionsPendingRef.current = remaining;
      setApprovalDecisionsPending(remaining);
    }
  }

  async function handleInterruptSubagent(agentId: string) {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      return;
    }
    try {
      await ipc.chat.interruptSubagent({ conversationId, agentId });
      await loadSubagents(conversationId);
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  async function handleInterruptAllSubagents() {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      return;
    }
    try {
      await ipc.chat.interruptAllSubagents({ conversationId });
      await loadSubagents(conversationId);
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  async function handleSendSubagentMessage(agentId: string, message: string) {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      throw new Error(t("Open the parent conversation first."));
    }
    await ipc.chat.sendSubagentMessage({
      conversationId,
      agentId,
      message,
    });
    await loadSubagents(conversationId);
  }

  async function handleApprovalPolicyChange(policy: ApprovalPolicy): Promise<boolean> {
    if (policy === "never") {
      const confirmed = await confirmDialog({
        message: t(
          "Never disables approval prompts and denies anything that cannot run safely in the sandbox. Continue?",
        ),
      });
      if (!confirmed) {
        return false;
      }
    }
    if (policy === "skip_all") {
      const confirmed = await confirmDialog({
        danger: true,
        message: t(
          "Full access removes Halv's sandbox. Commands can read, modify, or delete files anywhere on this machine, and no approval prompts will be shown. Only continue if you trust the model and this conversation. Enable Full access?",
        ),
      });
      if (!confirmed) {
        return false;
      }
    }
    try {
      if (currentConversationIdRef.current) {
        const summary = await ipc.storage.setConversationApprovalPolicy({
            conversationId: currentConversationIdRef.current,
            policy,
          });
        setConversations((current) => upsertConversation(current, summary));
        await loadConversations();
      } else {
        // A new conversation takes the draft's policy when it is created.
        setDraftApprovalPolicy(policy);
      }
      // The access mode belongs to this conversation alone. Saving it as the
      // global default would also move every conversation that has no
      // policy of its own (#832).
      return true;
    } catch (error) {
      setChatError(errorMessage(error));
      return false;
    }
  }

  async function handleChatModeChange(
    mode: Exclude<ChatMode, "legacy_restricted">,
  ): Promise<boolean> {
    // Checked before the Chat path: turning Agent off would leave a locked
    // read-only conversation stuck in Chat (#832).
    if (accessModeLocked) {
      setChatError(accessModeLockedReason);
      return false;
    }
    if (mode === "chat") {
      return handleAgentModeChange(false);
    }
    if (!composerProject) {
      setChatError(
        mode === "full_access"
          ? t("Full access mode requires a project.")
          : mode === "on_failure"
            ? t("On failure mode requires a project.")
            : mode === "ask"
              ? t("Ask mode requires a project.")
              : t("Auto mode requires a project."),
      );
      return false;
    }
    const policyChanged = await handleApprovalPolicyChange(
      approvalPolicyForMode(mode),
    );
    if (!policyChanged) {
      return false;
    }
    return handleAgentModeChange(true);
  }

  // The first guided task has its own choice: the tools and the mode of its
  // draft change together.
  function handlePreparedTaskModeChange(requestedConversationMode: ConversationMode) {
    const enabled = requestedConversationMode === "agent";
    if (preparedTaskModeChangePendingRef.current || enabled === activeAgentMode) return;
    preparedTaskModeChangePendingRef.current = true;
    void (async () => {
      let changed = false;
      const preparedDraftConversationId =
        currentConversationId !== null &&
        (currentConversation?.draftOnly === true ||
          currentConversation === undefined)
          ? currentConversationId
          : null;
      const previousConversationMode = currentConversation
        ? modeForConversationSelection(currentConversation)
        : modeForComposerDraft(true, activeAgentMode);
      let conversationModeChanged = false;
      try {
        if (
          preparedDraftConversationId !== null &&
          previousConversationMode !== requestedConversationMode
        ) {
          await flushConversationDraft(preparedDraftConversationId);
          const summary = await ipc.storage.setConversationMode({
              conversationId: preparedDraftConversationId,
              mode: requestedConversationMode,
            });
          setConversations((current) => upsertConversation(current, summary));
          conversationModeChanged = true;
        }
        changed = await handleChatModeChange(
          enabled
            ? safeGuidedTourChatMode(effectiveApprovalPolicy)
            : "chat",
        );
      } catch (error) {
        setChatError(errorMessage(error));
      }
      if (
        !changed &&
        conversationModeChanged &&
        preparedDraftConversationId !== null
      ) {
        try {
          const summary = await ipc.storage.setConversationMode({
              conversationId: preparedDraftConversationId,
              mode: previousConversationMode,
            });
          setConversations((current) => upsertConversation(current, summary));
        } catch (error) {
          setChatError(errorMessage(error));
        }
      }
      if (changed && conversationModeChanged) {
        await loadConversations().catch((error) =>
          setChatError(errorMessage(error)),
        );
      }
      preparedTaskModeChangePendingRef.current = false;
    })();
  }

  function selectWorkspace(workspace: WorkspaceStatus) {
    if (!workspace.available) {
      setWorkspaceError(t("Workspace is no longer available on disk."));
      return;
    }
    if (featureFlagStore.getSnapshot().workspaceTabs) {
      // A workspace shows its strip and its active tab. It writes no tab.
      selectedWorkspaceIdRef.current = workspace.id;
      setSelectedWorkspaceId(workspace.id);
      setWorkspaceError(null);
      showWorkspace(workspace.id);
      return;
    }
    if (
      currentConversationIdRef.current &&
      selectedWorkspaceIdRef.current !== workspace.id
    ) {
      startNewConversation();
    }
    selectedWorkspaceIdRef.current = workspace.id;
    setSelectedWorkspaceId(workspace.id);
    setWorkspaceError(null);
  }

  // A workspace row of the Projects tree. In the composer project it is the
  // switcher choice of today. Another project opens first; its workspace
  // list then loads and takes the pending choice.
  async function handleSelectTreeWorkspace(projectId: number, workspaceId: string) {
    setDotOpen(false);
    const overview = workspaceOverview.find((item) => item.id === workspaceId);
    if (overview && !overview.available) {
      setWorkspaceError(t("Workspace is no longer available on disk."));
      return;
    }
    if (featureFlagStore.getSnapshot().workspaceTabs) {
      // The row shows the strip of the workspace. Its project follows.
      showWorkspace(workspaceId);
      return;
    }
    const listed =
      composerProject?.id === projectId
        ? workspaces.find((item) => item.id === workspaceId)
        : undefined;
    if (
      listed &&
      (selectedProjectIdRef.current === projectId ||
        selectedWorkspaceIdRef.current === workspaceId)
    ) {
      selectWorkspace(listed);
      return;
    }
    pendingWorkspaceSelectionRef.current = { projectId, workspaceId };
    await handleSelectProject(projectId);
    if (selectedProjectIdRef.current !== projectId) {
      // The project did not open; a later load must not take the choice.
      pendingWorkspaceSelectionRef.current = null;
      return;
    }
    await loadWorkspaces(projectId, currentConversationIdRef.current);
  }
  selectTreeWorkspaceRef.current = handleSelectTreeWorkspace;

  function selectLocalEnvironment(configPath: string | null) {
    setSelectedEnvironmentConfigPath(configPath);
    if (composerProject) {
      writeLocalEnvironmentSelection(
        composerProject.id,
        configPath,
        window.localStorage,
      );
    }
  }

  // Asks for an approval when Rust refuses an unapproved script, then tries
  // the operation again. It returns null when the user declines.
  function withLocalEnvironmentApproval<T>(
    projectId: number,
    configPath: string | null | undefined,
    run: () => Promise<T>,
  ) {
    return runWithLocalEnvironmentApproval(configPath, run, {
      list: async () => {
        const rows = await ipc.local.environmentList({ projectId });
        if (projectId === composerProject?.id) {
          setLocalEnvironments(rows);
        }
        return rows;
      },
      confirm: confirmDialog,
      approve: (approvedPath, contentSha256) =>
        ipc.local.environmentApprove({
          projectId,
          configPath: approvedPath,
          contentSha256,
        }),
      t,
    });
  }

  // The user's environment for new worktrees of a project, from the current
  // files. The Projects tree can create a worktree of any project.
  function worktreeEnvironment(projectId: number) {
    return resolveWorktreeEnvironment(
      readLocalEnvironmentSelection(projectId, window.localStorage) ??
        (projectId === composerProject?.id ? selectedEnvironmentConfigPath : null),
      () => ipc.local.environmentList({ projectId }),
      t,
    );
  }

  // Creates a worktree and shows how its setup script ended. It returns null
  // when the user declines the scripts.
  async function createWorktreeWithSetup(
    projectId: number,
    request: { branch: string | null; baseRef: string },
  ) {
    const { configPath, problem } = await worktreeEnvironment(projectId);
    const workspace = await withLocalEnvironmentApproval(projectId, configPath, () =>
      ipc.workspace.createWorktree({
        projectId,
        ...request,
        environmentConfigPath: configPath,
      }),
    );
    if (workspace) {
      setWorktreeScriptNotices((notices) =>
        withWorktreeScriptNotice(
          notices,
          worktreeSetupNotice(workspace, workspace.setup, problem),
        ),
      );
    }
    return workspace;
  }

  // The choice of a deleted or broken file stays stored, but the pickers
  // already show "Default (no setup)". So the notice drops the choice.
  function stopUsingEnvironmentFile(file: {
    projectId: number;
    configPath: string;
  }) {
    const { projectId, configPath } = file;
    // The user can have selected another file after this notice.
    if (
      readLocalEnvironmentSelection(projectId, window.localStorage) === configPath
    ) {
      writeLocalEnvironmentSelection(projectId, null, window.localStorage);
    }
    if (
      projectId === composerProject?.id &&
      selectedEnvironmentConfigPath === configPath
    ) {
      setSelectedEnvironmentConfigPath(null);
    }
    setWorktreeScriptNotices((notices) => withoutUnusableFile(notices, file));
  }

  function handleLocalEnvironmentsChanged(
    rows: LocalEnvironmentDescriptor[],
  ) {
    setLocalEnvironments(rows);
    if (
      selectedEnvironmentConfigPath &&
      !rows.some(
        (environment) =>
          environment.configPath === selectedEnvironmentConfigPath &&
          environment.config &&
          !environment.error,
      )
    ) {
      selectLocalEnvironment(null);
    }
  }

  async function runLocalEnvironmentAction(actionIndex: number) {
    const configPath = activeEnvironmentConfigPath;
    const contentSha256 = activeLocalEnvironment?.contentSha256;
    if (
      !composerProject ||
      environmentActionBusy ||
      !configPath ||
      !contentSha256
    ) {
      return;
    }
    const projectId = composerProject.id;
    // With shell tabs, the action runs in a new shell tab named after it.
    // The bottom panel does not show in an agent tab, so its output was hidden.
    const inShellTab = () =>
      shellTabsEnabled() && navigationRef.current.kind === "workspace";
    const showError = (message: string) =>
      inShellTab() ? setTabCloseError(message) : setWorkspaceError(message);
    setEnvironmentActionBusy(true);
    setWorkspaceError(null);
    try {
      // Rust returns the command only from approved content with this hash.
      // Both paths below type only this command, after the approval.
      const action = await withLocalEnvironmentApproval(
        projectId,
        configPath,
        () =>
          ipc.local.environmentResolveAction({
            projectId,
            configPath,
            contentSha256,
            actionIndex,
          }),
      );
      if (!action) return;
      const input = `${action.command.replace(/\s+$/, "")}\r`;
      if (inShellTab()) {
        openShellTab({ title: action.name, input });
        return;
      }
      const session = await ipc.terminal.open({
        projectId,
        workspaceId: selectedWorkspaceIdRef.current,
        cols: 100,
        rows: 24,
        executionProfile: "full_access",
      });
      setTerminalFocusSessionId(session.id);
      setTerminalOpen(true);
      await ipc.terminal.write({ sessionId: session.id, data: input });
    } catch (error) {
      showError(errorMessage(error));
      // The file can change after the menu loads. Show its current actions.
      void loadLocalEnvironments(projectId);
    } finally {
      setEnvironmentActionBusy(false);
    }
  }

  async function handleCreateWorktree() {
    if (!composerProject || workspaceBusy) {
      return;
    }
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      const workspace = await createWorktreeWithSetup(composerProject.id, {
        baseRef: selectedWorktreeBaseRef,
        branch: null,
      });
      if (!workspace) return;
      if (currentConversationIdRef.current) {
        startNewConversation();
      }
      selectedWorkspaceIdRef.current = workspace.id;
      setSelectedWorkspaceId(workspace.id);
      await loadWorkspaces(composerProject.id, null);
      selectedWorkspaceIdRef.current = workspace.id;
      setSelectedWorkspaceId(workspace.id);
    } catch (error) {
      setWorkspaceError(errorMessage(error));
    } finally {
      setWorkspaceBusy(false);
    }
  }

  /** Keeps a background retry in its first conversation. Returns false when storage has the message. */
  async function keepRefusedRetry(retry: WorkspaceBusyRetryRequest, workspaceId: string, startedAt: number) {
    const { conversationId, text, options } = retry;
    const rows = await ipc.storage.listConversations().catch(() => []);
    const inWorktree = rows.filter((row) => row.workspaceId === workspaceId);
    // The user can also have sent the restored draft from the first conversation.
    for (const id of [...inWorktree.map((row) => row.id), conversationId]) {
      const stored = await ipc.storage.getMessages({ conversationId: id }).catch(() => []);
      if (stored.some((message) => message.role === "user" && message.content === text &&
        Date.parse(message.createdAt) >= startedAt)) return false;
    }
    if (deletedConversationIdsRef.current.has(conversationId)) return false;
    const attachments = options.attachments ?? [];
    const draftAttachments = draftAttachmentsByConversationRef.current.get(conversationId) ?? [];
    const draftHasMessage = retry.restoredDraft !== undefined &&
      draftsByConversationRef.current.get(conversationId) === retry.restoredDraft &&
      attachments.every((attachment) => draftAttachments.some((entry) => entry.id === attachment.id));
    if (!draftHasMessage) {
      setQueueHeld(conversationId, true);
      const queued = queuedRef.current;
      // Storage checks the ID of the queue head, so a message in flight stays before this one.
      const start = queued.map((item) => item.conversationId === conversationId &&
        queuedAdmissionsRef.current.has(item.id)).lastIndexOf(true) + 1;
      replaceQueuedMessages([...queued.slice(0, start), ...withFailedFirst(queued.slice(start), {
        id: queuedMessageId(),
        text,
        conversationId,
        origin: "user",
        referenceIds: options.referenceIds?.length ? options.referenceIds : undefined,
        mentions: options.mentions?.length ? options.mentions : undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        editableText: retry.restoredDraft ?? options.editableText,
      })]);
    }
    // A subscription send reserves its conversation with the text as the draft.
    for (const row of inWorktree) {
      if (!row.draftOnly || row.draft !== text) continue;
      const kept = await ipc.storage.setConversationDraft({ conversationId: row.id, draft: "" }).catch(() => row);
      if (kept === null) removeDraftConversation(row.id);
    }
    return true;
  }

  async function handleRunInNewWorktree() {
    const retry = workspaceBusyRetryRef.current;
    if (!retry) {
      setChatError(t("The failed message is no longer available to retry."));
      return;
    }
    if (workspaceBusy) {
      setChatError(t("A workspace operation is already in progress."));
      return;
    }
    const forgetRetry = () => {
      if (workspaceBusyRetryRef.current === retry) workspaceBusyRetryRef.current = null;
    };
    const queuedRetry = () => {
      if (!retry.queuedMessageId) return null;
      const item = queuedRef.current.find((entry) => entry.id === retry.queuedMessageId);
      if (item && !queuedAdmissionsRef.current.has(item.id)) return item;
      forgetRetry();
      throw new Error(t("The failed message is no longer available to retry."));
    };
    // The tab strip must know the new worktree before a tab opens in it. The
    // message can go out without the strip.
    const learnNewWorkspace = async () => {
      if (!featureFlagStore.getSnapshot().workspaceTabs) return;
      await refreshWorkspaceOverview().catch(() => undefined);
    };
    const visit = currentChatVisit();
    // Without tabs, the chat on screen changes only after the messages of the
    // other conversation load.
    const userStayed = () => currentChatVisit() === visit &&
      conversationTargetForNewInput() === currentConversationIdRef.current;
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      queuedRetry();
      const workspace = await createWorktreeWithSetup(retry.projectId, {
        baseRef: selectedWorktreeBaseRef,
        branch: null,
      });
      if (!workspace) return;
      const [conversationRows] = await Promise.all([
        loadConversations(),
        learnNewWorkspace(),
        userStayed() ? loadWorkspaces(retry.projectId, currentConversationIdRef.current) : null,
      ]);
      const failedConversation = conversationRows.find(
        (conversation) => conversation.id === retry.conversationId,
      );
      if (!failedConversation) {
        throw new Error(t("The failed conversation is no longer available."));
      }

      const queued = queuedRetry();
      const retryAttachments = retry.options.attachments ?? [];
      // The user can replace the returned text before the retry. That text is not part of this message.
      const composerHasOnlyRetry =
        // An @ mention leaves its space in the text.
        draftsByConversationRef.current.get(retry.conversationId)?.trimEnd() === retry.restoredDraft?.trimEnd() &&
        (draftAttachmentsByConversationRef.current.get(retry.conversationId) ?? [])
          .every((attachment) => retryAttachments.some((entry) => entry.id === attachment.id));
      const retryOptions: SendMessageOptions = {
        ...retry.options,
        editableText: retry.restoredDraft ?? retry.options.editableText,
      };
      const selectNewWorkspace = () => {
        selectedWorkspaceIdRef.current = workspace.id;
        setSelectedWorkspaceId(workspace.id);
      };
      if (failedConversation.messageCount === 0) {
        await ipc.workspace.bindConversation({
          conversationId: retry.conversationId,
          workspaceId: workspace.id,
        });
        const summary = {
          ...failedConversation,
          workspaceId: workspace.id,
          projectRootPath: workspace.rootPath,
        };
        const show = userStayed() || conversationTargetForNewInput() === retry.conversationId;
        if (show) selectNewWorkspace();
        upsertConversationSummary(summary);
        await openConversation(retry.conversationId, show ? { summary } : { summary, load: false, activate: false });
        forgetRetry();
        setChatError(null);
        if (queued?.conversationId === retry.conversationId) {
          setQueueHeld(retry.conversationId, false);
          dispatchNextQueuedMessage(retry.conversationId);
        } else if (queued) {
          await dispatchQueuedMessage(queued, null, new Set(), {
            conversationId: retry.conversationId, options: retry.options,
          });
        } else {
          await sendMessage(retry.text, retry.conversationId, {
            ...retryOptions,
            clearComposerDraft: retryOptions.clearComposerDraft && composerHasOnlyRetry,
          });
        }
        return;
      }

      const options: SendMessageOptions = { ...retryOptions, pinnedWorkspaceId: workspace.id };
      // While another new conversation starts, this send returns at once. The
      // first conversation then keeps the message, so it stays on screen.
      if (userStayed() && !chatSendIsPending(null)) {
        // The message goes out at once, so the composer shows, not the launcher.
        startNewConversationForProject(selectedProjectIdRef.current, { text: true });
        selectNewWorkspace();
        if (featureFlagStore.getSnapshot().workspaceTabs) {
          navigate(workspaceNavigation(workspace.id, true));
        }
      } else {
        // The composer on screen is not the composer of the new conversation.
        Object.assign(options, {
          background: true, clearComposerDraft: false, queueIfPending: false, pinnedProjectId: retry.projectId,
        });
      }
      const outcome: BackgroundSendOutcome = { accepted: false, error: null };
      if (options.background) options.outcome = outcome;
      const startedAt = Date.now();
      forgetRetry();
      let refused: boolean;
      if (queued) {
        await dispatchQueuedMessage(queued, null, new Set(), { conversationId: null, options });
        refused = queuedRef.current.some((item) => item.id === queued.id);
      } else {
        const sent = await sendMessage(retry.text, null, options);
        refused = options.background === true && sent !== true && !outcome.accepted &&
          await keepRefusedRetry(retry, workspace.id, startedAt);
      }
      if (options.background && refused) {
        // The chat error on screen belongs to another conversation.
        setWorkspaceError([
          t("The message did not run in a new worktree. It is still in its first conversation."),
          outcome.error,
        ].filter(Boolean).join(" "));
      }
    } catch (error) {
      setChatError(errorMessage(error));
    } finally {
      setWorkspaceBusy(false);
    }
  }

  async function handleWorkspaceHandoff(target: "local" | "worktree") {
    const conversationId = currentConversationIdRef.current;
    if (!conversationId || !composerProject || workspaceBusy) {
      return;
    }
    // With workspace tabs, the strip on screen loses this tab during the
    // handoff, so keep the id from the start.
    const handedOffId = conversationId;
    const visit = workspaceVisitRef.current;
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      const { configPath: environmentConfigPath, problem } =
        await worktreeEnvironment(composerProject.id);
      // A handoff runs setup only when it creates the worktree.
      const result = await withLocalEnvironmentApproval(
        composerProject.id,
        environmentConfigPath,
        () =>
          ipc.workspace.handoff({
            conversationId,
            target,
            environmentConfigPath,
          }),
      );
      if (!result) return;
      const createdWorktree =
        target === "worktree" &&
        !workspaces.some((item) => item.id === result.workspace.id);
      if (createdWorktree) {
        setWorktreeScriptNotices((notices) =>
          withWorktreeScriptNotice(
            notices,
            worktreeSetupNotice(result.workspace, result.setup, problem),
          ),
        );
      }
      selectedWorkspaceIdRef.current = result.workspace.id;
      setSelectedWorkspaceId(result.workspace.id);
      const handedOff = conversationsRef.current.find((item) => item.id === handedOffId);
      if (featureFlagStore.getSnapshot().workspaceTabs && handedOff) {
        // ADR 0010: the home of a tab is derived from the conversation. The
        // tab moves with the new binding, goes to the end of its new strip,
        // and the strip shows. The workspace list learns a new worktree
        // first, so the tab never shows in a wrong strip.
        await refreshWorkspaceOverview();
        const summary = {
          ...handedOff,
          workspaceId: result.workspace.id,
          projectRootPath: result.workspace.rootPath,
        };
        upsertConversationSummary(summary);
        await openConversation(handedOffId, { summary, load: false });
        workspaceTabsStore.move(conversationTabKey(handedOffId), Number.MAX_SAFE_INTEGER);
      }
      await Promise.all([
        loadConversations(),
        loadWorkspaces(composerProject.id, handedOffId),
      ]);
      setWorkspaceNotice({
        text:
          result.warning ??
          (target === "local"
            ? t("Handed off to Local.")
            : t("Handed off to Worktree.")),
        workspaceId: result.workspace.id,
      });
    } catch (error) {
      if (visit === workspaceVisitRef.current) setWorkspaceError(errorMessage(error));
    } finally {
      setWorkspaceBusy(false);
    }
  }

  async function handleCreateWorkspaceBranch() {
    if (!selectedWorkspace || selectedWorkspace.kind !== "worktree" || workspaceBusy) {
      return;
    }
    const title = currentConversation?.title ?? "task";
    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "task";
    const branch = (
      await promptDialog({
        defaultValue: `halv/${slug}`,
        title: t("Create branch in this worktree"),
      })
    )?.trim();
    if (!branch) return;
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      const workspace = await ipc.workspace.createBranch({
        workspaceId: selectedWorkspace.id,
        branch,
      });
      setWorkspaces((current) =>
        current.map((item) => (item.id === workspace.id ? workspace : item)),
      );
      setWorkspaceNotice({
        text: t("Created branch {branch}.", { branch }),
        workspaceId: selectedWorkspace.id,
      });
      await loadBranchStatus(composerProject?.id ?? null, workspace.id);
    } catch (error) {
      setWorkspaceError(errorMessage(error));
    } finally {
      setWorkspaceBusy(false);
    }
  }

  async function handlePinWorkspace(
    workspace: WorkspaceStatus,
    pinned: boolean,
  ) {
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      await ipc.workspace.setPinned({
        workspaceId: workspace.id,
        pinned,
      });
      await loadWorkspaces(composerProject?.id ?? null, currentConversationIdRef.current);
    } catch (error) {
      setWorkspaceError(errorMessage(error));
    } finally {
      setWorkspaceBusy(false);
    }
  }

  async function handleRemoveWorkspace(workspace: WorkspaceStatus) {
    if (
      !(await confirmDialog({
        danger: true,
        message: t("Remove managed worktree {workspace}?", {
          workspace: workspace.currentBranch ?? workspace.name,
        }),
      }))
    ) {
      return;
    }
    setWorkspaceBusy(true);
    setWorkspaceError(null);
    setWorkspaceNotice(null);
    try {
      if (!(await removeWorkspaceNow(workspace))) return;
    } catch (error) {
      setWorkspaceError(errorMessage(error));
    } finally {
      setWorkspaceBusy(false);
    }
  }

  // Removes a managed worktree after the user confirmed. Rust refuses a
  // pinned or dirty worktree and a worktree that a conversation uses.
  // Removal runs the cleanup script of the environment that created the
  // worktree, so Rust can ask for the environment approval first. When the
  // script fails, the worktree stays, and the user can remove it without the
  // script. The function returns false when the user declines.
  async function removeWorkspaceNow(workspace: {
    id: string;
    name: string;
    projectId: number;
    localEnvironmentConfigPath?: string | null;
  }) {
    const result = await withLocalEnvironmentApproval(
      workspace.projectId,
      workspace.localEnvironmentConfigPath,
      async () => ({ cleanup: await ipc.workspace.remove({ workspaceId: workspace.id }) }),
    );
    if (!result) return false;
    const notice: WorktreeScriptNoticeState | null = result.cleanup && {
      kind: "cleanup",
      workspaceId: workspace.id,
      workspace: workspace.name,
      ...result.cleanup,
    };
    if (notice && !notice.succeeded) {
      if (!(await confirmDialog(cleanupFailedDialog(workspace.name, notice.output, t)))) {
        setWorktreeScriptNotices((notices) => withWorktreeScriptNotice(notices, notice));
        return false;
      }
      try {
        await ipc.workspace.remove({ workspaceId: workspace.id, skipCleanup: true });
      } catch (error) {
        // Rust can still refuse the removal, for example for new changes.
        // The worktree stays, so the output of its failed cleanup stays too.
        setWorktreeScriptNotices((notices) => withWorktreeScriptNotice(notices, notice));
        throw error;
      }
    }
    setWorktreeScriptNotices((notices) =>
      withoutRemovedWorktree(notices, workspace.id, notice?.succeeded ? notice : null),
    );
    await loadWorkspaces(composerProject?.id ?? null, currentConversationIdRef.current);
    // The tree lists the workspaces of every project.
    await refreshWorkspaceOverview();
    if (featureFlagStore.getSnapshot().workspaceTabs) {
      // The foreign keys removed the tabs of the worktree.
      await loadConversations();
      workspaceTabsStore.refresh();
      const nav = navigationRef.current;
      if (nav.kind === "workspace" && nav.workspaceId === workspace.id) {
        showWorkspace(`primary-${workspace.projectId}`);
      }
    }
    return true;
  }

  // The row menus of the Projects tree (ADR 0010, stage S7).

  // The tabs of these workspaces close with no prompt, because the user
  // confirmed a removal. Each close stops its processes first (T9).
  async function closeTabsOfWorkspaces(workspaceIds: ReadonlySet<string>) {
    const snapshot = workspaceTabsStore.getSnapshot();
    const keys = Object.values(snapshot.tabs.rows)
      .filter((row) => {
        const home = homeWorkspaceId(row, snapshot.facts);
        return home !== null && workspaceIds.has(home);
      })
      .map((row) => row.key);
    for (const key of keys) {
      if (!(await closeWorkspaceTab(key, { prompt: false }))) {
        throw new Error(t("A tab of this workspace could not close."));
      }
    }
  }

  // Orca's removal from the tree: the tabs and the shells of the worktree
  // stop, then the worktree goes. The row shows "Removing…", and a
  // failure stays under the workspace.
  async function removeWorktreeFromTree(workspaceId: string) {
    const workspace = workspaceOverviewRef.current?.find((item) => item.id === workspaceId);
    if (!workspace || !treeOperationsStore.startRemoval(workspaceId)) return;
    try {
      if (featureFlagStore.getSnapshot().workspaceTabs) {
        await closeTabsOfWorkspaces(new Set([workspaceId]));
      }
      // A shell in the folder would keep a deleted folder open.
      await stopOwnedSessions(
        (terminal) => !terminal.conversationId && pathIsInside(terminal.cwd, workspace.rootPath),
      );
      // The tree row has no environment path. The full workspace has it.
      const status = (await ipc.workspace.list({ projectId: workspace.projectId })).find(
        (item) => item.id === workspaceId,
      );
      await removeWorkspaceNow({
        ...workspace,
        localEnvironmentConfigPath: status?.localEnvironmentConfigPath ?? null,
      });
      treeOperationsStore.finishRemoval(workspaceId);
    } catch (error) {
      treeOperationsStore.failRemoval(workspaceId, errorMessage(error));
    }
  }

  // Orca's "Remove Project": the tabs and the terminals of the project
  // stop, then Halv forgets the project. The folder stays on disk.
  async function removeProjectFromTree(projectId: number) {
    const workspaces = (workspaceOverviewRef.current ?? []).filter(
      (item) => item.projectId === projectId,
    );
    if (workspaces.some((item) => item.managed)) {
      throw new Error(t("Remove the worktrees of this project first."));
    }
    const workspaceIds = new Set([
      ...workspaces.map((item) => item.id),
      `primary-${projectId}`,
    ]);
    if (featureFlagStore.getSnapshot().workspaceTabs) await closeTabsOfWorkspaces(workspaceIds);
    await stopOwnedSessions((terminal) => terminal.projectId === projectId);
    await removeProjectNow(projectId);
    await refreshWorkspaceOverview();
    const nav = navigationRef.current;
    if (nav.kind === "workspace" && workspaceIds.has(nav.workspaceId)) {
      navigate(looseNavigation(null));
      startNewConversationForProject(null);
    }
  }

  // "New worktree…" of the tree: the project shows a pending row until Git
  // made the worktree, then the strip of the new worktree shows (Orca).
  async function createWorktreeFromTree(
    projectId: number,
    request: { branch: string | null; baseRef: string },
  ) {
    const creation = treeOperationsStore.startCreation(projectId, request.branch);
    try {
      const workspace = await createWorktreeWithSetup(projectId, request);
      if (!workspace) {
        treeOperationsStore.finishCreation(creation);
        return;
      }
      await refreshWorkspaceOverview();
      treeOperationsStore.finishCreation(creation);
      await selectTreeWorkspaceRef.current(projectId, workspace.id);
    } catch (error) {
      treeOperationsStore.failCreation(creation, errorMessage(error));
    }
  }

  // The running terminals that a removal stops.
  function openTerminalCount(scope: { workspaceId: string } | { projectId: number }) {
    const running = terminalSessionsRef.current.filter((terminal) => terminal.status === "running");
    if ("projectId" in scope) {
      return running.filter((terminal) => terminal.projectId === scope.projectId).length;
    }
    const workspace = workspaceOverviewRef.current?.find((item) => item.id === scope.workspaceId);
    if (!workspace) return 0;
    return running.filter(
      (terminal) => !terminal.conversationId && pathIsInside(terminal.cwd, workspace.rootPath),
    ).length;
  }

  function setConversationUnread(conversationId: string, unread: boolean) {
    setUnviewedConversationIds((current) =>
      unread ? new Set(current).add(conversationId) : clearConversationUnviewed(current, conversationId),
    );
    if (unread) return;
    for (const terminal of terminalSessionsRef.current) {
      if (terminal.conversationId === conversationId) terminalActivityStore.markViewed(terminal.id);
    }
  }

  // "New terminal here": a shell tab with shell tabs, else a terminal of
  // the workspace in the bottom panel.
  async function newTerminalInWorkspace(projectId: number, workspaceId: string) {
    if (shellTabsEnabled()) {
      showWorkspace(workspaceId);
      if (!openShellTab()) throw new Error(t("The terminal tab could not open."));
      return;
    }
    const session = await ipc.terminal.open({
      projectId,
      workspaceId,
      cols: 100,
      rows: 24,
      executionProfile: "full_access",
    });
    setTerminalFocusSessionId(session.id);
    setTerminalOpen(true);
    void refreshTerminalSessions().catch(() => undefined);
  }

  async function setWorkspacePinnedFromTree(workspaceId: string, pinned: boolean) {
    await ipc.workspace.setPinned({ workspaceId, pinned });
    await Promise.all([
      refreshWorkspaceOverview(),
      loadWorkspaces(composerProject?.id ?? null, currentConversationIdRef.current),
    ]);
  }

  async function handleCreateDraftPr() {
    if (!composerProject || prBusy) {
      return;
    }
    setPrBusy(true);
    setPrMessage(null);
    try {
      const message = await ipc.project.createDraftPr({
        id: composerProject.id,
        workspaceId: selectedWorkspaceIdRef.current,
      });
      setPrMessage(message);
      await loadBranchStatus(composerProject.id, selectedWorkspaceIdRef.current);
    } catch (error) {
      setPrMessage(errorMessage(error));
    } finally {
      setPrBusy(false);
    }
  }

  async function runDueAutomation(automation: Automation) {
    let runWorkspaceId = automation.workspaceId ?? null;
    try {
      if (
        automation.target === "local" &&
        automation.workspaceStrategy === "new_worktree"
      ) {
        const workspace = await ipc.workspace.createWorktree({
            projectId: automation.projectId,
            baseRef: automation.baseRef ?? "HEAD",
            branch: null,
            environmentConfigPath: null,
          });
        runWorkspaceId = workspace.id;
      }
      const response = await ipc.chat.send({
        conversationId:
          automation.conversationMode === "existing"
            ? automation.conversationId ?? null
            : null,
        text: automation.prompt,
        model: automation.model,
        effort: automation.effort,
        projectId: automation.projectId,
        workspaceId: runWorkspaceId,
        agentMode: true,
        workflowMode: "default",
        userInitiated: false,
        mentions: undefined,
      });
      await ipc.automation.reportRun({
        automationId: automation.id,
        status: "completed",
        error: null,
        conversationId: response.conversationId,
        workspaceId: runWorkspaceId,
      });
      await loadConversations();
      await refreshAutomationUnreadCount();
      void notify(
        t("Automation finished: {name}", { name: automation.name }),
        t("Conversation {conversationId} is ready.", {
          conversationId: response.conversationId.slice(0, 8),
        }),
      );
    } catch (cause) {
      const message = errorMessage(cause);
      await ipc.automation.reportRun({
        automationId: automation.id,
        status: "failed",
        error: message,
        conversationId: null,
        workspaceId: runWorkspaceId,
      }).catch(() => undefined);
      await refreshAutomationUnreadCount();
      void notify(
        t("Automation failed: {name}", { name: automation.name }),
        message,
        "error",
      );
    }
  }

  async function handleOpenAutomationConversation(conversationId: string) {
    setAutomationsOpen(false);
    await loadConversations();
    await openConversation(conversationId);
  }

  function commandContext(
    args: string,
  ): CommandHandlerContext & {
    setLanguagePreference: typeof setLanguagePreferenceState;
  } {
    return {
      args,
      models: composerVisibleModels,
      selectedModel,
      selectedEffort,
      projects,
      currentProject: composerProject,
      currentConversationId,
      currentConversationStreaming:
        currentConversationId !== null &&
        runningConversationIds.has(currentConversationId),
      latestUserForkSequence: resolveLatestUserForkSequence(messages),
      completedTurns: completedTurnCount(messages),
      chatMode: chatModeFor(activeAgentMode, effectiveApprovalPolicy),
      workflowMode: activeWorkflowMode,
      halvEngineOff: !headroomEnabled && status.sidecar?.state !== "error",
      setDraft,
      setModel: handleModelChange,
      setEffort: handleEffortChange,
      setFastMode: (enabled) => handleFastModeChange(enabled),
      setThemePreference: chooseBuiltIn,
      setLanguagePreference: setLanguagePreferenceState,
      setGoal: handleSetConversationGoal,
      setChatMode: async (mode) => {
        await handleChatModeChange(mode);
      },
      setWorkflowMode: handleWorkflowModeChange,
      startNewConversation,
      openProjectSwitcher: () => {
        setSidebarCollapsed(false);
        setProjectSwitcherOpen(true);
      },
      switchProjectByFragment: handleSwitchProjectByFragment,
      openSettings: () => setSettingsOpen(true),
      openKeyboardShortcuts: () => setKeyboardShortcutsOpen(true),
      focusPaneRegion: requestFocusRegion,
      openExtensions: () => setExtensionsOpen(true),
      openAutomations: () => setAutomationsOpen(true),
      openImportSessions: () => openImportSessions(),
      toggleTerminal: () => setTerminalOpen((current) => !current),
      openShell: () => {
        // A visible shell tab opens the shell in its own panel.
        const visible = shellTabVisible ? visibleTabKey : null;
        if (visible) {
          terminalPanelRegistry.request(tabPanelScope(visible))?.openShell();
          return;
        }
        // The chat surface keeps its shells in the bottom panel.
        if (!showProTerminalSurface) setTerminalOpen(true);
        requestTerminalShell(currentConversationId);
      },
      openReview: () => openDiffRail(true),
      openBrowser: () => { setDotOpen(false); setWorkspaceView("browser"); },
      startDictation: () => setDictationSignal((current) => current + 1),
      stashDraft: (text) =>
        setDraftStashRequest((current) => ({
          signal: current.signal + 1,
          text,
        })),
      restartProxy: handleRestartSidecar,
      createDraftPr: handleCreateDraftPr,
      exportConversation: async (format) => {
        const conversationId = currentConversationIdRef.current;
        if (!conversationId) {
          throw new Error(t("Open a conversation before exporting it."));
        }
        await handleExportConversation(conversationId, format);
      },
      renameConversation: handleRenameConversation,
      deleteConversation: handleDeleteCurrentConversation,
      archiveConversation: handleArchiveCurrentConversation,
      compactConversation: handleCompactConversation,
      forkConversation: handleForkLatestUserTurn,
      copyLastResponse: handleCopyLastResponse,
      approveLastDenied: handleApproveLastDenied,
      setPersonality: handlePersonalityCommand,
      setPonytail: handlePonytailCommand,
      openMemories: openMemoriesSettings,
      setConversationMemoriesMode: handleConversationMemoriesMode,
      showStatus: showCommandStatus,
      showFastMode: showFastModeStatus,
      showDoctor: showCommandDoctor,
      showUsage: showCommandUsage,
      focusSubagents: focusSubagentActivity,
      insertMention: (path) => {
        const mention = path ? `@${path} ` : "@";
        setDraft((current) => `${current}${mention}`);
        setComposerFocusSignal((current) => current + 1);
      },
      sendPrompt: async (prompt) => {
        await sendMessage(prompt, currentConversationIdRef.current, {
          queueIfPending: true,
        });
      },
      focusConversationSearch: () => {
        setSidebarCollapsed(false);
        setSearchFocusSignal((current) => current + 1);
      },
      openCommandPalette: () => setCommandPaletteOpen(true),
      logout: handleLogout,
      quit: async () => {
        await exit(0);
      },
    };
  }

  async function handleRunCommand(
    command: CommandRegistryEntry,
    args: string,
  ) {
    const context = commandContext(args);
    const unavailable = command.unavailableReason?.(context);
    if (unavailable) {
      throw new Error(commandUnavailableReasonLabel(unavailable, t));
    }
    try {
      await command.handler(context);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(commandErrorLabel(message, t));
    }
  }

  function commandUnavailableReason(command: CommandRegistryEntry) {
    const reason = command.unavailableReason?.(commandContext("")) ?? null;
    return reason ? commandUnavailableReasonLabel(reason, t) : null;
  }

  function prefillCommand(command: CommandRegistryEntry) {
    setDraft(`/${command.name} `);
    setComposerFocusSignal((current) => current + 1);
  }

  async function handleRevertTurnDiff(turnId: string) {
    if (
      !currentConversationId ||
      conversationTurnStore
        .getSnapshot()
        .runningConversationIds.has(currentConversationId) ||
      conversationTurnState(currentConversationId)?.cancelAndRevertPending
    ) {
      return;
    }
    try {
      await ipc.chat.revertTurn({ conversationId: currentConversationId, turnId });
      const scope = turnReviewScope(currentConversationId, turnId);
      reviewCommentStore.prune((key) => key.startsWith(reviewCommentKey(scope, "")));
      setTurnDiffsByConversation((current) => {
        const existing = current[currentConversationId] ?? [];
        return {
          ...current,
          [currentConversationId]: existing.filter((turnDiff) => turnDiff.turnId !== turnId),
        };
      });
      setChatError(null);
    } catch (error) {
      setChatError(errorMessage(error));
    }
  }

  const emptyState = useMemo(
    () =>
      emptyStateForStatus(
        status,
        selectedModelInfo?.agentBackend
          ? "session"
          : selectedModelInfo?.provider === "anthropic"
            ? "anthropic"
            : "openai",
        t,
      ),
    [selectedModelInfo?.agentBackend, selectedModelInfo?.provider, status, t],
  );
  const thisTurnSavingsPercent = useMemo(
    () => lastTurnSavingsPercent(messages),
    [messages],
  );
  const reasoningText = currentConversationId
    ? (reasoningByConversation[currentConversationId] ?? "")
    : "";

  const anySendPending = runningConversationIds.size > 0;
  const selectedRunningTurnKey = runningTurnKeyForView(currentConversationId);
  const selectedTurnKey =
    selectedRunningTurnKey ?? conversationTurnKey(currentConversationId);
  const selectedTurnState =
    conversationTurnStates.get(selectedTurnKey);
  const selectedSendPending = selectedRunningTurnKey !== null;
  const selectedIsForegroundTurn = selectedRunningTurnKey !== null;
  const cancelAndRevertPending =
    selectedTurnState?.cancelAndRevertPending ?? false;
  const stopAndRevertAvailable =
    selectedTurnState?.stopAndRevertAvailable ?? false;
  const normalCancelRequested =
    selectedTurnState?.normalCancelRequested ?? false;
  // A handoff that a reload reattached holds this conversation: show its
  // real state (Stop, or stopping) instead of a Send that would be refused.
  const reattachedHere = currentConversationId === null
    ? undefined : reattachedHandoffState.get(currentConversationId);
  const composerSendPending = selectedSendPending || cancelAndRevertPending || Boolean(reattachedHere);
  const queueWait = visibleQueuedMessages.length === 0 || currentConversationId === null
    ? visibleQueuedMessages.some((item) => item.failedFirstSend) ? "first-failed" : null
    : queueWaitReason({
        firstMessageSent: (currentConversation?.messageCount ?? 0) > 0,
        held: heldQueueConversationIds.has(currentConversationId),
        routeHeld: readChatRouteHold(browserStorage(), currentConversationId),
        running: composerSendPending,
      });
  const composerQueueAvailable = !reattachedHere && !liveHandoffs.has(currentConversationId ?? "");
  const composerSteerAvailable =
    composerQueueAvailable &&
    currentConversationId !== null &&
    currentAgentSessionEntry?.session.mode === "gui" &&
    currentAgentSessionEntry.session.status === "running" &&
    currentAgentSessionEntry.session.agentKind !== "acp" &&
    currentAgentSessionEntry.session.agentKind !== "kimi";
  const turnStartedAt = selectedTurnState?.startedAt ?? null;
  const streaming =
    selectedSendPending || messages.some((message) => message.streaming);
  const hasAnyConversationMessages = conversations.some(
    (conversation) => conversation.messageCount > 0,
  );
  const firstAssistantReplyLanded = messages.some(
    (message) => message.role === "assistant" && !message.streaming,
  );
  const successfulAssistantReplyLanded = messages.some(
    (message) =>
      message.role === "assistant" &&
      !message.streaming &&
      !message.error &&
      message.content.trim().length > 0,
  );
  const appLooksFresh = resolveAppLooksFresh({
    initialDataLoaded,
    hasConversationMessages: hasAnyConversationMessages,
    hasAssistantReply: firstAssistantReplyLanded,
    replayOnboarding: ONBOARDING_REPLAY_ENABLED,
  });
  const showFirstRunCard = shouldShowFirstRunCard({
    preference: onboardingPreference,
    appIsFresh: appLooksFresh,
    phase: guidedTaskPhase,
    currentConversationId,
    messageCount: messages.length,
    noticeCount: notices.length,
    hasPendingApproval: pendingApproval !== null,
  });
  const composerConnections = useMemo(
    () =>
      connectGateConnections(connectGateLaneOptions, credentialProfiles),
    [connectGateLaneOptions, credentialProfiles],
  );
  const directApiModelsAvailable =
    composerConnections.openai || composerConnections.anthropic ||
    Boolean(status.auth && (
      "chatgpt" in status.auth || "apiKey" in status.auth || "anthropicApiKey" in status.auth
    ));
  const composerRunsInTerminal = currentConversation
    ? conversationUsesAgentSurface(currentConversation)
    : modeForComposerDraft(guidedTaskPhase === "prepared", draftAgentMode) === "agent";
  const composerVisibleModels = useMemo(
    () =>
      visibleComposerModels(models, {
        inTerminal: composerRunsInTerminal,
        agentBackend: currentConversation?.agentBackend ?? null,
        directApiModelsAvailable,
      }),
    [
      currentConversation?.agentBackend,
      composerRunsInTerminal,
      directApiModelsAvailable,
      models,
    ],
  );
  const anonymousUsagePreference = useAnonymousUsagePreference();
  const activeFirstRunVariant = firstRunVariant(
    status.auth,
    composerConnections,
  );
  const sidebarPlanProviderConnections = planProviderConnections(
    composerConnections,
    status.auth,
    status.anthropic,
  );
  useEffect(
    function recordFunnelEventsForStateChange() {
      // The lanes and the credential status load apart. Until both have
      // answered, no account counts as connected. `account_connected` thus
      // carries the facts of the full set of sign-ins, not of the first half.
      if (
        analyticsSignInsKnown({
          accountsResolved: connectGateAccountsResolved,
          auth: status.auth,
          statusError: status.error,
        })
      ) {
        analyticsSignInsKnownRef.current = true;
      }
      const signInsKnown = analyticsSignInsKnownRef.current;
      const nextState: AnalyticsState = {
        // ChatGPT OAuth and pasted API keys count as a connected account too.
        accountConnected:
          signInsKnown &&
          (Object.values(composerConnections).some(Boolean) ||
            hasProviderCredentials(status.auth, status.anthropic)),
        signIns: signInsKnown
          ? analyticsSignIns({
              connections: composerConnections,
              auth: status.auth,
              anthropic: status.anthropic,
            })
          : [],
        tokensSaved: todaySavings?.tokensSaved ?? 0,
        trialConfirmed: status.account?.entitlements?.trialConfirmed === true,
        paymentConfirmed: status.account?.entitlements?.paymentConfirmed === true,
        signedIn: status.account?.signedIn ?? false,
      };
      // `first_open` waits for consent "on" (ADR 0021). The native queue
      // drops events while the answer is unset, so the first state after
      // a yes records `first_open` again.
      const { events, state } = analyticsEventsWithConsent(
        anonymousUsagePreference.consent,
        analyticsPreviousStateRef.current,
        nextState,
      );
      analyticsPreviousStateRef.current = state;
      for (const event of events) {
        void recordAnalyticsEvent(
          event,
          undefined,
          analyticsEventProps(event, nextState),
        );
      }
    },
    [
      anonymousUsagePreference.consent,
      composerConnections,
      connectGateAccountsResolved,
      status.account?.entitlements?.trialConfirmed,
      status.account?.entitlements?.paymentConfirmed,
      status.account?.signedIn,
      status.anthropic,
      status.auth,
      status.error,
      todaySavings?.tokensSaved,
    ],
  );
  const guidedTaskPayoff = onboardingPayoff(
    guidedTaskRunMode === "terminal" ? null : thisTurnSavingsPercent,
    todaySavings?.tokensSaved ?? 0,
    todaySavings?.dollarsUsd ?? 0,
    formatMoney,
  );
  const onMessageStored = useEffectEvent(saveDraftAfterMessage);
  // The typed stop of a GUI agent turn (#126). A later turn of the same
  // conversation hides it. Only the agentChat Labs flag shows the card.
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void ipc.events
      .listen<ChatDeltaPayload>("chat_delta", (payload) => {
        if (disposed) return;
        // A turn writes its first output after storage has the message.
        if (payload.kind !== "conversation_updated") onMessageStored(payload.conversationId);
        if ((payload.kind === "done" || payload.kind === "error") &&
            reattachedHandoffs.current.has(payload.conversationId)) {
          // The event is not proof that the native claim has ended.
          handoffErrors.current.set(payload.conversationId, payload.kind === "error" ? payload.text ?? null : null);
        }
        // The send path repeats the error without a stop; that copy keeps
        // the card.
        if (payload.kind === "error") {
          const stop = parseTurnStop(payload.turnStop);
          if (stop) {
            const key = JSON.stringify([payload.conversationId, stop.agentSessionId, stop.turnId ?? null]);
            if (stop.turnId && seenStops.current.has(key)) return;
            if (stop.turnId) seenStops.current.add(key);
            usageLimitMemory.record(stop, walletStore.getSnapshot().state);
            turnStopsRef.current.set(payload.conversationId, stop);
            if (stop.reason === "usageLimit" && stop.agentKind === "claude") {
              const earlier = usageLimitStopsRef.current.get(payload.conversationId) ?? [];
              usageLimitStopsRef.current.set(payload.conversationId, [...earlier, stop]);
            }
            setTurnStops((current) => ({ ...current, [payload.conversationId]: stop }));
          }
        } else if (
          (payload.kind === "delta" && payload.nativeContextReset !== true) ||
          payload.kind === "done"
        ) {
          clearTurnStop(payload.conversationId);
        }
      })
      .then((cleanup) => {
        if (disposed) cleanup();
        else unlisten = cleanup;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  const currentTurnStop =
    featureFlags.agentChat && currentConversationId && !streaming && !reattachedHere
      ? (turnStops[currentConversationId] ?? null)
      : null;
  const currentTargets = currentTurnStop ? handoffTargets({
    stop: currentTurnStop, wallet: walletSnapshot.state, models,
    codexInstalled: probeForAgent(connectGateProbe, "codex")?.found,
    includeCodexStops: autoContinue.enabled,
    earlierStops: autoContinue.enabled ? [] : usageLimitStopsRef.current.get(currentConversationId!) ?? [],
  }) : null;
  const currentAutomaticTargets = currentTurnStop ? automaticTargets(currentTurnStop, walletSnapshot.state, models, usageLimitMemory) : [];
  const eligibleForOffer = Boolean(currentTurnStop && buildHandoffMessage(messages, currentTurnStop) &&
    mayOffer(currentTurnStop, autoContinue, currentAutomaticTargets));
  useEffect(() => {
    if (eligibleForOffer && !selectedSendPending && currentTurnStop && autoContinueSetting.claimOffer()) setOfferedStop(currentTurnStop);
  }, [eligibleForOffer, selectedSendPending, currentTurnStop]);
  const renewal = currentConversationId ? continued[currentConversationId] : undefined;
  useEffect(() => {
    const at = renewal?.origin.resetsAt;
    if (at === undefined || at <= Date.now()) return;
    const timer = setTimeout(() => setLimitClock(Date.now()), Math.min(at - Date.now() + 50, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [renewal, limitClock]);
  // A completed chat turn in any conversation is a first result (ADR 0018).
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    void ipc.events
      .listen<ChatDeltaPayload>("chat_delta", (payload) => {
        if (disposed || payload.kind !== "done") return;
        markFirstResult();
      })
      .then((cleanup) => {
        if (disposed) cleanup();
        else unlisten = cleanup;
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);
  const anonymousValueDelivered = valueDelivered({
    firstResultSeen,
    onboardingCompleted: onboardingPreference === "completed",
    tokensSaved: savingsTotals?.tokensSaved ?? 0,
  });
  const firstResultCelebration =
    (todaySavings?.tokensSaved ?? 0) > 0
      ? {
          amount:
            (todaySavings?.dollarsUsd ?? 0) > 0
              ? formatMoney(todaySavings?.dollarsUsd ?? 0)
              : null,
          recent: (todaySavings?.recentSavings ?? []).filter(
            (value) => value > 0,
          ),
        }
      : null;
  const trialEndSeconds =
    status.account?.signedIn &&
    status.account.entitlements?.paymentConfirmed !== true
      ? (status.account.entitlements?.trialEnd ?? null)
      : null;
  const trialGoal = useMemo(
    () =>
      trialEndSeconds === null
        ? null
        : trialGoalProgress({
            trialEndMs: trialEndSeconds * 1000,
            nowMs: gateNowMs,
            activeDayKeys: dailyTokenActivity
              .filter((day) => day.inputTokens > 0 || day.outputTokens > 0)
              .map((day) => day.date),
          }),
    [dailyTokenActivity, gateNowMs, trialEndSeconds],
  );
  // Halv Cloud access of this install (ADR 0021). The onboarding replay
  // behaves like a signed-out install.
  const halvCloudAccess = cloudAccess(
    ONBOARDING_REPLAY_ENABLED ? null : status.account,
  );
  // The status bar cards read the account outside the props tree.
  useEffect(() => {
    accountStatusStore.publish(
      ONBOARDING_REPLAY_ENABLED ? null : status.account,
    );
  }, [status.account]);
  // ADR 0023: every agent launch passes the task brief gate. A click or a
  // key press marks the next launch as one that the user started.
  // A launch that Rust starts, for example from the phone remote, has no
  // IPC gate. Rust then emits an event, and the gate shows the card.
  useEffect(() => {
    setAgentLaunchGate(briefSharingGate.beforeLaunch);
    const noteUserInput = () => briefSharingGate.noteUserInput();
    window.addEventListener("pointerdown", noteUserInput, true);
    window.addEventListener("keydown", noteUserInput, true);
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    void ipc.events
      .listen<void>(BRIEF_SHARING_NEEDED_EVENT, () => {
        void briefSharingGate.launchedWithoutAnswer();
      })
      .then((listener) => {
        if (disposed) listener();
        else unlisten = listener;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
      setAgentLaunchGate(null);
      window.removeEventListener("pointerdown", noteUserInput, true);
      window.removeEventListener("keydown", noteUserInput, true);
    };
  }, []);
  // The gate never asks a signed-out install or an account without Halv
  // Cloud. Until the account status loads, the access is unknown.
  const briefSharingAccessKnown =
    ONBOARDING_REPLAY_ENABLED || status.account !== null;
  useEffect(() => {
    briefSharingGate.setAccess(
      briefSharingAccessKnown ? { granted: halvCloudAccess.granted } : null,
    );
  }, [briefSharingAccessKnown, halvCloudAccess.granted]);
  // Missing or old entitlements never block local work (ADR 0021). Halv
  // refreshes them in the background until the sync succeeds.
  const accountNeedsSync = status.account
    ? gateDecision(status.account, gateNowMs) === "verify"
    : false;
  useEffect(() => {
    if (!accountNeedsSync) return;
    let cancelled = false;
    const refresh = () => {
      void ipc.auth
        .refreshEntitlements()
        .then((account) => {
          if (!cancelled) setStatus((current) => ({ ...current, account }));
        })
        .catch(() => undefined);
    };
    refresh();
    const interval = window.setInterval(refresh, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [accountNeedsSync]);
  function dismissCloudPitch() {
    writeCloudPitchDismissed();
    setCloudPitchDismissed(true);
  }
  const guidedTerminalConversationId = guidedTerminalConversationIdRef.current;
  const guidedTerminalStatus = guidedTerminalConversationId
    ? conversationTerminalStatus(
        sidebarTerminals,
        guidedTerminalConversationId,
      )
    : null;
  const guidedTaskVisible = currentConversationId === (
    guidedTaskRunMode === "terminal"
      ? guidedTerminalConversationId ?? guidedChatConversationIdRef.current
      : guidedChatConversationIdRef.current
  );
  const guidedTaskFailed = guidedTaskPhase === "waiting" && !streaming && Boolean(
    guidedTaskCancelled || chatError || guidedTerminalStatus === "failed" ||
    messages.some((message) => message.role === "assistant" && message.error)
  );
  const guidedTaskStatusVisible =
    guidedTaskVisible &&
    (guidedTaskPhase === "waiting" || guidedTaskPhase === "success");
  const welcomeScreenShown = shouldShowWelcomeScreen({
    welcomeSeen,
    connectionRequired: connectGateState === "required",
    replayOnboarding: ONBOARDING_REPLAY_ENABLED,
    hasSavedWalletAccounts: WALLET_PROVIDERS.some((provider) => walletSnapshot.state[provider].accounts.length > 0),
  });
  // An install without a consent answer sees one banner (ADR 0021). The
  // welcome screen and the first-task cards ask in their own place.
  const showConsentBanner = shouldShowConsentBanner({
    consent: anonymousUsagePreference.consent,
    welcomeScreenShown,
    firstTaskShown: showFirstRunCard || guidedTaskPhase === "prepared",
    shownOnEarlierLaunch: consentBannerShownOnEarlierLaunch,
  });
  // A version 1 "on" sees the notice of list version 2 on each launch until
  // the user answers (ADR 0022). It hides where the consent banner hides.
  const showConsentNotice = shouldShowConsentNotice({
    consent: anonymousUsagePreference.consent,
    asked: anonymousUsagePreference.asked,
    welcomeScreenShown,
    firstTaskShown: showFirstRunCard || guidedTaskPhase === "prepared",
  });
  // The pitch waits until the first-task card, the consent banner and the
  // consent notice close, so the chat column shows one card at a time. The
  // consent banner shows on one launch only, so the pitch can show on a
  // later launch. The notice closes when the user answers it.
  const showCloudPitch =
    workspaceView === "chat" &&
    !guidedTaskStatusVisible &&
    !showConsentBanner &&
    !showConsentNotice &&
    cloudPitchVisible({
      valueDelivered: anonymousValueDelivered,
      access: halvCloudAccess,
      dismissed: cloudPitchDismissed,
      shownOnEarlierLaunch: cloudPitchShownOnEarlierLaunch,
    });

  useEffect(() => {
    if ((guidedTaskPhase === "prepared" || guidedTaskPhase === "waiting") && status.sidecar?.state === "error") {
      void recordAnalyticsEvent("setup_failed", "engine");
    }
  }, [guidedTaskPhase, status.sidecar?.state]);

  useEffect(() => {
    if (!showCloudPitch) return;
    writeCloudPitchShown();
    void recordTrialPrompted("pitch");
  }, [showCloudPitch]);

  useEffect(() => {
    if (showConsentBanner) writeConsentBannerShown();
  }, [showConsentBanner]);

  useEffect(() => {
    if (welcomeScreenShown) setWelcomeShownThisLaunch(true);
    if (welcomeScreenShown || showFirstRunCard) writeCloudInfoSeen();
  }, [welcomeScreenShown, showFirstRunCard]);

  useEffect(() => {
    if (guidedTaskFailed) void recordAnalyticsEvent("first_task_failed", guidedTaskCancelled ? "cancelled" : "task");
  }, [guidedTaskFailed, guidedTaskCancelled]);

  useEffect(() => {
    if (
      composerVisibleModels.some(
        (model) =>
          model.id === selectedModelRef.current ||
          (model.agentBackend === "codex_session" &&
            model.agentSessionModel === selectedModelRef.current),
      )
    ) {
      return;
    }
    const currentDefaults = conversationDefaultsRef.current;
    const fallback = firstRunComposerModel(
      composerVisibleModels,
      hasExplicitDefaultModelRef.current ? currentDefaults.model : null,
      composerConnections,
      status.auth,
    );
    if (!fallback) return;
    const effort = fallback.reasoningEfforts.includes(currentDefaults.effort)
      ? currentDefaults.effort
      : fallback.defaultEffort;
    conversationDefaultsRef.current = {
      ...currentDefaults,
      model: fallback.id,
      effort,
    };
    setSelectedModel(fallback.id);
    setSelectedEffort(effort);
  }, [composerConnections, composerVisibleModels, status.auth]);

  useEffect(() => {
    if (
      guidedTaskRunMode === "terminal" ||
      guidedTaskPhase !== "waiting" ||
      guidedTaskCancelled || streaming ||
      !successfulAssistantReplyLanded ||
      currentConversationId !== guidedChatConversationIdRef.current
    ) {
      return;
    }
    setGuidedTaskPhase("success");
    void recordAnalyticsEvent("first_task_completed");
    setOnboardingPreference("completed");
    writeOnboardingPreference("completed");
  }, [currentConversationId, guidedTaskPhase, guidedTaskRunMode, guidedTaskCancelled, streaming, successfulAssistantReplyLanded]);

  useEffect(() => {
    if (guidedTerminalStatus === "running") {
      guidedTerminalSawActiveRef.current = true;
      return;
    }
    if (guidedTerminalStatus === "starting") return;
    if (
      guidedTaskRunMode !== "terminal" ||
      guidedTaskCancelled ||
      !guidedTerminalTurnCompleted(
        guidedTaskPhase,
        guidedTerminalSawActiveRef.current,
        guidedTerminalSawSustainedOutputRef.current,
        guidedTerminalStatus,
      )
    ) {
      return;
    }
    guidedTerminalTrackingArmedRef.current = false;
    setGuidedTaskPhase("success");
    void recordAnalyticsEvent("first_task_completed");
    setOnboardingPreference("completed");
    writeOnboardingPreference("completed");
  }, [guidedTaskPhase, guidedTaskRunMode, guidedTaskCancelled, guidedTerminalStatus]);

  useEffect(() => {
    setConnectGateState((current) =>
      nextConnectGateState(
        current,
        connectGateAccountsResolved &&
          credentialProfilesLoaded &&
          status.auth !== null &&
          status.anthropic !== null,
        connectGateLaneOptions,
        credentialProfiles,
        hasProviderCredentials(status.auth, status.anthropic),
        connectGateDismissed,
      ),
    );
  }, [
    connectGateAccountsResolved,
    connectGateDismissed,
    connectGateLaneOptions,
    credentialProfiles,
    credentialProfilesLoaded,
    status.anthropic,
    status.auth,
  ]);

  const accountStatus = status.account;

  if (!accountStatus) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-surface-base px-4 text-content-primary">
        <section className="rounded-lg border border-surface-border/30 bg-surface-panel px-5 py-4 shadow-xl shadow-[rgb(var(--shadow-color)/0.18)]">
          <p className="text-xs uppercase tracking-[0.22em] text-accent">
            {t("Halv")}
          </p>
          <p className="mt-2 text-sm text-content-secondary">
            {t("Checking account...")}
          </p>
          {status.error ? (
            <p className="mt-2 text-sm text-danger">{status.error}</p>
          ) : null}
        </section>
      </main>
    );
  }

  if (accountFlowOpen === "account") {
    return (
      <AccountGate
        authStatus={accountStatus}
        onBack={() => setAccountFlowOpen(null)}
        onStatusChange={handleAccountStatusChange}
      />
    );
  }

  // The plans page opens only on a click on "Plans". It always has a way
  // back (ADR 0021). No account state opens it alone.
  if (accountFlowOpen === "paywall") {
    return (
      <Paywall
        authStatus={accountStatus}
        onBack={() => setAccountFlowOpen(null)}
        onCheckoutOpened={handleTrialCheckoutOpened}
        onStatusChange={handleAccountStatusChange}
      />
    );
  }

  if (connectGateState === "resolving") {
    return (
      <main className="flex min-h-screen items-center justify-center bg-surface-base px-4 text-content-primary">
        <section className="rounded-lg border border-surface-border/30 bg-surface-panel px-5 py-4 shadow-xl shadow-[rgb(var(--shadow-color)/0.18)]">
          <p className="text-xs uppercase tracking-[0.22em] text-accent">
            {t("Halv")}
          </p>
          <p className="mt-2 text-sm text-content-secondary">
            {t("Checking account...")}
          </p>
          {status.error ? (
            <p className="mt-2 text-sm text-danger">{status.error}</p>
          ) : null}
        </section>
      </main>
    );
  }

  if (welcomeScreenShown) {
    return (
      <WelcomeScreen
        onGetStarted={() => {
          writeWelcomeSeen();
          setWelcomeSeen(true);
        }}
        onSkip={() => {
          // A snooze for this launch. The guide returns while the app is
          // still fresh, so the user still declares a first task.
          writeWelcomeSeen();
          setWelcomeSeen(true);
          setOnboardingPreference("dismissed");
        }}
      />
    );
  }

  if (
    connectGateState === "required" ||
    connectGateState === "optional"
  ) {
    return (
      <ConnectGate
        anthropic={status.anthropic}
        auth={status.auth}
        credentialProfiles={credentialProfiles}
        gateState={connectGateState}
        laneOptions={connectGateLaneOptions}
        onAddGrokApiKey={addGrokApiKey}
        onAddZaiApiKey={addZaiApiKey}
        onConnectionsChanged={refreshConnectGateAndModels}
        onTerminalSessionsChanged={refreshTerminalSessionsAfterLogin}
        onContinue={() => {
          if (onboardingPreference === "available" && !hasAnyConversationMessages) {
            const model = firstRunComposerModel(models, null, composerConnections, status.auth);
            if (model) {
              setSelectedModel(model.id);
              setSelectedEffort(model.defaultEffort);
              conversationDefaultsRef.current = {
                ...conversationDefaultsRef.current,
                model: model.id,
                effort: model.defaultEffort,
              };
            }
          }
          if (connectGateState === "optional") {
            try {
              window.localStorage.setItem(
                CONNECT_GATE_DISMISSED_STORAGE_KEY,
                "1",
              );
            } catch {
              // The current launch still keeps the gate dismissed.
            }
            setConnectGateDismissed(true);
          }
          setConnectGateState("passed");
        }}
        onLoginChatGpt={connectChatGpt}
        onSetAnthropicApiKey={setAnthropicApiKey}
        onSetOpenAiApiKey={setOpenAiApiKey}
        probe={connectGateProbe}
        shortcutOverrides={shortcutOverrides}
        sidecar={status.sidecar}
        statusError={status.error}
      />
    );
  }

  const denseChat = workspaceView === "chat" && !showProTerminalSurface && !launcherShown &&
    !projectLauncherShown &&
    (navigation.kind === "loose" || (!featureFlags.workspaceTabs &&
      (!featureFlags.projectTree || currentConversation?.mode === "chat")));
  const denseWorkspaceChat = featureFlags.workspaceTabs && navigation.kind !== "loose" &&
    workspaceView === "chat" && !showProTerminalSurface && !launcherShown &&
    !showFirstRunCard && guidedTaskPhase !== "prepared";
  const chatCanCompose = (denseChat || denseWorkspaceChat) && !showFirstRunCard && guidedTaskPhase !== "prepared";
  const chatBranch = composerProject && chatBranchStatus?.projectId === composerProject.id &&
    chatBranchStatus.workspaceId === selectedWorkspaceId ? chatBranchStatus.branch : null;
  const conversationSavedUsd = (denseChat || denseWorkspaceChat) && currentConversationId !== null
    ? messages.reduce((total, message) => total + (message.conversationId === currentConversationId ? measuredTurnDollars(message) ?? 0 : 0), 0)
    : 0;
  const chatSavedAmount = conversationSavedUsd > 0 ? formatMoney(conversationSavedUsd) : null;
  const chatProvider = currentConversation?.agentBackend === "claude_session" ? "claude"
    : currentConversation?.agentBackend === "codex_session" ? "codex" : null;
  // A saved chat can keep a different account from the current Wallet selection.
  const chatAccountId = currentConversation?.subscriptionAccountId ??
    (chatProvider && currentConversationId ? conversationAccountOverride(
      conversationAccountOverridesRef.current,
      currentConversationId,
      currentConversation?.agentBackend,
    ) : null) ??
    (currentAgentSessionEntry?.session.agentKind === chatProvider ? currentAgentSessionEntry?.session.accountId : null);
  const chatAccountState = chatProvider ? walletSnapshot.state[chatProvider] : null;
  const chatAccountEmail = chatAccountState && chatAccountId
    ? chatAccountId === SYSTEM_ACCOUNT_ID ? chatAccountState.systemDefault.email
      : chatAccountState.accounts.find((account) => account.id === chatAccountId)?.email
    : null;

  const chatTrail = (
    <div aria-label={t("Conversation")} className="chat-console-trail">
      <button
        aria-controls={projectSwitcherOpen ? "halv-project-switcher" : undefined}
        aria-expanded={projectSwitcherOpen}
        aria-haspopup="dialog"
        onClick={() => { setSidebarCollapsed(false); setProjectSwitcherOpen(true); }}
        title={composerProject?.name ?? t("Choose project")}
        type="button"
      >
        {composerProject?.name ?? t("No project")}
      </button>
      {chatBranch ? <><span aria-hidden>›</span><code title={chatBranch}>{chatBranch}</code></> : null}
      <span aria-hidden>›</span>
      <strong title={currentConversationDisplayTitle ?? undefined}>{currentConversationDisplayTitle ?? t("New chat")}</strong>
    </div>
  );
  const chatSavings = chatSavedAmount ? (
    <div className="chat-console-savings" data-conversation-savings>
      <span className="chat-console-savings-full">{t("≈ {amount} saved in this conversation", { amount: chatSavedAmount })}</span>
      <span className="chat-console-savings-short">{t("≈ {amount} saved", { amount: chatSavedAmount })}</span>
      <span className="chat-turn-measured">{t("measured")}</span>
    </div>
  ) : null;

  return (
    <main
      className="flex h-screen flex-col overflow-hidden bg-surface-base text-content-primary"
      data-workspace-tabs={
        featureFlags.workspaceTabs ? (tabsReady ? "ready" : "loading") : undefined
      }
    >
      <div
        className="flex h-9 w-full flex-none items-center border-b border-surface-border/25 bg-surface-sunken px-3"
        data-tauri-drag-region
      >
        <div className="w-20 flex-none pointer-events-none" />
        <div className="pointer-events-none text-xs font-semibold text-content-secondary">
          {t("Halv")}
        </div>
      </div>

      {chatCanCompose ? (
        <button className="chat-console-skip" onClick={(event) => {
          const context = event.currentTarget.closest("main")?.querySelector<HTMLButtonElement>(".chat-composer__project");
          if (context) context.focus();
          else setComposerFocusSignal((signal) => signal + 1);
        }} type="button">
          {t("Skip to composer")}
        </button>
      ) : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {!sidebarCollapsed ? (
          <div
            aria-hidden="true"
            className="absolute inset-0 z-local-menu bg-black/35 backdrop-blur-[1px] md:hidden"
            onClick={() => setSidebarCollapsed(true)}
          />
        ) : null}
        <ThreadSidebar
          paneRegion={paneKeyboardNav}
          projectTree={sidebarProjectTree}
          workspaceMode={!denseChat && (showProTerminalSurface || navigation.kind === "workspace")}
          dotOpen={dotOpen}
          showDot={showDotShortcut}
          queueDock={
            <AttentionQueueDock
              nextShortcut={chordHint(NEXT_IN_QUEUE_SHORTCUT)}
              onMarkAllRead={markAllQueueRowsRead}
              onMarkRead={markQueueRowRead}
              onOpen={openQueueItem}
              rows={attentionQueueRows}
            />
          }
          shortcutHints={{
            newChat: chordHint("task.new"),
            search: chordHint("task.search"),
          }}
          onOpenDot={() => setDotOpen(true)}
          collapsed={sidebarCollapsed}
          conversations={conversations}
          currentConversationId={dotOpen ? null : currentConversationId}
          projectSwitcherOpen={projectSwitcherOpen}
          runningConversationIds={runningConversationIds}
          terminals={sidebarListTerminals}
          unviewedConversationIds={unviewedConversationIds}
          searchFocusSignal={searchFocusSignal}
          projects={projects}
          onDeleteConversation={(conversationId) =>
            void handleDeleteConversation(conversationId)
          }
          onExportConversation={(conversationId, format) =>
            void handleExportConversation(conversationId, format)
          }
          onRenameConversation={(conversationId, title) =>
            void ipc.storage.setConversationTitle({
              conversationId,
              title,
            })
              .then((summary) => {
                upsertConversationSummary(summary);
                return loadConversations();
              })
              .catch((error) => setChatError(errorMessage(error)))
          }
          onSetConversationPinned={(conversationId, pinned) =>
            void handleSetConversationPinned(conversationId, pinned)
          }
          onUnarchiveConversation={(conversationId) =>
            void handleUnarchiveConversation(conversationId)
          }
          onAddFolder={openAddFolderModal}
          onNewProject={() => void startNewProject()}
          onCloneGithub={openCloneGithubModal}
          onLoadConversation={(conversationId) => {
            setDotOpen(false);
            void openConversation(conversationId);
            if (window.matchMedia("(max-width: 767px)").matches) {
              setSidebarCollapsed(true);
            }
          }}
          onFocusTerminal={(sessionId) => {
            if (isPanelLoginTerminal(sessionId)) return;
            setDotOpen(false);
            const entry = agentSessionsState.entries.find(
              (candidate) => candidate.session.id === sessionId,
            );
            if (entry?.session.conversationId) {
              void openConversation(entry.session.conversationId);
            } else if (entry) {
              agentSessionStore.select(sessionId);
              setAgentSessionsOpen(true);
            } else {
              setTerminalFocusSessionId(sessionId);
              setTerminalOpen(true);
            }
            if (window.matchMedia("(max-width: 767px)").matches) {
              setSidebarCollapsed(true);
            }
          }}
          onRenameTerminal={(sessionId, title) => {
            const entry = agentSessionsState.entries.find(
              (candidate) => candidate.session.id === sessionId,
            );
            const rename = entry
              ? agentSessionStore.rename(sessionId, title)
              : ipc.terminal.rename({
                  sessionId,
                  title,
                });
            void rename
              .then(() => refreshTerminalSessions())
              .catch((error) => setChatError(errorMessage(error)));
          }}
          onOpenShellInTab={
            shellTabsOn ? (sessionId) => void openShellInTab(sessionId) : null
          }
          onNewConversation={() => {
            startNewConversation();
            if (window.matchMedia("(max-width: 767px)").matches) {
              setSidebarCollapsed(true);
            }
          }}
          onOpenSettings={() => {
            setSettingsOpen(true);
            if (window.matchMedia("(max-width: 767px)").matches) {
              setSidebarCollapsed(true);
            }
          }}
          onProjectSwitcherOpenChange={(open) => {
            setProjectSwitcherOpen(open);
            if (!open) {
              firstRunProjectPickPendingRef.current = false;
            }
          }}
          onRemoveProject={(projectId) => void handleRemoveProject(projectId)}
          onSelectProject={(projectId) => {
            void handleSelectProject(projectId);
            if (window.matchMedia("(max-width: 767px)").matches) {
              setSidebarCollapsed(true);
            }
          }}
          onToggleCollapsed={() => setSidebarCollapsed((current) => !current)}
          selectedProjectId={
            currentConversation ? (currentConversation.projectId ?? null) : selectedProjectId
          }
        />

        {savingsDrawerOpen ? (
          <div
            className="fixed inset-x-0 bottom-[max(1.5rem,24px)] top-9 z-overlay bg-black/25"
            onClick={() => setSavingsDrawerOpen(false)}
          >
            <aside
              aria-labelledby="savings-drawer-title"
              aria-modal="true"
              className="ml-auto flex h-full w-[480px] max-w-full flex-col border-l border-surface-border/25 bg-surface-panel shadow-2xl shadow-black/20"
              id="savings-drawer"
              onClick={(event) => event.stopPropagation()}
              role="dialog"
            >
              <header className="flex items-start gap-3 border-b border-surface-border/25 p-4">
                <div className="min-w-0 flex-1">
                  <h2
                    className="text-sm font-semibold text-content-primary"
                    id="savings-drawer-title"
                  >
                    {t("Savings")}
                  </h2>
                  <p className="mt-0.5 text-xs text-content-muted">
                    {t("Measured at the local proxy · updates live")}
                  </p>
                </div>
                <button
                  aria-label={t("Close savings")}
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-content-muted hover:bg-surface-raised hover:text-content-primary"
                  onClick={() => setSavingsDrawerOpen(false)}
                  type="button"
                >
                  ×
                </button>
              </header>
              <div className="min-h-0 flex-1 overflow-y-auto p-4">
                <SavingsPanel
                  account={status.account}
                  apiKeyConnected={Boolean(
                    status.auth && "apiKey" in status.auth,
                  )}
                  dailyTokenActivity={dailyTokenActivity}
                  planProviderConnections={sidebarPlanProviderConnections}
                  onSignIn={() => setAccountFlowOpen("account")}
                  stats={status.sidecarStats}
                  routing={routingSavingsFromTotals(weeklySavings?.routing)}
                  totals={savingsTotals}
                  variant="drawer"
                  weeklyDollarsUsd={weeklySavings?.dollarsUsd ?? null}
                  weeklyRecentDollars={weeklySavings?.recentDollars ?? null}
                  weeklyTokensSaved={weeklySavings?.tokensSaved ?? null}
                />
              </div>
            </aside>
          </div>
        ) : null}

        <section className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {dotOpen && <DotPanel suspended={settingsOpen || commandPaletteOpen || savingsDrawerOpen || keyboardShortcutsOpen || extensionsOpen || localEnvironmentsOpen || automationsOpen || projectSwitcherOpen || projectModal !== null || trustPrompt !== null || accountFlowOpen !== null} />}
        <header
          aria-label={paneKeyboardNav ? t("Tab bar") : undefined}
          className="z-local-actions flex-none border-b border-surface-border/20 bg-surface-glass/90 px-3 py-2.5 backdrop-blur-xl"
          data-app-header
          data-pane-region={paneKeyboardNav ? "tabs" : undefined}
          role={paneKeyboardNav ? "region" : undefined}
          data-chat-console={denseChat ? "" : undefined}
        >
          <div className="flex min-h-9 items-center gap-1.5">
            <button
              aria-label={
                sidebarCollapsed
                  ? t("Open conversation history")
                  : t("Close conversation history")
              }
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-surface-border/25 text-content-muted transition-colors hover:bg-surface-raised hover:text-content-primary md:hidden"
              onClick={() => setSidebarCollapsed((current) => !current)}
              title={t("Conversation history")}
              type="button"
            >
              <span aria-hidden>☰</span>
            </button>
            {featureFlags.workspaceTabs && navigation.kind !== "loose" ? (
              // The strip replaces the title. It keeps its row in every
              // state, so a tab switch never moves the header.
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {projectTreeHidden && composerProject ? (
                  <WorkspaceSwitcher
                    baseRefs={workspaceBaseRefs}
                    busy={workspaceBusy}
                    conversationBound={false}
                    environments={localEnvironments}
                    error={workspaceError}
                    onCreate={() => void handleCreateWorktree()}
                    onConfigureEnvironments={() => void openLocalEnvironments()}
                    onOpenChange={handleWorkspaceSwitcherOpenChange}
                    onPin={(workspace, pinned) =>
                      void handlePinWorkspace(workspace, pinned)
                    }
                    onRemove={(workspace) => void handleRemoveWorkspace(workspace)}
                    onSelect={selectWorkspace}
                    onSelectBaseRef={setSelectedWorktreeBaseRef}
                    onSelectEnvironment={selectLocalEnvironment}
                    selectedEnvironmentConfigPath={selectedEnvironmentConfigPath}
                    selectedBaseRef={selectedWorktreeBaseRef}
                    selectedWorkspaceId={selectedWorkspaceId}
                    workspaces={workspaces}
                  />
                ) : null}
                {strip ? (
                  <WorkspaceTabStrip
                    activeKey={stripDraft ? null : visibleTabKey}
                    agentLabel={tabAgentLabel}
                    draft={stripDraft && !launcherShown}
                    draftTitle={textDraft ? t("Text conversation") : undefined}
                    onActivate={(key) => activateWorkspaceTab(key as TabKey)}
                    onClose={(key) => void closeWorkspaceTab(key as TabKey)}
                    onMove={(key, beforeKey) => {
                      // The strip can hide rows, so the index counts every
                      // tab of the workspace.
                      const view = visibleStrip();
                      if (!view) return;
                      workspaceTabsStore.move(
                        key as TabKey,
                        moveIndexBefore(view.keys, key, beforeKey),
                      );
                    }}
                    onCloseDraft={() => {
                      const view = visibleStrip();
                      const nav = navigationRef.current;
                      if (view && view.keys.length > 0 && view.activeKey) {
                        activateWorkspaceTab(view.activeKey);
                      } else if (nav.kind === "workspace") {
                        // An empty strip goes back to the launcher
                        // (ADR 0020, #759).
                        switchComposerDraft(null);
                        navigate(workspaceNavigation(nav.workspaceId));
                        focusVisibleTab();
                      }
                    }}
                    onPlusAgent={(kind) => void startAgentTab(kind as AgentKind)}
                    onPlusAgentSettings={() => openConnectionsSettings(null)}
                    onPlusAgentSignIn={(kind) => {
                      const target = reconnectTargetForAgent(walletSnapshot.state, kind);
                      if (target) openConnectionsSettings(target.provider, target.account);
                    }}
                    onPlusTextConversation={startTextConversation}
                    onPlusNewTerminal={shellTabsOn ? () => void openShellTab() : undefined}
                    onPlusReopen={reopenClosedTab}
                    onRename={(key, title) => renameWorkspaceTab(key as TabKey, title)}
                    renameRequest={tabRenameRequest}
                    menuShortcuts={tabMenuShortcuts}
                    onTabMenu={(key, action) =>
                      handleTabMenu(
                        key as TabKey,
                        action,
                        stripTabs.map((tab) => tab.key as TabKey),
                      )
                    }
                    plusItems={stripPlusItems}
                    tabs={stripTabs}
                    trailing={
                      shellTabsOn && localEnvironmentActions.length > 0 ? (
                        // Orca's Quick Commands, at the right end of the
                        // strip (ADR 0020): a local environment action runs
                        // in a new shell tab. Without an action, the button
                        // does not show.
                        <WorkspaceRunButton
                          actions={localEnvironmentActions}
                          busy={environmentActionBusy}
                          onConfigure={() => void openLocalEnvironments()}
                          onRun={(index) => void runLocalEnvironmentAction(index)}
                        />
                      ) : null
                    }
                    workspaceLabel={stripWorkspaceLabel}
                  />
                ) : (
                  <div className="workspace-tab-strip" />
                )}
                <RecentTabSwitcher
                  binding={shortcutForAction("workspace.recent_tab", shortcutOverrides)}
                  enabled={Boolean(strip) && !tabKeysBlocked}
                  isAssigned={(event) =>
                    shortcutIsAssigned(
                      event,
                      shortcutOverrides,
                      undefined,
                      shortcutDefinitionsForFlags(featureFlags),
                    )
                  }
                  items={recentTabItems}
                  onCommit={(key) => activateWorkspaceTab(key as TabKey)}
                />
              </div>
            ) : denseChat ? (
              chatTrail
            ) : currentConversation ? (
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <p className="truncate text-sm font-semibold text-content-primary">
                  {currentConversationDisplayTitle}
                </p>
                {resolvedAgentModel &&
                !conversationUsesAgentSurface(currentConversation) ? (
                  // Terminal conversations can run several agents at once;
                  // a single model chip in the header is wrong more often
                  // than right.
                  <span className="hidden shrink-0 font-mono text-meta text-content-muted lg:inline">
                    {resolvedAgentModel}
                  </span>
                ) : null}
                {currentConversation.goal ? (
                  <button
                    aria-label={t("Clear pinned goal")}
                    className="shrink-0 rounded-full bg-accent/10 px-2.5 py-1 font-mono text-meta text-accent transition-colors hover:bg-accent/15"
                    onClick={() => void handleSetConversationGoal(null)}
                    title={t("{goal} - click to clear", {
                      goal: currentConversation.goal,
                    })}
                    type="button"
                  >
                    {t("/goal pinned")}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="min-w-0 flex-1">
                {composerProject ? (
                  <WorkspaceSwitcher
                    baseRefs={workspaceBaseRefs}
                    busy={workspaceBusy}
                    conversationBound={false}
                    environments={localEnvironments}
                    error={workspaceError}
                    onCreate={() => void handleCreateWorktree()}
                    onConfigureEnvironments={() => void openLocalEnvironments()}
                    onOpenChange={handleWorkspaceSwitcherOpenChange}
                    onPin={(workspace, pinned) =>
                      void handlePinWorkspace(workspace, pinned)
                    }
                    onRemove={(workspace) => void handleRemoveWorkspace(workspace)}
                    onSelect={selectWorkspace}
                    onSelectBaseRef={setSelectedWorktreeBaseRef}
                    onSelectEnvironment={selectLocalEnvironment}
                    selectedEnvironmentConfigPath={selectedEnvironmentConfigPath}
                    selectedBaseRef={selectedWorktreeBaseRef}
                    selectedWorkspaceId={selectedWorkspaceId}
                    workspaces={workspaces}
                  />
                ) : (
                  <BranchStatusChip status={branchStatus} />
                )}
              </div>
            )}

            {denseChat ? chatSavings : null}

            {featureFlags.workspaceTabs && !denseChat ? (
              // The visible agent tab shows its savings meter here. A tab
              // body has no header of its own (Orca). The slot keeps a fixed
              // width while the strip has an agent tab, so a tab switch
              // never resizes the tabs.
              <div
                className="workspace-header-meter"
                data-reserved={stripTabs.some(
                  (tab) => tab.identity !== null && tab.identity !== "chat",
                )}
                ref={setHeaderMeterSlot}
              />
            ) : null}

            {featureFlags.workspaceTabs ? (
              // The panel toggle keeps its place in every tab, so the header
              // never shifts. The diff rail belongs to a conversation.
              <button
                aria-label={
                  diffRailState.ui.open ? t("Close diff rail") : t("Review changes")
                }
                aria-pressed={diffRailState.ui.open}
                className="workspace-panel-toggle"
                disabled={!currentConversation}
                onClick={() => {
                  if (diffRailState.ui.open) toggleDiffRail();
                  else openDiffRail(true);
                }}
                title={diffRailState.ui.open ? t("Close diff rail") : t("Review changes")}
                type="button"
              >
                <svg aria-hidden fill="none" height="14" stroke="currentColor" strokeWidth="1.6" viewBox="0 0 16 16" width="14">
                  <rect height="12" rx="2" width="13" x="1.5" y="2" />
                  <path d="M10 2v12" />
                </svg>
              </button>
            ) : null}

            {!denseChat && !featureFlags.workspaceTabs && currentConversation && composerProject ? (
              <WorkspaceSwitcher
                baseRefs={workspaceBaseRefs}
                busy={workspaceBusy}
                conversationBound
                environments={localEnvironments}
                error={workspaceError}
                onCreate={() => void handleCreateWorktree()}
                onConfigureEnvironments={() => void openLocalEnvironments()}
                onOpenChange={handleWorkspaceSwitcherOpenChange}
                onPin={(workspace, pinned) =>
                  void handlePinWorkspace(workspace, pinned)
                }
                onRemove={(workspace) => void handleRemoveWorkspace(workspace)}
                onSelect={selectWorkspace}
                onSelectBaseRef={setSelectedWorktreeBaseRef}
                onSelectEnvironment={selectLocalEnvironment}
                selectedEnvironmentConfigPath={selectedEnvironmentConfigPath}
                selectedBaseRef={selectedWorktreeBaseRef}
                selectedWorkspaceId={selectedWorkspaceId}
                workspaces={workspaces}
              />
            ) : null}

            <MobileHeaderButton />

            {/* Issue #128, direction A: a compact Command menu button, so
                the tabs keep their room. The name stays "Commands". */}
            <button
              aria-label={t("Commands")}
              className="workspace-command-button hidden shrink-0 sm:flex"
              onClick={() => setCommandPaletteOpen(true)}
              title={`${t("Open command palette")} · ⌘K`}
              type="button"
            >
              {denseChat ? <span>{t("Commands")}</span> : null}
              <kbd aria-hidden>⌘K</kbd>
            </button>

            <details className="group/header-menu relative" ref={headerMenuRef}>
              <summary
                aria-label={t("Workspace and application menu")}
                className="relative flex h-9 w-9 cursor-pointer list-none items-center justify-center rounded-lg border border-surface-border/25 text-content-muted transition-colors hover:bg-surface-raised hover:text-content-primary"
                title={t("Workspace and application menu")}
              >
                <span aria-hidden className="text-base leading-none">{"•••"}</span>
                {automationUnreadCount > 0 ? (
                  <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 font-mono text-meta text-accent-contrast">
                    {automationUnreadCount}
                  </span>
                ) : null}
              </summary>
              <div className="absolute right-0 top-[calc(100%+0.5rem)] z-overlay max-h-[70vh] w-64 overflow-y-auto rounded-xl border border-surface-border/30 bg-surface-glass/95 p-1.5 shadow-xl shadow-[rgb(var(--shadow-color)/0.18)] backdrop-blur-xl">
                <div className="px-2.5 pb-1.5 pt-1 text-meta uppercase tracking-[0.16em] text-content-muted">
                  {denseChat ? t("Conversation") : t("Workspace")}
                </div>
                {denseChat ? (
                  <div className="chat-console-menu-meta">
                    {chatProvider && chatAccountEmail ? (
                      <p data-conversation-account={chatProvider}>
                        {walletProviderName(chatProvider)} · {chatAccountEmail}
                      </p>
                    ) : null}
                    {currentConversation?.goal ? (
                      <button className="sidebar-control" onClick={() => void handleSetConversationGoal(null)} type="button">
                        {t("Clear pinned goal")}
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {denseWorkspaceChat && chatProvider && chatAccountEmail ? (
                  <p className="chat-console-menu-meta" data-conversation-account={chatProvider}>
                    {walletProviderName(chatProvider)} · {chatAccountEmail}
                  </p>
                ) : null}
                {(denseChat || denseWorkspaceChat) && terminalBackend &&
                !currentConversation?.draftOnly ? (
                  <button
                    className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                    data-continue-in-terminal
                    onClick={(event) => {
                      closeParentDetails(event.currentTarget);
                      void continueInTerminal();
                    }}
                    title={
                      agentTerminalMode(agentTerminalApp, probeForGhostty(connectGateProbe)) ===
                      "terminal_ghostty"
                        ? t("Opens in Ghostty")
                        : t("Opens in the built-in terminal")
                    }
                    type="button"
                  >
                    {t("Continue in terminal")}
                  </button>
                ) : null}
                {denseChat && !featureFlags.workspaceTabs && composerProject ? (
              <WorkspaceSwitcher
                baseRefs={workspaceBaseRefs}
                busy={workspaceBusy}
                conversationBound={Boolean(currentConversation)}
                environments={localEnvironments}
                error={workspaceError}
                onCreate={() => void handleCreateWorktree()}
                onConfigureEnvironments={() => void openLocalEnvironments()}
                onOpenChange={handleWorkspaceSwitcherOpenChange}
                onPin={(workspace, pinned) =>
                  void handlePinWorkspace(workspace, pinned)
                }
                onRemove={(workspace) => void handleRemoveWorkspace(workspace)}
                onSelect={selectWorkspace}
                onSelectBaseRef={setSelectedWorktreeBaseRef}
                onSelectEnvironment={selectLocalEnvironment}
                selectedEnvironmentConfigPath={selectedEnvironmentConfigPath}
                selectedBaseRef={selectedWorktreeBaseRef}
                selectedWorkspaceId={selectedWorkspaceId}
                workspaces={workspaces}
              />
                ) : null}
                <button
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    setWorkspaceView((current) =>
                      current === "browser" ? "chat" : "browser",
                    );
                  }}
                  type="button"
                >
                  <span>
                    {workspaceView === "browser"
                      ? t("Return to chat")
                      : t("Browser")}
                  </span>
                  <span className="font-mono text-meta text-content-muted">⌘⇧B</span>
                </button>
                <button
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    setTerminalOpen((current) => !current);
                  }}
                  type="button"
                >
                  <span>
                    {terminalOpen ? t("Close terminal") : t("Terminal")}
                  </span>
                  <span className="font-mono text-meta text-content-muted">⌘J</span>
                </button>
                <button
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    if (diffRailState.ui.open) {
                      toggleDiffRail();
                    } else {
                      openDiffRail(true);
                    }
                  }}
                  type="button"
                >
                  <span>
                    {diffRailState.ui.open
                      ? t("Close diff rail")
                      : t("Review changes")}
                  </span>
                  {diffRailState.ui.open ? <span aria-hidden>✓</span> : null}
                </button>

                {currentConversation && composerProject && selectedWorkspace ? (
                  <button
                    className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-45"
                    disabled={workspaceBusy || selectedSendPending}
                    onClick={(event) => {
                      closeParentDetails(event.currentTarget);
                      void handleWorkspaceHandoff(
                        selectedWorkspace.kind === "worktree" ? "local" : "worktree",
                      );
                    }}
                    type="button"
                  >
                    {workspaceBusy
                      ? t("Handing off…")
                      : selectedWorkspace.kind === "worktree"
                        ? t("Hand off to Local")
                        : t("Hand off to Worktree")}
                  </button>
                ) : null}

                {currentConversation &&
                selectedWorkspace?.kind === "worktree" &&
                !selectedWorkspace.currentBranch ? (
                  <button
                    className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-45"
                    disabled={workspaceBusy || selectedSendPending}
                    onClick={(event) => {
                      closeParentDetails(event.currentTarget);
                      void handleCreateWorkspaceBranch();
                    }}
                    type="button"
                  >
                    {t("Create branch here")}
                  </button>
                ) : null}

                {localEnvironmentActions.length === 0 && composerProject ? (
                  // The Run button shows only with an action (ADR 0020). The
                  // settings stay one click away here.
                  <button
                    className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                    onClick={(event) => {
                      closeMenuForPanel(event.currentTarget);
                      void openLocalEnvironments();
                    }}
                    type="button"
                  >
                    {t("Set up local environment…")}
                  </button>
                ) : null}

                {localEnvironmentActions.map(({ action, index }) => (
                  <button
                    aria-label={t("Run local environment action {name}", {
                      name: action.name,
                    })}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-45"
                    disabled={environmentActionBusy || !composerProject}
                    key={`${activeEnvironmentConfigPath}-${index}-${action.name}`}
                    onClick={(event) => {
                      closeParentDetails(event.currentTarget);
                      void runLocalEnvironmentAction(index);
                    }}
                    title={`${action.name}: ${action.command}`}
                    type="button"
                  >
                    <span aria-hidden>
                      {action.icon === "run"
                        ? "▶"
                        : action.icon === "debug"
                          ? "◆"
                          : action.icon === "test"
                            ? "✓"
                            : "⌘"}
                    </span>
                    <span className="truncate">{action.name}</span>
                  </button>
                ))}

                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm font-medium text-accent hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-45"
                  disabled={
                    !composerProject ||
                    prBusy ||
                    (selectedWorkspace?.kind === "worktree" &&
                      !selectedWorkspace.currentBranch)
                  }
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    void handleCreateDraftPr();
                  }}
                  title={
                    selectedWorkspace?.kind === "worktree" &&
                      !selectedWorkspace.currentBranch
                      ? t("Create a branch here before opening a pull request")
                      : t("Create a draft pull request")
                  }
                  type="button"
                >
                  {prBusy
                    ? t("Creating draft PR…")
                    : t("Create draft pull request")}
                </button>

                <div className="my-1 h-px bg-surface-border/20" />
                <div className="px-2.5 pb-1.5 pt-1 text-meta uppercase tracking-[0.16em] text-content-muted">
                  {t("Application")}
                </div>
                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    setAutomationsOpen(true);
                  }}
                  type="button"
                >
                  <span className="flex items-center justify-between gap-3">
                    <span>{t("Automations")}</span>
                    {automationUnreadCount > 0 ? (
                      <span className="rounded-full bg-accent px-1.5 py-0.5 font-mono text-meta text-accent-contrast">
                        {automationUnreadCount}
                      </span>
                    ) : null}
                  </span>
                </button>
                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeMenuForPanel(event.currentTarget);
                    setAgentSessionsOpen(true);
                  }}
                  type="button"
                >
                  {t("Agent sessions")}
                </button>
                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    setExtensionsOpen(true);
                  }}
                  type="button"
                >
                  {t("Extensions")}
                </button>
                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-45"
                  disabled={!composerProject}
                  onClick={(event) => {
                    closeMenuForPanel(event.currentTarget);
                    void openLocalEnvironments();
                  }}
                  type="button"
                >
                  {t("Local environments")}
                </button>
                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-45"
                  disabled={!composerProject}
                  onClick={(event) => {
                    closeMenuForPanel(event.currentTarget);
                    openImportSessions();
                  }}
                  type="button"
                >
                  {t("Import sessions…")}
                </button>
                {featureFlags.mobileRemote ? (
                  <button
                    className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                    onClick={(event) => {
                      closeParentDetails(event.currentTarget);
                      mobileConnectStore.open();
                    }}
                    type="button"
                  >
                    {t("Connect phone…")}
                  </button>
                ) : null}
                <button
                  className="block w-full rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    headerMenuRef.current?.querySelector("summary")?.focus();
                    setSettingsOpen(true);
                  }}
                  type="button"
                >
                  {t("Settings")}
                </button>
                <button
                  className="flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm text-content-secondary hover:bg-surface-raised hover:text-content-primary sm:hidden"
                  onClick={(event) => {
                    closeParentDetails(event.currentTarget);
                    setCommandPaletteOpen(true);
                  }}
                  type="button"
                >
                  <span>{t("All commands")}</span>
                  <span className="font-mono text-meta text-content-muted">⌘K</span>
                </button>
              </div>
            </details>
          </div>

          {status.error ? (
            <div className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
              {t("IPC error: {error}", { error: status.error })}
            </div>
          ) : null}

          {projectError && !projectModal ? (
            <div className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
              {t("Project error: {error}", { error: projectError })}
            </div>
          ) : null}

          {prMessage ? (
            <div className="mt-3 rounded-md border border-surface-border/30 bg-surface-raised/65 px-3 py-2 text-xs text-content-secondary">
              {prMessage}
            </div>
          ) : null}

          {workspaceNotice && workspaceNotice.workspaceId === visibleWorkspaceId ? (
            <div
              className="mt-3 rounded-md border border-accent/25 bg-accent/10 px-3 py-2 text-xs text-content-secondary"
              role="status"
            >
              {workspaceNotice.text}
            </div>
          ) : null}

          {workspaceError && !workspaceSwitcherOpen ? (
            // The open switcher shows the error itself.
            <div
              className="mt-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger"
              role="alert"
            >
              <span className="min-w-0 flex-1 break-words">{workspaceError}</span>
              <button
                aria-label={t("Dismiss")}
                className="shrink-0 rounded px-1 text-danger/80 hover:text-danger"
                onClick={() => setWorkspaceError(null)}
                type="button"
              >
                ×
              </button>
            </div>
          ) : null}

          {worktreeScriptNotices.length > 0 ? (
            // Several failures scroll here and leave room for the chat.
            <div className="max-h-[40vh] shrink-0 overflow-y-auto">
              {worktreeScriptNotices.map((notice) => (
                <WorktreeScriptNotice
                  key={`${notice.kind}:${notice.workspaceId}`}
                  notice={notice}
                  onDismiss={() =>
                    setWorktreeScriptNotices((notices) =>
                      notices.filter((item) => item !== notice),
                    )
                  }
                  onStopUsingFile={stopUsingEnvironmentFile}
                />
              ))}
            </div>
          ) : null}

          {tabCloseError ? (
            <div
              className="mt-3 flex items-start gap-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger"
              role="alert"
            >
              <span className="min-w-0 flex-1">{tabCloseError}</span>
              <button
                aria-label={t("Dismiss")}
                className="shrink-0 rounded px-1 text-danger/80 hover:text-danger"
                onClick={() => setTabCloseError(null)}
                type="button"
              >
                ×
              </button>
            </div>
          ) : null}

          {resumeIdNotice ? (
            <div
              className="mt-3 flex items-start gap-2 rounded-md border border-accent/25 bg-accent/10 px-3 py-2 text-xs text-content-secondary"
              role="status"
            >
              <span className="min-w-0 flex-1">{t("Antigravity could not resume the saved conversation because its id is not valid. A new conversation was opened.")}</span>
              <button
                aria-label={t("Dismiss")}
                className="-my-[5px] -mr-[5px] inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded text-content-secondary hover:text-content-primary"
                onClick={() => setResumeIdNotice(false)}
                type="button"
              >
                ×
              </button>
            </div>
          ) : null}

          {resumeUncapturedInView.length > 0 ? (
            <div
              className="mt-3 flex items-start gap-2 rounded-md border border-accent/25 bg-accent/10 px-3 py-2 text-xs text-content-secondary"
              role="status"
            >
              <span className="min-w-0 flex-1">{t("Antigravity opened without saving its conversation, so this tab may not resume after you reopen Halv.")}</span>
              <button
                aria-label={t("Dismiss")}
                className="-my-[5px] -mr-[5px] inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded text-content-secondary hover:text-content-primary"
                onClick={() => setResumeUncapturedSessions((current) =>
                  current.filter((notice) => !resumeUncapturedInView.includes(notice.sessionId)))}
                type="button"
              >
                ×
              </button>
            </div>
          ) : null}

          <WalletReconnectNotice onSignIn={openConnectionsSettings} />
        </header>

        {showConsentBanner ? <ConsentAskBanner /> : null}
        {showConsentNotice ? <ConsentNoticeBanner /> : null}

        {showCloudPitch ? (
          <HalvCloudCard
            access={halvCloudAccess}
            account={status.account}
            onAccountRefresh={refreshAccountEntitlements}
            onCheckoutOpened={() => writeCloudPitchDismissed()}
            onDismiss={dismissCloudPitch}
            onSignIn={() => setAccountFlowOpen("account")}
            onStatusChange={handleAccountStatusChange}
            payoff={guidedTaskPayoff}
            placement="pitch"
          />
        ) : null}

        {workspaceView === "chat" && guidedTaskStatusVisible ? (
          <GuidedTaskStatus
            onDismiss={closeGuidedTaskStatus}
            terminalFollowUp={guidedTaskRunMode === "terminal" ? firstTaskFollowUp(firstTaskGoal) : undefined}
            onContinue={async (nextTask) => {
              if (guidedTaskFailed) {
                setGuidedTaskCancelled(false);
                guidedTerminalSawActiveRef.current = false;
                guidedTerminalSawSustainedOutputRef.current = false;
                guidedTerminalSessionIdRef.current = null;
                guidedTerminalTrackingArmedRef.current = guidedTaskRunMode === "terminal";
                void recordAnalyticsEvent("active_day");
                await sendMessage(guidedTaskPromptRef.current, currentConversationId, { guidedTask: true });
              } else if (guidedTaskRunMode === "terminal") {
                const sessionId = guidedTerminalSessionIdRef.current;
                try {
                  if (!sessionId) throw new TerminalDraftError("unavailable");
                  await terminalDraftBridge.prepare(sessionId, nextTask ?? firstTaskFollowUp(firstTaskGoal));
                  setGuidedTaskPhase("idle");
                } catch (error) {
                  if (error instanceof TerminalDraftError) {
                    throw new Error(error.reason === "occupied"
                      ? t("Finish or clear the draft already in this terminal.")
                      : error.reason === "invalid"
                        ? t("Enter a task without terminal control characters.")
                        : t("The agent terminal is not ready. Try again."));
                  }
                  throw error;
                }
              } else {
                setGuidedTaskPhase("idle");
                handleSuggestion(firstTaskFollowUp(firstTaskGoal));
              }
            }}
            onInspectSavings={() => setSavingsDrawerOpen(true)}
            celebration={firstResultCelebration}
            error={chatError}
            payoff={guidedTaskPayoff}
            phase={guidedTaskFailed ? "failed" : guidedTaskPhase}
          />
        ) : null}

        {workspaceView === "browser" ? (
          <BrowserPanel
            paneRegion={paneKeyboardNav}
            onSettingsOpened={() => setBrowserSettingsRequested(false)}
            onClose={() => setWorkspaceView("chat")}
            onSendAnnotations={async (message) => {
              setWorkspaceView("chat");
              await sendMessage(
                message,
                currentConversationIdRef.current,
                { queueIfPending: true },
              );
            }}
            open
            openSettings={browserSettingsRequested}
          />
        ) : (
          <div
            aria-label={
              paneKeyboardNav
                ? showProTerminalSurface ? t("Terminal") : t("Conversation")
                : undefined
            }
            className="conversation-mode-stack"
            data-pane-region={paneKeyboardNav ? "main" : undefined}
            role={paneKeyboardNav ? "region" : undefined}
          >
            {tabBodyConversations.map((conversation) => {
              const entry = agentSessionForConversationMode(
                agentSessionsState.entries,
                conversation.id,
                "agent",
              );
              const tabs = featureFlags.workspaceTabs;
              // A prepared draft has no PTY to restore or retain yet.
              if (
                tabs
                  ? tabBodyKind(conversation) === "chat"
                  : !entry && !conversationHasSavedTerminals(conversation.id)
              ) {
                return null;
              }
              const active =
                showProTerminalSurface &&
                conversation.id === currentConversationId;
              const tabProject = tabs
                ? (projects.find((item) => item.id === conversation.projectId) ?? null)
                : null;
              const tabWorkspaceId = tabs
                ? (homeWorkspaceId(
                    {
                      key: conversationTabKey(conversation.id),
                      conversationId: conversation.id,
                      shellWorkspaceId: null,
                      customTitle: null,
                      defaultTitle: null,
                      position: 0,
                      createdAt: 0,
                      activatedAt: null,
                    },
                    workspaceTabsSnapshot.facts,
                  ) ?? null)
                : null;
              const startingAgent =
                tabs &&
                !entry &&
                terminalOpeningByConversation[conversation.id]?.phase === "opening"
                  ? agentSessionAgentLabel(
                      conversationAgentKind(conversation) ?? defaultAgentKind,
                    )
                  : null;
              return (
                <div
                  aria-hidden={!active}
                  className="conversation-mode-surface conversation-agent-mode-surface"
                  data-active={active}
                  data-workspace-tab-body={tabs ? conversationTabKey(conversation.id) : undefined}
                  key={conversation.id}
                  // A hidden tab body takes no focus and no keys (T14).
                  inert={tabs && !active}
                >
                  {entry?.session.mode === "terminal_ghostty" ? (
                    <AgentSessionView
                      entry={entry}
                      onKill={(sessionId) => agentSessionStore.kill(sessionId)}
                      onSend={(sessionId, text) =>
                        agentSessionStore.send(sessionId, text)
                      }
                    />
                  ) : (
                    <div className="conversation-terminal-handoff-surface">
                      {active &&
                      terminalHandoffNotice &&
                      // A tab body says "Starting…" itself. Only a failure
                      // keeps the notice above the panes.
                      (!tabs || terminalHandoffNotice.text.startsWith("Terminal failed to open")) ? (
                        <div className="conversation-terminal-handoff-notice">
                          <span aria-hidden>⚑</span>
                          {terminalHandoffNotice.text}
                        </div>
                      ) : null}
                      <div className="terminal-diff-surface terminal-diff-surface-agent">
                        <TerminalPanel
                          projects={projects}
                          agentEntry={entry}
                          conversationApprovalPolicy={approvalPolicyForConversation(
                            conversation,
                          )}
                          conversationId={conversation.id}
                          conversationModel={
                            conversation.agentSessionModel ?? conversation.model
                          }
                          conversationTitle={conversation.title}
                          claimScope={tabs}
                          fill={tabs}
                          headerSlot={active ? headerMeterSlot : null}
                          showPaneSavings={tabs && active && diffRailState.ui.open}
                          fullSavingsHeadline={active && diffRailState.ui.open}
                          shellExitRules={shellTabsOn && navigation.kind === "workspace"}
                          onLastPaneClosed={
                            shellTabsOn && navigation.kind === "workspace"
                              ? () =>
                                  void closeWorkspaceTab(conversationTabKey(conversation.id), {
                                    prompt: false,
                                  })
                              : undefined
                          }
                          startingLabel={startingAgent}
                          focusSessionId={entry?.session.id ?? null}
                          onActivePaneChange={
                            active ? reportActiveTerminalPane : undefined
                          }
                          onClose={() => undefined}
                          onSessionAttached={() => {
                            updateTerminalOpening(conversation.id, {
                              type: "attach",
                            });
                          }}
                          onPromptSubmitSignalHandled={
                            acknowledgeTerminalPromptSubmitSignal
                          }
                          promptSubmitSignals={terminalPromptSubmitSignals}
                          onSessionAttachError={(_sessionId, message) => {
                            updateTerminalOpening(conversation.id, {
                              type: "fail",
                              message,
                            });
                          }}
                          onSessionsChanged={() => {
                            void refreshTerminalSessions().catch((error) =>
                              console.error(
                                "Terminal session refresh failed",
                                error,
                              ),
                            );
                          }}
                          onPanesChange={
                            active ? publishDiffRailPanes : undefined
                          }
                          onPromptSubmitGate={() => {
                            // A terminal prompt never waits for an account
                            // (ADR 0021). The callback only counts the task.
                            void recordAnalyticsEvent("active_day");
                            void recordAnalyticsEvent("first_task_started");
                            return false;
                          }}
                          open
                          project={tabProject}
                          shortcutOverrides={shortcutOverrides}
                          visible={active}
                          workspaceId={tabWorkspaceId}
                        />
                        {active ? (
                          <>
                            <TaskBoard
                              paneRegion={paneKeyboardNav}
                              conversationId={conversation.id}
                              onAccountStatusChange={handleAccountStatusChange}
                              onSignIn={() => setAccountFlowOpen("account")}
                            />
                            <DiffRailErrorBoundary>
                              <DiffRail
                                paneRegion={paneKeyboardNav}
                                closeShortcut={chordHint("workspace.toggle_review")}
                                conversationId={conversation.id}
                                focusSignal={diffRailFocusSignal}
                                projects={projects}
                                workspaces={workspaces}
                              />
                            </DiffRailErrorBoundary>
                          </>
                        ) : null}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
            {tabBodyShells.map((row) => {
              const shellTabId = parseTabKey(row.key)?.id ?? "";
              const active = shellTabVisible && row.key === visibleTabKey;
              const workspace = row.shellWorkspaceId
                ? workspaceTabsSnapshot.facts.workspaces.get(row.shellWorkspaceId)
                : undefined;
              const shellProject =
                projects.find((item) => item.id === workspace?.projectId) ?? null;
              return (
                <div
                  aria-hidden={!active}
                  className="conversation-mode-surface conversation-agent-mode-surface"
                  data-active={active}
                  data-workspace-tab-body={row.key}
                  key={row.key}
                  // A hidden tab body takes no focus and no keys (T14).
                  inert={!active}
                >
                  <div className="conversation-terminal-handoff-surface">
                    <div className="terminal-diff-surface terminal-diff-surface-agent">
                      <TerminalPanel
                        claimScope
                        fill
                        onActivePaneChange={active ? reportActiveTerminalPane : undefined}
                        onActiveTitleChange={(title) => noteShellLiveTitle(row.key, title)}
                        onClose={() => undefined}
                        onLastPaneClosed={() =>
                          void closeWorkspaceTab(row.key, { prompt: false })
                        }
                        onSessionsChanged={() => {
                          void refreshTerminalSessions().catch((error) =>
                            console.error("Terminal session refresh failed", error),
                          );
                        }}
                        onShellOpenedOnMount={(session) =>
                          handleFirstShellOpened(row.key, session)
                        }
                        open
                        openShellOnMount={firstShellRequestsRef.current.has(row.key)}
                        project={shellProject}
                        projects={projects}
                        shellExitRules
                        shellTabId={shellTabId}
                        shortcutOverrides={shortcutOverrides}
                        visible={active}
                        workspaceId={row.shellWorkspaceId}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
            <div
              aria-hidden={showProTerminalSurface}
              className="conversation-mode-surface conversation-chat-mode-surface"
              data-active={!showProTerminalSurface}
            >
              {denseWorkspaceChat ? (
                <div className="chat-console-workspace-header" data-chat-workspace-header>
                  {chatTrail}
                  {chatSavings}
                </div>
              ) : null}
              {guidedTaskPhase === "prepared" && selectedProject ? (
                <div className="relative min-h-0 flex-1 overflow-y-auto px-6 py-5">
                  <div className="mx-auto flex min-h-full items-center">
                    <PreparedFirstTask
                      draft={draft}
                      error={chatError || (status.sidecar?.state === "error" ? status.sidecar.message : null)}
                      engineReady={engineReadyForSend(status.sidecar)}
                      pending={firstRunProjectPending || sidecarRestartPending || selectedSendPending}
                      onDraftChange={setDraft}
                      onRetryEngine={() => void handleRestartSidecar()}
                      mode={activeAgentMode ? "agent" : "chat"}
                      onChangeFolder={handleOnboardingPickProject}
                      onDismiss={dismissGuidedFirstTask}
                      onModeChange={handlePreparedTaskModeChange}
                      onSend={() => handleSend()}
                      projectPath={selectedProject.rootPath}
                    />
                  </div>
                </div>
              ) : showFirstRunCard ? (
                <div className="relative min-h-0 flex-1 overflow-y-auto px-6 py-5">
                  <div className="mx-auto flex min-h-full max-w-2xl items-center">
                    <FirstRunCard
                      goal={firstTaskGoal}
                      onGoalChange={setFirstTaskGoal}
                      pending={firstRunProjectPending}
                      onDismiss={dismissGuidedFirstTask}
                      onOpenPrivacySettings={openPrivacySettings}
                      onPickProject={handleOnboardingPickProject}
                      showCloudInfo={
                        !cloudInfoSeenOnEarlierLaunch && !welcomeShownThisLaunch
                      }
                      variant={activeFirstRunVariant}
                    />
                  </div>
                </div>
              ) : launcherShown ? (
                <WorkspaceLauncher
                  agentLabel={tabAgentLabel}
                  focusSignal={composerFocusSignal}
                  items={launcherChoices}
                  onAgent={(kind) => void startAgentTab(kind as AgentKind)}
                  onTerminal={() => void openShellTab()}
                  onText={startTextConversation}
                  primary={launcherWorkspace?.kind === "primary"}
                  projectAvatar={launcherProject ? projectAvatar(launcherProject) : null}
                  projectName={launcherProject?.name ?? null}
                  workspaceLabel={stripWorkspaceLabel}
                />
              ) : projectLauncherShown ? (
                <ProjectLauncher
                  focusSignal={composerFocusSignal}
                  onNewProject={() => void startNewProject()}
                  onProject={(projectId) => void chooseNewTaskProject(projectId)}
                  onText={startTextConversation}
                  projects={projectChoices}
                />
              ) : chatBodyLoading ? (
                // A tab switch never shows the messages of the previous
                // conversation. The note shows only for a slow load.
                <div aria-busy="true" className="workspace-chat-loading">
                  <span>{t("Loading conversation…")}</span>
                </div>
              ) : (
                <>
                  <TaskFindBar
                    messages={messages}
                    onClose={() => setTaskFindOpen(false)}
                    open={taskFindOpen}
                  />
                  <MessageList
                    compaction={activeCompaction}
                    actionsDisabled={
                      selectedSendPending ||
                      cancelAndRevertPending ||
                      Boolean(reattachedHere)
                    }
                    chatError={chatError}
                    connectPending={loginPending}
                    conversationId={currentConversationId}
                    emptyState={emptyState}
                    messages={messages}
                    showTurnGutter={denseChat || denseWorkspaceChat}
                    effortByMessageId={replyEffortsRef.current}
                    streamingEffort={selectedIsForegroundTurn ? conversationRequestSettingsRef.current.get(selectedTurnKey)?.effort : undefined}
                    sessionBacked={isSessionBackend(
                      currentConversation?.agentBackend,
                    )}
                    notices={notices}
                    onApprovalDecision={(callId, decision, paths) =>
                      void handleToolDecision(callId, decision, paths)
                    }
                    onEditMessage={(message) => void handleEditMessage(message)}
                    onForkMessage={(message) => void handleForkMessage(message)}
                    onRewindMessage={handleRewindMessage}
                    onUndoRewind={handleUndoRewind}
                    rewoundMessageId={currentRewind?.messageId ?? null}
                    onConnectChatGpt={() => void handleChatGptLogin()}
                    onOpenSettings={() => setSettingsOpen(true)}
                    onRegenerateMessage={(message) =>
                      void handleRegenerateMessage(message)
                    }
                    onRunInNewWorktree={
                      chatError && workspaceBusyRetryRef.current
                        ? handleRunInNewWorktree
                        : undefined
                    }
                    onRestartProxy={() => void handleRestartSidecar()}
                    onSendTurnReview={handleSendTurnReview}
                    onRevertTurnDiff={(turnId) =>
                      void handleRevertTurnDiff(turnId)
                    }
                    onSuggestion={handleSuggestion}
                    onInterruptSubagent={(agentId) =>
                      void handleInterruptSubagent(agentId)
                    }
                    onInterruptAllSubagents={() =>
                      void handleInterruptAllSubagents()
                    }
                    onSendSubagentMessage={handleSendSubagentMessage}
                    approvalDecisionPending={
                      pendingApproval
                        ? approvalDecisionsPending.has(pendingApproval.callId)
                        : false
                    }
                    pendingApproval={pendingApproval}
                    restartPending={sidecarRestartPending}
                    scrollToBottomSignal={transcriptScrollSignal}
                    streaming={streaming}
                    subagents={subagents}
                    taskPlan={taskPlan}
                    savedToolCalls={savedToolCalls}
                    toolCalls={toolCalls}
                    turnStartedAt={
                      selectedIsForegroundTurn ? turnStartedAt : null
                    }
                    turnDiffs={turnDiffs}
                    continuationNotice={reattachedHere?.pending ? (
                      <details open data-agent-reattached-handoff className="rounded-lg border border-surface-border/40 bg-surface-panel/60 p-3 text-xs text-content-secondary">
                        <summary>{t("Continue in this conversation")}</summary>
                        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words">{reattachedHere.pending.text}</pre>
                      </details>
                    ) : currentConversationId && renewal ? (
                      <div data-agent-auto-continue-notice={renewal.automatic ? "" : undefined} role="status" className="rounded-lg border border-surface-border/40 bg-surface-panel/60 p-3 text-xs text-content-secondary">
                        {renewal.origin.window === "weekly"
                          ? t("Weekly limit on {account}. Continued on {destination}.", { account: renewal.account, destination: renewal.target.email ?? "Codex" })
                          : t("Usage limit on {account}. Continued on {destination}.", { account: renewal.account, destination: renewal.target.email ?? "Codex" })}
                        {renewal.origin.resetsAt !== undefined && (
                          <button type="button" className="ml-2 min-h-[24px] underline disabled:no-underline disabled:text-content-muted" disabled={selectedSendPending || handoffPending || renewal.origin.resetsAt > Math.max(limitClock, Date.now())}
                            onClick={() => void returnToPreviousAgent(currentConversationId, renewal).catch((error) => setChatError(errorMessage(error)))}>
                            {t("Return to {account}", { account: renewal.account })}
                          </button>
                        )}
                      </div>
                    ) : null}
                    stopCard={
                      currentTurnStop && currentConversationId ? (
                        <AgentStopCard
                          accountEmail={stoppedAccountEmail(
                            currentTurnStop,
                            walletSnapshot.state,
                          )}
                          contextPreview={buildHandoffMessage(messages, currentTurnStop)}
                          errorText={chatError}
                          key={`${currentConversationId}:${currentTurnStop.agentSessionId}`}
                          onContinue={(target) =>
                            void continueAfterStop(
                              currentConversationId,
                              currentTurnStop,
                              target,
                              messages,
                            ).catch((error) => setChatError(errorMessage(error)))
                          }
                          pending={handoffPending || selectedSendPending}
                          stop={currentTurnStop}
                          targets={currentTargets && autoContinue.enabled ? {
                            ...currentTargets,
                            claudeAccounts: currentTargets.claudeAccounts.filter((target) => currentAutomaticTargets.some((item) => item.kind === target.kind && item.accountId === target.accountId)),
                            codex: currentTargets.codex.blocker || currentAutomaticTargets.some((item) => item.kind === "codex") ? currentTargets.codex : { ...currentTargets.codex, blocker: "codexLimited" },
                          } : currentTargets}
                          notice={exhaustedStops[currentConversationId] === currentTurnStop ? (
                            <div data-agent-auto-continue-exhausted className="text-xs text-content-secondary">
                              <p>{t("No other connected subscription is available for this turn.")}</p>
                              <ul className="mt-1 list-inside list-disc">
                                {usageLimitMemory.active().map((entry) => (
                                  <li key={routeKey(entry.agent, entry.id)}>
                                    {entry.email ?? (entry.agent === "claude" ? "Claude Code" : "Codex")} · {entry.resetsAt === undefined
                                      ? t("Reset time unavailable") : new Date(entry.resetsAt).toLocaleString()}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : undefined}
                          offer={subscriptionStop(currentTurnStop) ? (
                            offeredStop === currentTurnStop && !autoContinue.enabled ? (
                              <div data-agent-auto-continue-offer className="space-y-2 text-xs text-content-secondary">
                                <p>{t("When a subscription reaches its limit, Halv can send the short context above to another connected account or provider. No paid API is used. If tools ran, you must continue manually.")}</p>
                                <p>{t("Automatically switching accounts with the same provider may violate its terms of service. Enable this only where the provider allows it.")}</p>
                                <div className="flex flex-wrap gap-2">
                                  <button type="button" className="settings-secondary-action" disabled={selectedSendPending || handoffPending} onClick={() => {
                                    autoContinueSetting.setEnabled(true);
                                    setOfferedStop(null);
                                    void continueAutomatically(currentConversationId, currentTurnStop);
                                  }}>{t("Always continue automatically")}</button>
                                  <button type="button" className="settings-secondary-action" onClick={() => setOfferedStop(null)}>{t("Not now")}</button>
                                </div>
                              </div>
                            ) : <button type="button" className="min-h-[24px] text-xs text-content-secondary underline" onClick={() => openConnectionsSettings(null)}>{t("Automatic continuation settings")}</button>
                          ) : undefined}
                        />
                      ) : null
                    }
                  />
                  <div className="flex-none" role="status">
                    {currentConversationId &&
                    nativeContextResetConversationIds.has(currentConversationId) ? (
                      <p className="mx-auto max-w-3xl px-6 py-2 text-xs text-content-muted">
                        {t("The agent could not restore the previous context after restart. Your chat history is still here.")}
                      </p>
                    ) : null}
                  </div>
                  {status.sidecar?.state === "error" && messages.length === 0 ? (
                    <details className="mx-auto mb-3 w-[calc(100%-2rem)] max-w-md flex-none rounded-lg border border-surface-border/25 bg-surface-raised/35 px-3 py-2 text-xs text-content-muted">
                      <summary className="cursor-pointer list-none font-medium text-content-secondary">
                        {t("Technical details")}
                      </summary>
                      <p className="mt-2 break-words font-mono text-meta leading-5">
                        {status.sidecar.message}
                      </p>
                    </details>
                  ) : null}
                </>
              )}
            </div>
          </div>
        )}

        {!showProTerminalSurface ? (
          <div
            aria-label={paneKeyboardNav ? t("Terminal panel") : undefined}
            className="terminal-diff-surface"
            data-open={terminalOpen}
            data-pane-region={paneKeyboardNav ? "terminal" : undefined}
            role={paneKeyboardNav ? "region" : undefined}
          >
            <TerminalPanel
              claimScope={featureFlags.workspaceTabs}
              projects={projects}
              conversationApprovalPolicy={effectiveApprovalPolicy}
              conversationId={currentConversationId}
              conversationModel={
                currentConversation?.agentSessionModel ?? selectedModel
              }
              conversationTitle={currentConversation?.title ?? null}
              focusSessionId={terminalFocusSessionId}
              onActivePaneChange={reportActiveTerminalPane}
              onClose={() => setTerminalOpen(false)}
              onOpenAgentTerminal={() => setAgentSessionsOpen(true)}
              onPanesChange={publishDiffRailPanes}
              onRestoreAvailable={() => setTerminalOpen(true)}
              onPromptSubmitSignalHandled={
                acknowledgeTerminalPromptSubmitSignal
              }
              promptSubmitSignals={terminalPromptSubmitSignals}
              onSessionsChanged={updateTerminalPanelSessions}
              open={terminalOpen}
              project={composerProject}
              shortcutOverrides={shortcutOverrides}
              workspaceId={selectedWorkspaceId}
            />
            {terminalOpen ? (
              <DiffRailErrorBoundary>
                <DiffRail
                  paneRegion={paneKeyboardNav}
                  closeShortcut={chordHint("workspace.toggle_review")}
                  conversationId={currentConversationId}
                  focusSignal={diffRailFocusSignal}
                  projects={projects}
                  workspaces={workspaces}
                />
              </DiffRailErrorBoundary>
            ) : null}
          </div>
        ) : null}


        {selectedSendPending && reasoningText.trim().length > 0 ? (
          <div className="flex-none bg-surface-base px-5 pt-2">
            <div className="mx-auto max-w-5xl">
              <ReasoningSummary
                defaultOpen={
                  currentConversation?.agentBackend !== "acp_session" &&
                  currentConversation?.model !== "acp"
                }
                text={reasoningText}
              />
            </div>
          </div>
        ) : null}

        <SubagentOverviewStrip
          onExpand={() => focusSubagentActivity(false)}
          onStopAll={() => void handleInterruptAllSubagents()}
          threads={subagents}
          toolCalls={toolCalls}
        />

        {(showProTerminalSurface && !unsentUnderTerminal) ||
        showFirstRunCard ||
        guidedTaskPhase === "prepared" ||
        launcherShown ||
        projectLauncherShown ? null : (
          <ChatComposer
          paneRegion={paneKeyboardNav}
          attachments={draftAttachments}
          agentBackend={currentConversation?.agentBackend ?? null}
          agentMode={activeAgentMode}
          agentModeAvailable={agentModeAvailable}
          agentModeStatus={agentModeStatus}
          approvalPolicy={effectiveApprovalPolicy}
          accessLockedReason={accessModeLocked ? accessModeLockedReason : null}
          workflowMode={activeWorkflowMode}
          cancelAndRevertPending={cancelAndRevertPending}
          commands={activeCommandRegistry}
          dictationSignal={dictationSignal}
          dictationShortcut={formatShortcut(
            shortcutForAction("input.dictation", shortcutOverrides),
          )}
          shortcutOverrides={shortcutOverrides}
          stashScope={stashScope}
          conversations={conversations}
          references={references}
          onReferencesChange={setReferenceIds}
          stashSignal={draftStashRequest.signal}
          stashRequestText={draftStashRequest.text}
          stashShortcut={formatShortcut(
            shortcutForAction("input.stash_draft", shortcutOverrides),
          )}
          focusSignal={composerFocusSignal}
          mentionSeedPaths={composerMentionSeed.mentions}
          mentionSeedSignal={composerMentionSeed.signal}
          currentProject={composerProject}
          workspaceId={selectedWorkspaceId}
          currentConversationId={currentConversationId}
          credentialProfiles={credentialProfiles}
          credentialProfilesLoaded={credentialProfilesLoaded}
          credentialProfileId={activeCredentialProfileId}
          draft={draft}
          fastMode={fastModeEnabled}
          fastModeAvailable={fastModeAvailable}
          directApiModelsAvailable={directApiModelsAvailable}
          models={models}
          // A text conversation lists the chat models (ADR 0020).
          inTerminal={composerRunsInTerminal}
          onCancel={() => void handleCancel()}
          onCancelAndRevert={() => void handleCancelAndRevert()}
          onCredentialProfileChange={handleCredentialProfileChange}
          acpModes={acpComposer?.modes ?? null}
          onAcpModeChange={acpComposer ? changeAcpMode : undefined}
          onDraftChange={setDraft}
          readPromptHistory={() => promptHistory(messages)}
          onAttachmentsChange={setDraftAttachments}
          onEffortChange={handleEffortChange}
          onFastModeChange={(enabled) => {
            void handleFastModeChange(enabled, false).catch((error) => {
              setChatError(errorMessage(error));
            });
          }}
          onModelChange={handleModelChange}
          onOpenProjectSwitcher={() => {
            setSidebarCollapsed(false);
            setProjectSwitcherOpen(true);
          }}
          onCommandPaletteOpen={() => {
            void refreshCustomPrompts(composerProject?.rootPath ?? null);
          }}
          onSteer={async (text, paths) => {
            const receipt = holdForSend({ discard: () => setReferenceIds([], referenceScope(currentConversationId, null)) });
            await handleSteerMessage(referencedText(text, references), paths, undefined, referenceIds);
            receipt.stored();
          }}
          onEditQueued={handleEditQueued}
          onRemoveQueued={handleDiscardQueued}
          onRunCommand={handleRunCommand}
          onModeChange={handleChatModeChange}
          onWorkflowModeChange={handleWorkflowModeChange}
          onSend={handleSend}
          proxyDown={status.sidecar?.state === "error"}
          queuedMessages={visibleQueuedMessages}
          queueWait={queueWait}
              resolvedModel={resolvedAgentModel}
          selectedEffort={selectedEffort}
          selectedModel={selectedModel}
          sendPending={composerSendPending}
          queueAvailable={composerQueueAvailable}
          steerAvailable={composerSteerAvailable}
          stopAndRevertAvailable={
            selectedIsForegroundTurn && stopAndRevertAvailable
          }
          canRepeatStop={Boolean(selectedTurnState?.chatDispatch && normalCancelRequested)}
          stopRequested={
            (selectedIsForegroundTurn && (normalCancelRequested || liveHandoffStopFor(currentConversationId)?.settled)) ||
            Boolean(reattachedHere && (reattachedHere.stopRequested || reattachedHere.refreshing || !reattachedHere.pending))
          }
          />
        )}
        </section>
      </div>

      {trialGoal ? (
        <TrialGoalCard
          onOpenPlans={() => setAccountFlowOpen("paywall")}
          progress={trialGoal}
        />
      ) : null}

      <StatusBar
        leading={
          sidebarCollapsed ? (
            <AttentionQueueChip
              onMarkAllRead={markAllQueueRowsRead}
              onMarkRead={markQueueRowRead}
              onOpen={openQueueItem}
              rows={attentionQueueRows}
            />
          ) : null
        }
        onAddAccount={openConnectionsSettings}
        onManageAccounts={() => openConnectionsSettings(null)}
        onOpenUsageDetails={() => setSavingsDrawerOpen(true)}
        onToggleSavingsDrawer={() =>
          setSavingsDrawerOpen((current) => !current)
        }
        planProviderConnections={sidebarPlanProviderConnections}
        savingsDrawerOpen={savingsDrawerOpen}
        stats={status.sidecarStats}
        terminalSessions={terminalSessions}
        weeklyApproximate={(weeklySavings?.routing?.chains ?? 0) > 0}
        weeklyDollarsUsd={weeklySavings?.dollarsUsd ?? null}
        weeklyRecentDollars={weeklySavings?.recentDollars ?? null}
        weeklyTokensSaved={weeklySavings?.tokensSaved ?? null}
      />

      <SettingsPanel
        onHalvSignIn={() => setAccountFlowOpen("account")}
        onAccountRefresh={handleAccountRefresh}
        onAccountSignOut={handleAccountSignOut}
        onAccountStatusChange={handleAccountStatusChange}
        loginPending={loginPending}
        onClose={closeSettings}
        onCredentialProfilesChanged={
          refreshCredentialProfilesAfterSettingsChange
        }
        onTerminalSessionsChanged={refreshTerminalSessionsAfterLogin}
        credentialProfilesFocusSignal={settingsCredentialProfilesFocusSignal}
        connectionsRequest={settingsConnectionsRequest}
        onLoginChatGpt={handleChatGptLogin}
        onLogout={handleLogout}
        onOpenBrowserSettings={() => {
          setSettingsOpen(false);
          setDotOpen(false);
          setBrowserSettingsRequested(true);
          setWorkspaceView("browser");
        }}
        onOpenKeyboardShortcuts={() => setKeyboardShortcutsOpen(true)}
        onFocusLost={focusVisibleTab}
        onInstallHeadroom={handleInstallHeadroom}
        onRestartSidecar={handleRestartSidecar}
        onLanguageChange={setLanguagePreferenceState}
        onThemeChange={chooseBuiltIn}
        customThemes={featureFlags.customThemes ? {
          library: themeLibrary, saveFailed: themeSaveFailed, appearance: resolvedTheme, onChange: updateThemes,
        } : undefined}
        onShowDotShortcutChange={(show) => {
          setShowDotShortcut(show);
          // Closing the panel unmounts DotPanel. Its cleanup hides the Dot webview.
          if (!show) setDotOpen(false);
        }}
        onHeadroomEnabledChange={(enabled) => {
          setHeadroomEnabled(enabled);
          void refreshStatus();
        }}
        onUpdateHeadroom={handleUpdateHeadroom}
        open={settingsOpen}
        memoriesFocusSignal={settingsMemoriesFocusSignal}
        privacyFocusSignal={settingsPrivacyFocusSignal}
        savingsMethodFocusSignal={settingsSavingsMethodFocusSignal}
        savingsTotals={savingsTotals}
        languagePreference={languagePreference}
        status={status}
        themePreference={themePreference}
        todaySavings={todaySavings}
      />

      <KeyboardShortcutsPanel
        onChange={setShortcutOverrides}
        onClose={() => setKeyboardShortcutsOpen(false)}
        open={keyboardShortcutsOpen}
        overrides={shortcutOverrides}
      />

      <ExtensionsPanel
        onClose={() => setExtensionsOpen(false)}
        open={extensionsOpen}
        projectId={composerProject?.id ?? null}
        workspaceId={selectedWorkspaceId}
      />

      <LocalEnvironmentsPanel
        environments={localEnvironments}
        onChanged={handleLocalEnvironmentsChanged}
        onClose={() => setLocalEnvironmentsOpen(false)}
        onSelect={selectLocalEnvironment}
        open={localEnvironmentsOpen}
        project={composerProject}
        selectedConfigPath={selectedEnvironmentConfigPath}
      />

      <ImportSessionsDialog
        cwd={importSessions?.cwd ?? null}
        firstUse={importSessions?.firstUse ?? false}
        initialList={importSessions?.list ?? null}
        onClose={() => setImportSessions(null)}
        onOpenConversation={(conversationId) => {
          setImportSessions(null);
          void openConversation(conversationId);
        }}
        onResume={(session) => void resumeImportedSession(session)}
        open={importSessions !== null}
        projectName={importSessions?.projectName ?? null}
      />

      <AutomationsPanel
        conversations={conversations}
        currentConversationId={currentConversationId}
        currentProjectId={composerProject?.id ?? null}
        currentWorkspaceId={selectedWorkspaceId}
        models={models}
        onClose={() => setAutomationsOpen(false)}
        onOpenConversation={(conversationId) => {
          void handleOpenAutomationConversation(conversationId);
        }}
        onUnreadCountChange={setAutomationUnreadCount}
        open={automationsOpen}
        projects={projects}
      />

      <AgentSessionsPanel
        conversationId={currentConversationId}
        conversationModel={
          currentConversation?.agentSessionModel ?? selectedModel
        }
        conversationTitle={currentConversation?.title ?? null}
        defaultCwd={
          selectedWorkspace?.rootPath ?? composerProject?.rootPath ?? ""
        }
        onClose={() => {
          setAgentSessionsOpen(false);
          void refreshConnectGateAndModels();
        }}
        onManageKeys={() => {
          setAgentSessionsOpen(false);
          setSettingsCredentialProfilesFocusSignal((current) => current + 1);
          setSettingsOpen(true);
        }}
        onOpenInTab={
          featureFlags.workspaceTabs
            ? (conversationId, sessionId) => {
                setAgentSessionsOpen(false);
                void openConversation(conversationId);
                terminalFocusBridge.request(sessionId);
              }
            : undefined
        }
        open={agentSessionsOpen}
        onTerminalSessionsChanged={refreshTerminalSessionsAfterLogin}
        projectId={composerProject?.id ?? null}
        shortcutOverrides={shortcutOverrides}
      />

      <CommandPaletteDialog
        commands={activeCommandRegistry}
        getShortcut={(command) => {
          if (!command.shortcutActionId) return command.shortcut ?? null;
          const binding = shortcutForAction(
            command.shortcutActionId,
            shortcutOverrides,
          );
          return binding === "disabled" ? null : formatShortcut(binding);
        }}
        getUnavailableReason={commandUnavailableReason}
        onClose={() => setCommandPaletteOpen(false)}
        onCreateWorktree={composerProject ? handleCreateWorktree : null}
        onPrefill={prefillCommand}
        onRun={(command) => handleRunCommand(command, "")}
        open={commandPaletteOpen}
      />

      <ProjectPathModal
        error={projectModal === "add-folder" ? projectError : null}
        onClose={() => {
          if (!projectBusy) {
            firstRunProjectPickPendingRef.current = false;
            setProjectModal(null);
            setProjectError(null);
          }
        }}
        onError={setProjectError}
        onPathChange={setProjectPathDraft}
        onSubmit={(path) => void handleAddFolder(path)}
        open={projectModal === "add-folder"}
        path={projectPathDraft}
        pending={projectBusy}
      />

      <ProjectCloneModal
        destParent={cloneDestParentDraft}
        error={projectModal === "clone-github" ? projectError : null}
        onClose={() => {
          if (!projectBusy) {
            firstRunProjectPickPendingRef.current = false;
            setProjectModal(null);
            setProjectError(null);
          }
        }}
        onDestParentChange={setCloneDestParentDraft}
        onError={setProjectError}
        onSubmit={(url, destParent) => void handleCloneGithub(url, destParent)}
        onUrlChange={setCloneUrlDraft}
        open={projectModal === "clone-github"}
        pending={projectBusy}
        url={cloneUrlDraft}
      />

      <TrustPromptDialog
        error={projectError}
        onClose={() => {
          if (!trustBusy) {
            setTrustPrompt(null);
            setProjectError(null);
          }
        }}
        onDecision={(level) => void handleTrustDecision(level)}
        open={trustPrompt !== null}
        pending={trustBusy}
        project={trustPrompt}
      />

      <MobileRemoteHost />
      <BriefSharingPrompt />
      <AppDialogHost />
      {paneKeyboardNav ? (
        <div aria-live="polite" className="sr-only" data-pane-announcer role="status">
          {paneAnnouncement}
        </div>
      ) : null}
    </main>
  );
}

function ProjectPathModal({
  open: modalOpen,
  path,
  pending,
  error,
  onPathChange,
  onError,
  onSubmit,
  onClose,
}: {
  open: boolean;
  path: string;
  pending: boolean;
  error: string | null;
  onPathChange: (path: string) => void;
  onError: (error: string) => void;
  onSubmit: (path: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  if (!modalOpen) {
    return null;
  }

  async function handleBrowse() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t("Choose a project folder"),
      });
      if (typeof selected === "string") {
        onPathChange(selected);
      }
    } catch (error) {
      onError(errorMessage(error));
    }
  }

  return (
    <ProjectModalFrame title={t("Add Folder")} onClose={onClose} pending={pending}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(path);
        }}
      >
        <div className="block text-sm text-content-secondary">
          <label
            className="font-medium text-content-primary"
            htmlFor="project-path-input"
          >
            {t("Folder path")}
          </label>
          <div className="mt-2 flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface-raised px-3 py-2 text-sm text-content-primary transition-colors duration-150 placeholder:text-content-muted"
              disabled={pending}
              id="project-path-input"
              onChange={(event) => onPathChange(event.target.value)}
              placeholder="/Users/you/programming/repo"
              value={path}
            />
            <button
              className="shrink-0 rounded-lg border border-surface-border/30 px-3 py-2 text-sm text-content-secondary transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
              disabled={pending}
              onClick={() => void handleBrowse()}
              type="button"
            >
              {t("Browse…")}
            </button>
          </div>
        </div>
        {error ? <ProjectModalError error={error} /> : null}
        <ProjectModalActions
          pending={pending}
          pendingLabel={t("Adding...")}
          submitDisabled={!path.trim()}
          submitLabel={t("Add folder")}
          onClose={onClose}
        />
      </form>
    </ProjectModalFrame>
  );
}

function ProjectCloneModal({
  open: modalOpen,
  url,
  destParent,
  pending,
  error,
  onUrlChange,
  onDestParentChange,
  onError,
  onSubmit,
  onClose,
}: {
  open: boolean;
  url: string;
  destParent: string;
  pending: boolean;
  error: string | null;
  onUrlChange: (url: string) => void;
  onDestParentChange: (destParent: string) => void;
  onError: (error: string) => void;
  onSubmit: (url: string, destParent: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  if (!modalOpen) {
    return null;
  }

  async function handleBrowse() {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t("Choose a project folder"),
      });
      if (typeof selected === "string") {
        onDestParentChange(selected);
      }
    } catch (error) {
      onError(errorMessage(error));
    }
  }

  return (
    <ProjectModalFrame
      title={t("Clone From GitHub")}
      onClose={onClose}
      pending={pending}
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(url, destParent);
        }}
      >
        <label className="block text-sm text-content-secondary">
          <span className="font-medium text-content-primary">
            {t("Repository")}
          </span>
          <input
            className="mt-2 w-full rounded-md border border-line-strong bg-surface-raised px-3 py-2 text-sm text-content-primary transition-colors duration-150 placeholder:text-content-muted"
            disabled={pending}
            onChange={(event) => onUrlChange(event.target.value)}
            placeholder="openai/codex or https://github.com/openai/codex.git"
            value={url}
          />
        </label>
        <div className="block text-sm text-content-secondary">
          <label
            className="font-medium text-content-primary"
            htmlFor="clone-dest-parent-input"
          >
            {t("Destination parent")}
          </label>
          <div className="mt-2 flex gap-2">
            <input
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-surface-raised px-3 py-2 text-sm text-content-primary transition-colors duration-150 placeholder:text-content-muted"
              disabled={pending}
              id="clone-dest-parent-input"
              onChange={(event) => onDestParentChange(event.target.value)}
              placeholder="~/programming"
              value={destParent}
            />
            <button
              className="shrink-0 rounded-lg border border-surface-border/30 px-3 py-2 text-sm text-content-secondary transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
              disabled={pending}
              onClick={() => void handleBrowse()}
              type="button"
            >
              {t("Browse…")}
            </button>
          </div>
        </div>
        <div className="rounded-md border border-surface-border/25 bg-surface-raised/60 px-3 py-2 text-xs text-content-muted">
          {t(
            "The backend will prefer authenticated `gh repo clone`; otherwise it uses `git clone`.",
          )}
        </div>
        {pending ? (
          <div className="rounded-md border border-accent/25 bg-accent/10 px-3 py-2 text-xs text-accent-strong">
            {t("Cloning repository...")}
          </div>
        ) : null}
        {error ? <ProjectModalError error={error} /> : null}
        <ProjectModalActions
          pending={pending}
          pendingLabel={t("Cloning...")}
          submitDisabled={!url.trim()}
          submitLabel={t("Clone")}
          onClose={onClose}
        />
      </form>
    </ProjectModalFrame>
  );
}

function TrustPromptDialog({
  open,
  project,
  pending,
  error,
  onDecision,
  onClose,
}: {
  open: boolean;
  project: Project | null;
  pending: boolean;
  error: string | null;
  onDecision: (level: "trusted" | "untrusted") => void;
  onClose: () => void;
}) {
  const t = useT();
  if (!open || !project) {
    return null;
  }

  return (
    <ProjectModalFrame title={t("Trust Project")} onClose={onClose} pending={pending}>
      <div className="space-y-4 text-sm text-content-secondary">
        <div className="rounded-md border border-warning/30 bg-warning-surface/45 px-3 py-2 text-warning">
          {t(
            "Code and instructions in this folder can influence agent behavior. A malicious project can use prompt injection to try to make the model run commands you did not intend.",
          )}
        </div>
        <div className="space-y-1">
          <div className="font-medium text-content-primary">{project.name}</div>
          <code className="block truncate rounded-md border border-surface-border/25 bg-surface-raised px-2 py-1 text-xs text-content-secondary">
            {project.rootPath}
          </code>
        </div>
        {error ? <ProjectModalError error={error} /> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <button
            className="rounded-md border border-surface-border/30 px-3 py-2 text-sm text-content-secondary transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
            disabled={pending}
            onClick={onClose}
            type="button"
          >
            {t("Cancel")}
          </button>
          <button
            className="rounded-md border border-warning/35 bg-warning-surface/45 px-3 py-2 text-sm font-medium text-warning transition-colors duration-150 hover:bg-warning-surface disabled:cursor-not-allowed disabled:opacity-50"
            disabled={pending}
            onClick={() => onDecision("untrusted")}
            type="button"
          >
            {t("Mark untrusted")}
          </button>
          <button
            className="rounded-md bg-accent px-3 py-2 text-sm font-semibold text-accent-contrast transition-colors duration-150 hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-60"
            disabled={pending}
            onClick={() => onDecision("trusted")}
            type="button"
          >
            {t("Trust")}
          </button>
        </div>
      </div>
    </ProjectModalFrame>
  );
}

function BranchStatusChip({ status }: { status: BranchStatus | null }) {
  const t = useT();
  const label = status?.branch ?? (status?.isGitRepo ? t("detached") : t("no git"));
  return (
    <div
      className="flex min-w-0 max-w-56 items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-content-secondary"
      title={status?.warning ?? undefined}
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${
          status?.warning ? "bg-warning" : "bg-accent"
        }`}
        aria-hidden
      />
      <span className="min-w-0 truncate font-mono">{label}</span>
      {status?.autoCreatedBranch ? (
        <span className="ml-1 text-accent-strong">{t("auto")}</span>
      ) : null}
      {status?.clean === false ? (
        <span className="shrink-0 rounded-full bg-warning-surface/70 px-2 py-0.5 font-mono text-meta text-warning">
          {t("dirty")}
        </span>
      ) : null}
    </div>
  );
}

function ProjectModalFrame({
  title,
  pending,
  children,
  onClose,
}: {
  title: string;
  pending: boolean;
  children: ReactNode;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div className="fixed inset-0 z-overlay flex items-center justify-center bg-surface-sunken/70 px-4">
      <div className="w-full max-w-lg rounded-md border border-surface-border/30 bg-surface-glass p-4 shadow-2xl shadow-[rgb(var(--shadow-color)/0.28)] backdrop-blur-xl">
        <div className="mb-4 flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-content-primary">{title}</h2>
          <button
            className="rounded-md border border-surface-border/30 px-2 py-1 text-sm text-content-secondary transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
            disabled={pending}
            onClick={onClose}
            type="button"
          >
            {t("Close")}
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ProjectModalError({ error }: { error: string }) {
  return (
    <div className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">
      {error}
    </div>
  );
}

function ProjectModalActions({
  pending,
  pendingLabel,
  submitDisabled,
  submitLabel,
  onClose,
}: {
  pending: boolean;
  pendingLabel: string;
  submitDisabled: boolean;
  submitLabel: string;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div className="flex justify-end gap-2">
      <button
        className="rounded-md border border-surface-border/30 px-3 py-2 text-sm text-content-secondary transition-colors duration-150 hover:bg-surface-raised hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50"
        disabled={pending}
        onClick={onClose}
        type="button"
      >
        {t("Cancel")}
      </button>
      <button
        className="rounded-md bg-accent px-3 py-2 text-sm font-semibold text-accent-contrast transition-colors duration-150 hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-60"
        disabled={pending || submitDisabled}
        type="submit"
      >
        {pending ? pendingLabel : submitLabel}
      </button>
    </div>
  );
}

export default App;
