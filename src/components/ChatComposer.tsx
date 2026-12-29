import { mentionCandidates, mentionTokenAt } from "../conversationMentions";
import { ignoreHeldActivation } from "../keyboardGuards.ts";
import { ipc } from "../ipc.ts";
import { useEffect, useId, useMemo, useRef, useState, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  appendImageFiles,
  imageAttachmentDataUrl,
  MAX_IMAGE_ATTACHMENTS_PER_MESSAGE,
  mergeImageAttachments,
  type ImageAttachmentData,
} from "../attachments";
import {
  appendDictation,
  createDictationRecognition,
  dictationTranscript,
  type DictationRecognition,
} from "../dictation";
import { matchCommands } from "../commandPalette";
import {
  commandDescriptionLabel,
  type CommandRegistryEntry,
} from "../commands";
import {
  acceptedNativeDropPaths,
  insertDroppedFileMentions,
  partitionDroppedPaths,
} from "../composerDrop";
import type { QueueWait } from "../heldQueue";
import { holdForSend } from "../sendReceipt";
import { nativeDropPoint } from "../nativeDropPoint";
import { terminalDropBridge } from "../terminalDrop";
import {
  eligibleCredentialProfiles,
} from "../credentialProfiles";
import {
  resolveComposerModel,
  visibleComposerModels,
} from "../claudeComposerModels";
import {
  composerModeAccessLabel,
  usesChatPlaceholder,
  composerPrimaryAction,
  type ComposerInputRoute,
  type ComposerPrimaryAction,
} from "../composerPresentation";
import {
  exitShellModeDraft,
  resolveInputRoute,
} from "../shell";
import { chatModeFor, type ChatMode } from "../modes";
import {
  DRAFT_STASH_LIMIT,
  addStashedDraft,
  browserDraftStashStorage,
  mentionPathsInText,
  readDraftStash,
  removeStashedDraft,
  writeDraftStash,
  type StashedDraft,
} from "../draftStash";
import {
  stepPromptRecall,
  type PromptHistoryEntry,
  type PromptRecall,
} from "../promptHistory";
import type { KeyboardShortcutOverrides } from "../shortcuts";
import { composerKeyAction } from "../surfaceKeys";
import { themePreferences, type ThemePreference } from "../theme";
import { useT, type Translate } from "../i18n/runtime";
import type {
  AgentBackend,
  ApprovalPolicy,
  ChatModel,
  ConversationSummary,
  CredentialProfile,
  ImageAttachment,
  Project,
  QueuedMessage,
  WorkflowMode,
} from "../types";
import type { AcpSessionModes } from "../agentSessions.ts";
import { AcpModeControl } from "./AcpModeControl";
import "./ChatComposer.css";

type ChatComposerProps = {
  /** Marks the root as a region of F6 focus navigation (#283). */
  paneRegion?: boolean;
  conversations: ConversationSummary[];
  references: ConversationSummary[];
  onReferencesChange: (ids: string[]) => void;
  draft: string;
  attachments: ImageAttachment[];
  commands: CommandRegistryEntry[];
  models: ChatModel[];
  directApiModelsAvailable: boolean;
  /** The conversation runs in an agent terminal, not in the chat. */
  inTerminal: boolean;
  agentBackend: AgentBackend | null;
  selectedModel: string;
  resolvedModel: string | null;
  selectedEffort: string;
  fastMode: boolean;
  fastModeAvailable: boolean;
  currentProject: Project | null;
  workspaceId: string | null;
  agentMode: boolean;
  agentModeAvailable: boolean;
  agentModeStatus: string;
  approvalPolicy: ApprovalPolicy;
  /**
   * Why this conversation's access mode cannot change (a guided task pins it
   * read-only). Null when the mode can change.
   */
  accessLockedReason?: string | null;
  workflowMode: WorkflowMode;
  proxyDown: boolean;
  sendPending: boolean;
  steerAvailable: boolean;
  /**
   * False when the running turn belongs to no send of this view (a handoff
   * that a reload reattached). Submit then neither sends nor queues, and
   * the draft stays.
   */
  queueAvailable?: boolean;
  cancelAndRevertPending: boolean;
  stopAndRevertAvailable: boolean;
  stopRequested: boolean;
  canRepeatStop?: boolean;
  queuedMessages: QueuedMessage[];
  /** Why the queue does not go out by itself. Null while it drains. */
  queueWait?: QueueWait | null;
  focusSignal: number;
  dictationSignal: number;
  dictationShortcut: string;
  shortcutOverrides: KeyboardShortcutOverrides;
  /**
   * The draft stash this composer reads (#833); see `draftStashScope`.
   * Without one the stash controls stay hidden.
   */
  stashScope?: string | null;
  /** Bumped by /stash, the palette and the shortcut. */
  stashSignal?: number;
  /**
   * The text of the last stash request. Empty stashes the composer draft,
   * or opens the stash list when there is nothing to stash.
   */
  stashRequestText?: string;
  stashShortcut?: string;
  mentionSeedPaths: string[];
  mentionSeedSignal: number;
  currentConversationId: string | null;
  credentialProfiles: CredentialProfile[];
  credentialProfilesLoaded: boolean;
  credentialProfileId: string | null;
  onDraftChange: (draft: string) => void;
  /** The user deleted the whole draft (true), or wrote again or left the composer (false). */
  onEmptiedChange: (emptied: boolean) => void;
  /** The texts the arrow keys bring back, read when a key needs them. */
  readPromptHistory: () => PromptHistoryEntry[];
  onAttachmentsChange: (next: SetStateAction<ImageAttachment[]>) => void;
  onModelChange: (model: string) => void;
  onEffortChange: (effort: string) => void;
  onFastModeChange: (enabled: boolean) => void;
  onOpenProjectSwitcher: () => void;
  onCommandPaletteOpen: () => void;
  onRunCommand: (command: CommandRegistryEntry, args: string) => Promise<void>;
  /** A promise settles after the change, or after the user declines it. */
  onModeChange: (mode: Exclude<ChatMode, "legacy_restricted">) => void | Promise<unknown>;
  onWorkflowModeChange: (mode: WorkflowMode) => Promise<void>;
  onSteer: (text: string, mentions?: string[]) => Promise<void>;
  onEditQueued: (id: string) => void;
  /** Sends a queue that waits for the user. Without it, only a new message does. */
  onSendQueue?: () => void;
  onRemoveQueued: (id: string) => void;
  onSend: (mentions?: string[], attachments?: ImageAttachment[]) => void;
  onCancel: () => void;
  onCancelAndRevert: () => void;
  onCredentialProfileChange: (
    credentialProfileId: string | null,
    conversation?: ConversationSummary,
  ) => void;
  /** The modes the live ACP agent of this conversation announced. */
  acpModes?: AcpSessionModes | null;
  /** Settles once the agent switched, or rejects with its refusal. */
  onAcpModeChange?: (modeId: string) => Promise<void>;
};

type SlashDraft = {
  commandQuery: string;
  commandName: string;
  args: string;
  hasArgs: boolean;
};

type PaletteItem =
  | { kind: "command"; command: CommandRegistryEntry }
  | {
      kind: "model" | "effort";
      command: CommandRegistryEntry;
      value: string;
      description: string;
    }
  | {
      kind: "theme";
      command: CommandRegistryEntry;
      value: ThemePreference;
      description: string;
    };

type FileMention = {
  token: string;
  path: string;
};

type ProjectFileSearchResult = {
  path: string;
};

const defaultEfforts = ["low", "medium", "high", "xhigh"];

function composerModePresentationLabel(
  workflowMode: WorkflowMode,
  chatMode: ChatMode,
  t: Translate,
) {
  if (workflowMode === "plan") {
    return {
      label: t("Plan · read-only"),
      description: t("Explore and propose a plan without changing files."),
    };
  }
  switch (chatMode) {
    case "chat":
      return {
        label: t("Chat · no tools"),
        description: t("Answer without running project tools."),
      };
    case "sandbox":
      return {
        label: t("Agent · Auto"),
        description: t(
          "Work sandboxed in the workspace without approval prompts. Ask only when more access is needed.",
        ),
      };
    case "on_failure":
      return {
        label: t("Agent · On failure"),
        description: t("Work sandboxed and ask only when a command fails."),
      };
    case "ask":
      return {
        label: t("Agent · Ask first"),
        description: t("Use project tools and confirm write actions."),
      };
    case "full_access":
      return {
        label: t("Agent · Full access"),
        description: t("Use unrestricted machine access without approvals."),
      };
    case "legacy_restricted":
      return {
        label: t("Agent · Restricted"),
        description: t("Legacy policy; choose a current access mode."),
      };
  }
}

function composerModeAccessLabelTranslated(chatMode: ChatMode, t: Translate) {
  switch (composerModeAccessLabel(chatMode)) {
    case "Auto":
      return t("Auto");
    case "On failure":
      return t("On failure");
    case "Ask first":
      return t("Ask first");
    case "Full access":
      return t("Full access");
    case "Restricted (legacy)":
      return t("Restricted (legacy)");
    default:
      return null;
  }
}

function composerPlaceholderLabel(
  model: string,
  workflowMode: WorkflowMode,
  chatMode: ChatMode,
  projectName: string | null,
  t: Translate,
) {
  if (workflowMode === "plan") {
    return projectName
      ? t("Plan work in {project} — no changes will be made", {
          project: projectName,
        })
      : t("Describe what to plan — no changes will be made");
  }
  if (usesChatPlaceholder(chatMode, model)) {
    return projectName
      ? t("Ask about {project} — switch to Agent to use tools", {
          project: projectName,
        })
      : t("Ask anything — choose a project to use repository tools");
  }
  return projectName
    ? t("Describe a task for {project}", { project: projectName })
    : t("Choose a project before using Agent tools");
}

function shellModePresentationLabel(
  projectName: string | null,
  t: Translate,
) {
  return projectName
    ? {
        status: t("direct · no model"),
        placeholder: t("Run in {project} — model bypassed", {
          project: projectName,
        }),
      }
    : {
        status: t("select a project to run"),
        placeholder: t("Select a project before running a command"),
      };
}

function composerPrimaryActionLabel(
  action: ComposerPrimaryAction,
  t: Translate,
): ComposerPrimaryAction {
  return {
    ...action,
    label: translatePrimaryActionLabel(action.label, t),
    ariaLabel: translatePrimaryActionAriaLabel(action.ariaLabel, t),
    disabledReason: action.disabledReason
      ? translatePrimaryActionDisabledReason(action.disabledReason, t)
      : null,
  };
}

function queueNoteLabel(wait: QueueWait | null, t: Translate) {
  switch (wait) {
    case "route":
      return t("The subscription route was not confirmed. Choose a model before sending again.");
    case "first-failed":
      return t("The first message did not send. The queue waits until you send again.");
    case "held":
      return t("The queue waits until you send again.");
    case "terminal":
      return t("Sends when the agent finishes its turn in the terminal.");
    case null:
      return t("Sends after the current response. Press Esc to stop and continue with the next item.");
  }
}

function translatePrimaryActionLabel(source: string, t: Translate) {
  switch (source) {
    case "Run":
      return t("Run");
    case "Run command":
      return t("Run command");
    case "Queue":
      return t("Queue");
    case "Stop":
      return t("Stop");
    case "Send":
      return t("Send");
    default:
      return source;
  }
}

function translatePrimaryActionAriaLabel(source: string, t: Translate) {
  switch (source) {
    case "Run slash command":
      return t("Run slash command");
    case "Run direct shell command":
      return t("Run direct shell command");
    case "Queue message after the current response":
      return t("Queue message after the current response");
    case "Stop response":
      return t("Stop response");
    case "Send message":
      return t("Send message");
    default:
      return source;
  }
}

function translatePrimaryActionDisabledReason(source: string, t: Translate) {
  switch (source) {
    case "Wait while Halv stops and reverts the current turn.":
      return t("Wait while Halv stops and reverts the current turn.");
    case "Remove image attachments before running a slash command.":
      return t("Remove image attachments before running a slash command.");
    case "Direct shell commands cannot include image attachments.":
      return t("Direct shell commands cannot include image attachments.");
    case "Type a command after !, or press Escape to leave shell mode.":
      return t("Type a command after !, or press Escape to leave shell mode.");
    case "Choose a project before running a direct shell command.":
      return t("Choose a project before running a direct shell command.");
    case "The proxy is unavailable. Run /restart-proxy or open Settings.":
      return t("The proxy is unavailable. Run /restart-proxy or open Settings.");
    case "Type a message or attach an image first.":
      return t("Type a message or attach an image first.");
    default:
      return source;
  }
}

function responseOptionsDisplayLabel(
  modelLabel: string,
  effort: string,
  fastMode: boolean,
  credentialProfileId: string | null,
  profiles: CredentialProfile[],
  t: Translate,
) {
  const base = fastMode
    ? t("{model} · {effort} · Fast", {
        model: modelLabel,
        effort: reasoningEffortLabel(effort, t),
      })
    : t("{model} · {effort}", {
        model: modelLabel,
        effort: reasoningEffortLabel(effort, t),
      });
  if (!credentialProfileId) {
    return base;
  }
  const profile = profiles.find((item) => item.id === credentialProfileId);
  return t("{options} · {profile}", {
    options: base,
    profile: profile?.name ?? t("Unknown profile"),
  });
}

function credentialProfilePinNoticeLabel(
  credentialProfileId: string | null,
  profiles: CredentialProfile[],
  t: Translate,
) {
  if (!credentialProfileId) {
    return null;
  }
  const profile = profiles.find((item) => item.id === credentialProfileId);
  if (!profile) {
    return t(
      "Pinned profile {profileId} is removed — requests will fail until you change it",
      { profileId: credentialProfileId },
    );
  }
  if (profile.status === "active") {
    return null;
  }
  return t(
    "Pinned profile {name} is {status} — requests will fail until you change it",
    {
      name: profile.name,
      status: credentialProfileStatusLabel(profile, true, t),
    },
  );
}

export function ChatComposer({
  paneRegion = false,
  conversations,
  references,
  onReferencesChange,
  draft,
  attachments,
  commands,
  models,
  directApiModelsAvailable,
  inTerminal,
  agentBackend,
  selectedModel,
  resolvedModel,
  selectedEffort,
  fastMode,
  fastModeAvailable,
  currentProject,
  workspaceId,
  agentMode,
  agentModeAvailable,
  agentModeStatus,
  approvalPolicy,
  accessLockedReason = null,
  workflowMode,
  proxyDown,
  sendPending,
  steerAvailable,
  queueAvailable = true,
  cancelAndRevertPending,
  stopAndRevertAvailable,
  stopRequested,
  canRepeatStop,
  queuedMessages,
  queueWait = null,
  focusSignal,
  dictationSignal,
  dictationShortcut,
  shortcutOverrides,
  stashScope = null,
  stashSignal = 0,
  stashRequestText = "",
  stashShortcut = "",
  mentionSeedPaths,
  mentionSeedSignal,
  readPromptHistory,
  currentConversationId,
  credentialProfiles,
  credentialProfilesLoaded,
  credentialProfileId,
  onDraftChange,
  onEmptiedChange,
  onAttachmentsChange,
  onModelChange,
  onEffortChange,
  onFastModeChange,
  onOpenProjectSwitcher,
  onCommandPaletteOpen,
  onRunCommand,
  onModeChange,
  onWorkflowModeChange,
  onSteer,
  onEditQueued,
  onSendQueue,
  onRemoveQueued,
  onSend,
  onCancel,
  onCancelAndRevert,
  onCredentialProfileChange,
  acpModes = null,
  onAcpModeChange,
}: ChatComposerProps) {
  const t = useT();
  const [selectedPaletteIndex, setSelectedPaletteIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [dismissedDraft, setDismissedDraft] = useState<string | null>(null);
  const slashPaletteOpenRef = useRef(false);
  const sendPendingFlipAtRef = useRef(0);
  const prevSendPendingRef = useRef(sendPending);
  const [commandError, setCommandError] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [dictationError, setDictationError] = useState<string | null>(null);
  const [steerError, setSteerError] = useState<string | null>(null);
  const [steerPending, setSteerPending] = useState(false);
  const [credentialProfileError, setCredentialProfileError] = useState<
    string | null
  >(null);
  const [credentialProfilePending, setCredentialProfilePending] =
    useState(false);
  const [acpModeError, setAcpModeError] = useState<string | null>(null);
  const [dictationListening, setDictationListening] = useState(false);
  const dictationRef = useRef<DictationRecognition | null>(null);
  const dictationBaseRef = useRef("");
  const lastDictationSignalRef = useRef(dictationSignal);
  const stashStorage = useMemo(() => browserDraftStashStorage(), []);
  const [stashedDrafts, setStashedDrafts] = useState<StashedDraft[]>(() =>
    stashScope ? readDraftStash(stashStorage, stashScope) : [],
  );
  const [stashOpen, setStashOpen] = useState(false);
  const [stashError, setStashError] = useState<string | null>(null);
  const [restoreConfirmId, setRestoreConfirmId] = useState<string | null>(
    null,
  );
  // A mount reads the current signal, so an old request never replays.
  const lastStashSignalRef = useRef(stashSignal);
  // A `/stash <text>` that the stash refused: the command's own clear puts
  // the text back instead of emptying the composer.
  const refusedStashTextRef = useRef<string | null>(null);
  const stashPanelId = useId();
  const [draggingImages, setDraggingImages] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const latestDraftRef = useRef(draft);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerDropZoneRef = useRef<HTMLDivElement>(null);
  const nativePathDropRef = useRef<(paths: string[]) => void>(() => undefined);
  const attachmentConversationIdRef = useRef(currentConversationId);
  const attachmentListRef = useRef(attachments);
  attachmentConversationIdRef.current = currentConversationId;
  attachmentListRef.current = attachments;
  const [cursorPosition, setCursorPosition] = useState(draft.length);
  const [promptRecall, setPromptRecall] = useState<PromptRecall | null>(null);
  // A recalled text opens no menu, so the arrows can go on through the history.
  const recalling = promptRecall !== null && promptRecall.text === draft;
  const [fileMentionResults, setFileMentionResults] = useState<
    ProjectFileSearchResult[]
  >([]);
  const [fileMentionLoading, setFileMentionLoading] = useState(false);
  const [fileMentionError, setFileMentionError] = useState<string | null>(null);
  const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const lastAgentModeByConversationRef = useRef(
    new Map<string, Exclude<ChatMode, "chat" | "legacy_restricted">>(),
  );
  const hintsId = useId();
  const primaryHelpId = useId();
  const [responseMenuOpen, setResponseMenuOpen] = useState(false);
  const responseMenuRef = useRef<HTMLDivElement>(null);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(
    null,
  );
  const [fileMentions, setFileMentions] = useState<FileMention[]>([]);
  const fileMentionsRef = useRef<FileMention[]>([]);
  const fileMentionsByConversationRef = useRef(
    new Map<string, FileMention[]>(),
  );
  const mentionConversationIdRef = useRef(currentConversationId);
  fileMentionsRef.current = fileMentions;
  nativePathDropRef.current = (paths) => {
    void handleNativePathDrop(paths);
  };
  const visibleModels = useMemo(
    () =>
      visibleComposerModels(models, {
        inTerminal,
        agentBackend,
        directApiModelsAvailable,
      }),
    [agentBackend, directApiModelsAvailable, models, inTerminal],
  );
  const selectedModelInfo = resolveComposerModel(
    visibleModels,
    models,
    selectedModel,
  );
  const nativeModels = visibleModels.filter((model) => !model.agentBackend);
  const sessionModelGroups = Array.from(
    visibleModels
      .filter((model) => model.agentBackend)
      .reduce((groups, model) => {
        const label = model.modelGroup ?? t("Agent CLI");
        groups.set(label, [...(groups.get(label) ?? []), model]);
        return groups;
      }, new Map<string, ChatModel[]>()),
  );
  const selectedProvider = selectedModelInfo?.provider;
  const eligibleProfiles = eligibleCredentialProfiles(
    credentialProfiles,
    selectedProvider,
  );
  const pinnedProfile = credentialProfileId
    ? credentialProfiles.find((profile) => profile.id === credentialProfileId) ??
      null
    : null;
  const pinnedProfileIsEligible = eligibleProfiles.some(
    (profile) => profile.id === credentialProfileId,
  );
  // A new profile can have no model: no API key and no signed-in CLI. The
  // app then shows its "Not connected" state, and the composer has no model
  // to show.
  const responseOptionsLabel = selectedModelInfo
    ? responseOptionsDisplayLabel(
        selectedModelInfo.label,
        selectedEffort,
        fastMode,
        credentialProfileId,
        credentialProfiles,
        t,
      )
    : null;
  const credentialProfileNotice = credentialProfilesLoaded
    ? credentialProfilePinNoticeLabel(
        credentialProfileId,
        credentialProfiles,
        t,
      )
    : null;
  const chatMode = chatModeFor(agentMode, approvalPolicy);
  const conversationModeKey = currentConversationId ?? "new-thread";
  const accessLocked = accessLockedReason !== null;
  const accessLabel = accessLocked && chatMode !== "chat"
    ? t("Read-only")
    : composerModeAccessLabelTranslated(chatMode, t);
  // Agent access needs a project and the sandbox. Without them every Agent
  // option stays visible but disabled, with the reason.
  const agentAccessUnavailableReason = !currentProject
    ? t("Choose a project before enabling Agent tools.")
    : !agentModeAvailable
      ? agentModeStatus
      : null;
  const inputRoute = useMemo(
    () =>
      workflowMode === "plan"
        ? ({ kind: "chat" } as const)
        : resolveInputRoute(draft, currentProject?.id ?? null),
    [currentProject?.id, draft, workflowMode],
  );
  const shellMode = inputRoute.kind !== "chat";
  const shellPresentation = useMemo(
    () => shellModePresentationLabel(currentProject?.name ?? null, t),
    [currentProject?.name, t],
  );
  const slashDraft = useMemo(
    () => (shellMode ? null : parseSlashDraft(draft)),
    [draft, shellMode],
  );
  const submissionHeld = sendPending && !queueAvailable;
  const slashActive =
    slashDraft !== null && !slashDismissed && !submissionHeld && !recalling;
  // A slash command is an action, not text to keep for later.
  const draftStashable =
    stashScope !== null && draft.trim().length > 0 && slashDraft === null;
  const presentationRoute: ComposerInputRoute =
    inputRoute.kind === "blocked_shell"
      ? inputRoute.reason === "empty_command"
        ? "blocked-empty-shell"
        : "blocked-project-shell"
      : inputRoute.kind;
  const modePresentation = composerModePresentationLabel(
    workflowMode,
    chatMode,
    t,
  );
  const placeholder = shellMode
    ? shellPresentation.placeholder
    : composerPlaceholderLabel(
        selectedModel,
        workflowMode,
        chatMode,
        currentProject?.name ?? null,
        t,
      );
  const composerEmpty =
    !draft.trim() && attachments.length === 0 && references.length === 0;
  const action = composerPrimaryAction({
    attachmentCount: attachments.length,
    cancelAndRevertPending,
    hasText: draft.trim().length > 0 || references.length > 0,
    inputRoute: presentationRoute,
    proxyDown,
    queueAvailable,
    sendPending,
    slashCommand: slashDraft !== null,
    steerAvailable,
  });
  const primaryAction = composerPrimaryActionLabel(action, t);
  const primaryDisabledReason =
    steerPending
      ? t("Halv is steering the current response.")
      : primaryAction.kind === "stop" && stopRequested
        ? t("Halv is stopping the current response.")
        : primaryAction.disabledReason;
  const emptySend = !steerPending &&
    action.disabledReason === "Type a message or attach an image first.";
  latestDraftRef.current = draft;
  const mentionToken = useMemo(
    () =>
      slashDraft || shellMode || recalling
        ? null
        : mentionTokenAt(draft, cursorPosition),
    [cursorPosition, draft, recalling, shellMode, slashDraft],
  );
  const referenceIds = references.map((row) => row.id);
  const threadResults = mentionToken
    ? mentionCandidates(
        conversations,
        currentProject?.id ?? null,
        currentConversationId,
        mentionToken.query,
        referenceIds,
      ).slice(0, 6)
    : [];
  const multiword = mentionToken !== null && /\s/.test(mentionToken.query);
  const mentionActive = mentionToken !== null && dismissedMentionKey !== mentionToken.key &&
    (!multiword || threadResults.length > 0);
  const mentionResults = multiword ? threadResults : [...threadResults, ...fileMentionResults];
  const showSubmitHint = primaryAction.kind !== "stop" && !mentionActive;
  const showSlashHint = !shellMode && !submissionHeld && commands.length > 0;
  const paletteItems = useMemo(
    () =>
      buildPaletteItems(
        slashDraft,
        slashActive,
        commands,
        visibleModels,
        selectedModelInfo,
        t,
      ),
    [commands, selectedModelInfo, slashActive, slashDraft, t, visibleModels],
  );

  useEffect(() => {
    setSelectedPaletteIndex(0);
  }, [draft, paletteItems.length]);

  useEffect(() => {
    const opened = slashActive && !slashPaletteOpenRef.current;
    slashPaletteOpenRef.current = slashActive;
    if (opened) {
      onCommandPaletteOpen();
    }
  }, [onCommandPaletteOpen, slashActive]);

  useEffect(() => {
    setSelectedMentionIndex(0);
  }, [mentionToken?.key, threadResults.length]);

  useEffect(() => {
    if (!slashDraft) {
      setSlashDismissed(false);
      setDismissedDraft(null);
      setCommandError(null);
    }
  }, [slashDraft]);

  useEffect(() => {
    if (slashDismissed && dismissedDraft !== null && draft !== dismissedDraft) {
      setSlashDismissed(false);
      setDismissedDraft(null);
    }
  }, [dismissedDraft, draft, slashDismissed]);

  useEffect(() => {
    if (dismissedMentionKey && mentionToken?.key !== dismissedMentionKey) {
      setDismissedMentionKey(null);
    }
  }, [dismissedMentionKey, mentionToken?.key]);

  useEffect(() => {
    const previousConversationId = mentionConversationIdRef.current;
    if (previousConversationId === currentConversationId) {
      return;
    }
    if (previousConversationId) {
      fileMentionsByConversationRef.current.set(
        previousConversationId,
        fileMentionsRef.current,
      );
    }
    mentionConversationIdRef.current = currentConversationId;
    const restoredMentions = currentConversationId
      ? (fileMentionsByConversationRef.current.get(currentConversationId) ??
        (previousConversationId === null ? fileMentionsRef.current : []))
      : [];
    const visibleMentions = restoredMentions.filter((mention) =>
      draft.includes(mention.token),
    );
    if (currentConversationId) {
      fileMentionsByConversationRef.current.set(
        currentConversationId,
        visibleMentions,
      );
    }
    setFileMentions(visibleMentions);
  }, [currentConversationId]);

  useEffect(() => {
    setFileMentions((current) =>
      current.filter((mention) => draft.includes(mention.token)),
    );
  }, [draft]);

  useEffect(() => {
    if (!mentionActive || !mentionToken || multiword) {
      setFileMentionResults([]);
      setFileMentionLoading(false);
      setFileMentionError(null);
      return;
    }
    if (!currentProject) {
      setFileMentionResults([]);
      setFileMentionLoading(false);
      setFileMentionError(null);
      return;
    }

    let cancelled = false;
    setFileMentionResults([]);
    setFileMentionLoading(true);
    setFileMentionError(null);
    const timer = window.setTimeout(() => {
      ipc.project.searchFiles({
        projectId: currentProject.id,
        workspaceId,
        query: mentionToken.query,
      })
        .then((results) => {
          if (!cancelled) {
            setFileMentionResults(results);
          }
        })
        .catch((error) => {
          if (!cancelled) {
            setFileMentionResults([]);
            setFileMentionError(error instanceof Error ? error.message : String(error));
          }
        })
        .finally(() => {
          if (!cancelled) {
            setFileMentionLoading(false);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [currentProject, mentionActive, mentionToken, multiword, workspaceId]);

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }

    const maxHeight = 8 * 24;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [draft]);

  useEffect(() => {
    if (prevSendPendingRef.current && !sendPending) {
      sendPendingFlipAtRef.current = Date.now();
    }
    prevSendPendingRef.current = sendPending;
  }, [sendPending]);

  useEffect(() => {
    if (focusSignal === 0) {
      return;
    }
    window.requestAnimationFrame(() => {
      // The first click of a double click on a tab asks for this focus, and
      // the second click can open the rename field before this frame.
      if (document.activeElement?.closest('[data-tab-rename-input="true"]')) return;
      textareaRef.current?.focus();
    });
  }, [focusSignal]);

  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) {
      return;
    }

    let disposed = false;
    let unlisten: (() => void) | undefined;
    let nativeDragHasImages = false;
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          const payload = event.payload;
          if (payload.type === "leave") {
            nativeDragHasImages = false;
            setDraggingImages(false);
            return;
          }

          const dropZone = composerDropZoneRef.current;
          const position = nativeDropPoint(payload.position);
          const bounds = dropZone?.getBoundingClientRect();
          const inside = Boolean(
            bounds &&
              position.x >= bounds.left &&
              position.x <= bounds.right &&
              position.y >= bounds.top &&
              position.y <= bounds.bottom,
          );

          // A terminal pane under the pointer takes the drop instead.
          const overTerminal =
            !inside && terminalDropBridge.targetAt(position.x, position.y) !== null;

          if (payload.type === "enter") {
            nativeDragHasImages =
              partitionDroppedPaths(payload.paths).imagePaths.length > 0;
            setDraggingImages(nativeDragHasImages && !overTerminal);
            return;
          }
          if (payload.type === "drop") {
            const acceptedPaths = overTerminal
              ? []
              : acceptedNativeDropPaths(payload.paths, inside);
            nativeDragHasImages = false;
            setDraggingImages(false);
            if (acceptedPaths.length > 0) {
              nativePathDropRef.current(acceptedPaths);
            }
            return;
          }
          setDraggingImages(nativeDragHasImages && !overTerminal);
        })
        .then((stopListening) => {
          if (disposed) {
            stopListening();
          } else {
            unlisten = stopListening;
          }
        })
        .catch(() => {
          setDraggingImages(false);
        });
    } catch {
      setDraggingImages(false);
    }

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (
      dictationSignal === 0 ||
      dictationSignal === lastDictationSignalRef.current
    ) {
      return;
    }
    lastDictationSignalRef.current = dictationSignal;
    toggleDictation();
  }, [dictationSignal]);

  useEffect(() => {
    setStashedDrafts(stashScope ? readDraftStash(stashStorage, stashScope) : []);
    setStashOpen(false);
    setStashError(null);
    setRestoreConfirmId(null);
  }, [stashScope, stashStorage]);

  useEffect(() => {
    if (stashSignal === lastStashSignalRef.current) {
      return;
    }
    lastStashSignalRef.current = stashSignal;
    const requestText = stashRequestText.trim();
    if (requestText) {
      if (stashEntry(requestText, mentionPathsInText(requestText))) {
        cancelDictation();
      } else {
        // The command clears the composer when it returns, which can come
        // before or after this effect: put the text back now, and again
        // when the command clears it.
        refusedStashTextRef.current = requestText;
        restoreComposerText(requestText);
      }
    } else if (draftStashable) {
      stashCurrentDraft();
    } else {
      setStashOpen(true);
    }
  }, [stashSignal]);

  useEffect(
    () => () => {
      dictationRef.current?.abort();
      dictationRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!modeMenuOpen && !responseMenuOpen) {
      return;
    }
    function closeComposerMenus(event: PointerEvent) {
      if (
        event.target instanceof Node &&
        !modeMenuRef.current?.contains(event.target) &&
        !responseMenuRef.current?.contains(event.target)
      ) {
        setModeMenuOpen(false);
        setResponseMenuOpen(false);
      }
    }
    function closeComposerMenusOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setModeMenuOpen(false);
        setResponseMenuOpen(false);
      }
    }
    document.addEventListener("pointerdown", closeComposerMenus);
    document.addEventListener("keydown", closeComposerMenusOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeComposerMenus);
      document.removeEventListener("keydown", closeComposerMenusOnEscape);
    };
  }, [modeMenuOpen, responseMenuOpen]);

  useEffect(() => {
    setModeMenuOpen(false);
  }, [chatMode, currentConversationId, sendPending, workflowMode]);

  useEffect(() => {
    if (chatMode !== "chat" && chatMode !== "legacy_restricted") {
      lastAgentModeByConversationRef.current.set(conversationModeKey, chatMode);
    }
  }, [chatMode, conversationModeKey]);

  useEffect(() => {
    setCredentialProfileError(null);
    setAcpModeError(null);
  }, [currentConversationId]);

  useEffect(() => {
    if (shellMode) {
      setResponseMenuOpen(false);
    }
  }, [shellMode]);

  useEffect(() => {
    if (mentionSeedSignal === 0) {
      return;
    }
    setFileMentions(
      mentionSeedPaths.map((path) => ({
        token: `@{${path}}`,
        path,
      })),
    );
  }, [mentionSeedPaths, mentionSeedSignal]);

  function focusTextarea() {
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function stopDictation() {
    dictationRef.current?.stop();
  }

  /** Ends dictation and drops its pending results, so a late result does not
   *  write the text that was just stashed or replaced back. */
  function cancelDictation() {
    const recognition = dictationRef.current;
    if (!recognition) {
      return;
    }
    dictationRef.current = null;
    setDictationListening(false);
    try {
      recognition.abort();
    } catch {}
  }

  function toggleDictation() {
    if (dictationRef.current) {
      stopDictation();
      return;
    }
    if (shellMode) {
      setDictationError(
        t("Dictation is available for chat prompts, not direct shell commands."),
      );
      return;
    }
    const recognition = createDictationRecognition();
    if (!recognition) {
      setDictationError(
        t(
          "Speech dictation is unavailable in this webview. You can still use system dictation in the message field.",
        ),
      );
      return;
    }
    dictationBaseRef.current = draft;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || "en-US";
    recognition.onresult = (event) => {
      if (dictationRef.current !== recognition) {
        return;
      }
      const { finalText, interimText } = dictationTranscript(event.results);
      onDraftChange(
        appendDictation(dictationBaseRef.current, finalText, interimText),
      );
    };
    recognition.onerror = (event) => {
      if (dictationRef.current !== recognition) {
        return;
      }
      dictationRef.current = null;
      setDictationListening(false);
      try {
        recognition.abort();
      } catch {}
      if (event.error !== "aborted") {
        setDictationError(
          event.error === "not-allowed"
            ? t(
                "Microphone access was denied. Allow microphone access for Halv in system settings.",
              )
            : t("Dictation stopped: {message}", {
                message: event.message || event.error,
              }),
        );
      }
    };
    recognition.onend = () => {
      if (dictationRef.current === recognition) {
        dictationRef.current = null;
        setDictationListening(false);
      }
    };
    dictationRef.current = recognition;
    setDictationError(null);
    setDictationListening(true);
    focusTextarea();
    try {
      recognition.start();
    } catch (error) {
      dictationRef.current = null;
      setDictationListening(false);
      setDictationError(
        error instanceof Error
          ? error.message
          : t("Could not start dictation."),
      );
    }
  }

  function currentMentionPaths() {
    return fileMentions
      .filter((mention) => draft.includes(mention.token))
      .map((mention) => mention.path);
  }

  function saveStash(list: StashedDraft[]) {
    setStashedDrafts(list);
    if (stashScope) {
      writeDraftStash(stashStorage, stashScope, list);
    }
  }

  function newStashEntry(text: string, mentions: string[]): StashedDraft {
    return {
      id:
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      text,
      mentions,
      referenceIds: text === draft ? referenceIds : [],
      stashedAt: Date.now(),
    };
  }

  /** Adds a text to the stash. A full stash keeps it out and says why. */
  function stashEntry(text: string, mentions: string[]) {
    if (!stashScope) {
      return false;
    }
    const result = addStashedDraft(
      stashedDrafts,
      newStashEntry(text, mentions),
    );
    if (!result.ok) {
      if (result.reason === "full") {
        setStashError(
          t(
            "The stash holds {count} drafts. Delete one to stash another.",
            { count: DRAFT_STASH_LIMIT },
          ),
        );
        setStashOpen(true);
      }
      return false;
    }
    saveStash(result.list);
    setStashError(null);
    return true;
  }

  function restoreComposerText(text: string) {
    onDraftChange(text);
    setFileMentions(
      mentionPathsInText(text).map((path) => ({ token: `@{${path}}`, path })),
    );
    focusTextarea();
  }

  function editQueuedMessage(id: string) {
    cancelDictation();
    setPromptRecall(null);
    onEditQueued(id);
  }

  function stashCurrentDraft() {
    if (!draftStashable) {
      return;
    }
    if (stashEntry(draft, currentMentionPaths())) {
      cancelDictation();
      onReferencesChange([]);
      onDraftChange("");
      setFileMentions([]);
      setRestoreConfirmId(null);
      focusTextarea();
    }
  }

  function applyStashedDraft(entry: StashedDraft) {
    cancelDictation();
    onReferencesChange(entry.referenceIds ?? []);
    onDraftChange(entry.text);
    setFileMentions(
      entry.mentions.map((path) => ({ token: `@{${path}}`, path })),
    );
    setRestoreConfirmId(null);
    setStashOpen(false);
    setStashError(null);
    focusTextarea();
  }

  /**
   * Puts a stashed draft back in the composer. Text already there is never
   * overwritten: it asks first, then stashes that text in its place.
   */
  function restoreStashedDraft(entry: StashedDraft, confirmed = false) {
    const remaining = removeStashedDraft(stashedDrafts, entry.id);
    if (!draft.trim()) {
      saveStash(remaining);
      applyStashedDraft(entry);
      return;
    }
    if (!confirmed) {
      setRestoreConfirmId(entry.id);
      return;
    }
    const result = addStashedDraft(
      remaining,
      newStashEntry(draft, currentMentionPaths()),
    );
    if (!result.ok) {
      return;
    }
    saveStash(result.list);
    applyStashedDraft(entry);
  }

  function deleteStashedDraft(id: string) {
    saveStash(removeStashedDraft(stashedDrafts, id));
    setStashError(null);
    if (restoreConfirmId === id) {
      setRestoreConfirmId(null);
    }
  }

  function updateCursorFromTextarea(textarea: HTMLTextAreaElement) {
    setCursorPosition(textarea.selectionStart ?? textarea.value.length);
  }

  function handleDraftChange(event: React.ChangeEvent<HTMLTextAreaElement>) {
    if (dictationRef.current) {
      dictationRef.current.stop();
    }
    setPromptRecall(null);
    onDraftChange(event.target.value);
    onEmptiedChange(event.target.value === "");
    updateCursorFromTextarea(event.target);
  }

  function handleBlur(event: React.FocusEvent<HTMLFormElement>) {
    // The field keeps its focus when only the window loses it.
    const windowBlur = document.activeElement === event.target;
    if (!windowBlur && !event.currentTarget.contains(event.relatedTarget)) onEmptiedChange(false);
  }

  function recallPrompt(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    if (
      (event.key !== "ArrowUp" && event.key !== "ArrowDown") ||
      event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
      event.nativeEvent.isComposing ||
      selectionStart !== selectionEnd ||
      // Inside a recalled text the arrows move the caret.
      (selectionEnd !== 0 && selectionEnd !== value.length)
    ) {
      return false;
    }
    const step = stepPromptRecall(
      readPromptHistory(),
      promptRecall,
      draft,
      event.key === "ArrowUp" ? "older" : "newer",
    );
    if (!step) return false;
    event.preventDefault();
    cancelDictation();
    const { text, mentions } = step.entry;
    // The caret must be in place before the next key, which can come in the
    // same frame. A later move would undo what that key did.
    flushSync(() => {
      setPromptRecall(step.recall);
      onDraftChange(text);
      setCursorPosition(text.length);
      setFileMentions(mentions.map((path) => ({ token: `@{${path}}`, path })));
    });
    textareaRef.current?.setSelectionRange(text.length, text.length);
    return true;
  }

  function handleTextareaSelect(event: React.SyntheticEvent<HTMLTextAreaElement>) {
    updateCursorFromTextarea(event.currentTarget);
  }

  function selectMention(result: ProjectFileSearchResult | ConversationSummary) {
    if (!mentionToken) return;
    if ("id" in result) {
      const { start, end } = mentionToken;
      onReferencesChange([...referenceIds, result.id]);
      onDraftChange(draft.slice(0, start) + draft.slice(end));
      setCursorPosition(start);
      window.requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(start, start);
      });
      return;
    }

    const token = `@{${result.path}}`;
    const nextDraft = `${draft.slice(0, mentionToken.start)}${token} ${draft.slice(
      mentionToken.end,
    )}`;
    const nextCursor = mentionToken.start + token.length + 1;
    onDraftChange(nextDraft);
    setCursorPosition(nextCursor);
    setFileMentions((current) => [
      ...current.filter((mention) => mention.path !== result.path),
      { token, path: result.path },
    ]);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      textarea.setSelectionRange(nextCursor, nextCursor);
    });
  }

  async function selectComposerMode(
    nextWorkflowMode: WorkflowMode,
    nextChatMode?: Exclude<ChatMode, "legacy_restricted">,
  ) {
    setModeMenuOpen(false);
    if (workflowMode !== nextWorkflowMode) {
      await onWorkflowModeChange(nextWorkflowMode);
    }
    if (nextChatMode && chatMode !== nextChatMode) {
      // Full access asks first. The question keeps the focus until it closes.
      await onModeChange(nextChatMode);
    }
    focusTextarea();
  }

  function selectAgentSegment() {
    if (!currentProject || !agentModeAvailable || sendPending || accessLocked) {
      return;
    }
    const effectiveMode = chatModeFor(true, approvalPolicy);
    const fallbackMode =
      effectiveMode === "legacy_restricted" ? "ask" : effectiveMode;
    const nextMode =
      lastAgentModeByConversationRef.current.get(conversationModeKey) ??
      fallbackMode;
    void selectComposerMode("default", nextMode);
  }

  async function executeCommand(command: CommandRegistryEntry, args: string) {
    refusedStashTextRef.current = null;
    try {
      await onRunCommand(command, args);
      const refusedStashText = refusedStashTextRef.current;
      refusedStashTextRef.current = null;
      if (refusedStashText !== null) {
        restoreComposerText(refusedStashText);
      } else {
        onDraftChange("");
      }
      setCommandError(null);
      setSlashDismissed(false);
      setDismissedDraft(null);
      focusTextarea();
    } catch (error) {
      setCommandError(error instanceof Error ? error.message : String(error));
    }
  }

  async function executePaletteItem(item: PaletteItem) {
    if (item.kind === "command") {
      if (item.command.argsHint && !slashDraft?.hasArgs) {
        onDraftChange(`/${item.command.name} `);
        focusTextarea();
        return;
      }
      await executeCommand(
        item.command,
        slashDraft?.commandName === item.command.name ? slashDraft.args : "",
      );
      return;
    }

    await executeCommand(item.command, item.value);
  }

  async function executeDraftCommand() {
    if (!slashDraft) {
      return;
    }

    const selectedItem = paletteItems[selectedPaletteIndex];
    if (selectedItem && selectedItem.kind !== "command") {
      await executePaletteItem(selectedItem);
      return;
    }

    const command = commands.find(
      (item) =>
        item.name.toLowerCase() === slashDraft.commandName.toLowerCase(),
    );
    if (command) {
      await executeCommand(command, slashDraft.args);
      return;
    }

    if (selectedItem) {
      await executePaletteItem(selectedItem);
      return;
    }

    setCommandError(
      t("Unknown command: /{command}", {
        command: slashDraft.commandName,
      }),
    );
  }

  async function addImageFiles(files: Iterable<File>) {
    if (shellMode) {
      setAttachmentError(
        t(
          "Image attachments are only available for chat messages, not shell commands.",
        ),
      );
      return;
    }
    const conversationIdAtStart = attachmentConversationIdRef.current;
    const attachmentsAtStart = attachmentListRef.current;
    try {
      const next = await appendImageFiles(attachmentsAtStart, files);
      if (
        attachmentConversationIdRef.current !== conversationIdAtStart ||
        attachmentListRef.current !== attachmentsAtStart
      ) {
        return;
      }
      attachmentListRef.current = next;
      onAttachmentsChange(next);
      setAttachmentError(null);
    } catch (error) {
      setAttachmentError(
        error instanceof Error
          ? error.message
          : t("Could not attach that image."),
      );
    }
  }

  function removeImageAttachment(id: string) {
    const next = attachmentListRef.current.filter(
      (attachment) => attachment.id !== id,
    );
    attachmentListRef.current = next;
    onAttachmentsChange(next);
    setAttachmentError(null);
  }

  function handlePaste(event: React.ClipboardEvent<HTMLTextAreaElement>) {
    const images = Array.from(event.clipboardData.items)
      .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((file): file is File => file !== null);
    if (images.length === 0) {
      return;
    }
    event.preventDefault();
    void addImageFiles(images);
  }

  function handleImageDrop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDraggingImages(false);
    if (event.dataTransfer.files.length > 0) {
      void addImageFiles(event.dataTransfer.files);
    }
  }

  async function handleNativePathDrop(paths: string[]) {
    const { imagePaths, mentionPaths } = partitionDroppedPaths(paths);
    if (mentionPaths.length > 0) {
      insertNativePathMentions(mentionPaths);
    }
    if (imagePaths.length === 0) {
      return;
    }
    if (shellMode) {
      setAttachmentError(
        t(
          "Image attachments are only available for chat messages, not shell commands.",
        ),
      );
      return;
    }

    const conversationIdAtStart = attachmentConversationIdRef.current;
    const attachmentsAtStart = attachmentListRef.current;
    let next = attachmentsAtStart;
    const additions: ImageAttachmentData[] = [];
    let firstError: string | null = null;
    for (let index = 0; index < imagePaths.length; index += 1) {
      if (next.length >= MAX_IMAGE_ATTACHMENTS_PER_MESSAGE) {
        firstError ??= t("Attach at most {count} images to one message.", {
          count: MAX_IMAGE_ATTACHMENTS_PER_MESSAGE,
        });
        break;
      }
      try {
        const image = await ipc.composer.readDroppedImage({ path: imagePaths[index] });
        const merged = mergeImageAttachments(next, [image]);
        if (merged.firstError) {
          firstError ??= merged.firstError;
        } else {
          next = merged.attachments;
          additions.push(image);
        }
      } catch (error) {
        firstError ??= error instanceof Error ? error.message : String(error);
      }
    }
    if (attachmentConversationIdRef.current !== conversationIdAtStart) {
      if (firstError) {
        setAttachmentError(firstError);
      }
      return;
    }
    if (attachmentListRef.current !== attachmentsAtStart) {
      const merged = mergeImageAttachments(
        attachmentListRef.current,
        additions,
      );
      next = merged.attachments;
      firstError ??= merged.firstError;
    }
    if (next !== attachmentListRef.current) {
      attachmentListRef.current = next;
      onAttachmentsChange(next);
    }
    setAttachmentError(firstError);
  }

  function insertNativePathMentions(paths: string[]) {
    const insertion = insertDroppedFileMentions(
      draft,
      cursorPosition,
      paths,
      currentProject?.rootPath ?? null,
    );
    if (insertion.mentions.length === 0) {
      return;
    }
    onDraftChange(insertion.draft);
    setCursorPosition(insertion.cursor);
    setFileMentions((current) => [
      ...current.filter(
        (mention) =>
          !insertion.mentions.some((inserted) => inserted.path === mention.path),
      ),
      ...insertion.mentions,
    ]);
    window.requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (!textarea) {
        return;
      }
      textarea.focus();
      textarea.setSelectionRange(insertion.cursor, insertion.cursor);
    });
  }

  async function submitDraft() {
    // Keep the draft. Only Stop applies while this turn holds the chat.
    if (submissionHeld) return;
    if (primaryDisabledReason) return;
    if (references.length && (shellMode || slashDraft)) {
      setAttachmentError(t("Remove conversation references before running a command."));
      return;
    }
    if (slashDraft) {
      if (attachments.length > 0) {
        setAttachmentError(
          t("Remove image attachments before running a slash command."),
        );
        return;
      }
      await executeDraftCommand();
      return;
    }

    if (inputRoute.kind === "blocked_shell") {
      return;
    }

    if (inputRoute.kind === "shell" && attachments.length > 0) {
      setAttachmentError(
        t(
          "Image attachments are only available for chat messages, not shell commands.",
        ),
      );
      return;
    }

    const trimmed = draft.trim();
    if (sendPending && primaryAction.kind === "steer") {
      const submittedDraft = draft;
      setSteerError(null);
      setSteerPending(true);
      const receipt = holdForSend({
        discard() {
          const latestDraft = latestDraftRef.current;
          if (latestDraft === submittedDraft) {
            onDraftChange("");
          } else if (latestDraft.startsWith(submittedDraft)) {
            onDraftChange(latestDraft.slice(submittedDraft.length));
          }
          setFileMentions([]);
        },
      });
      try {
        await onSteer(trimmed, currentMentionPaths());
        receipt.stored();
      } catch (error) {
        setSteerError(errorMessage(error));
      } finally {
        setSteerPending(false);
      }
      return;
    }
    onSend(currentMentionPaths(), attachments);
    setAttachmentError(null);
  }

  // The browser picks the click's default action after the handlers run. If
  // Stop ends the turn inside this click, the button is already Send
  // (type="submit") and the click would send the restored draft again.
  function handleStopClick(event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    onCancel();
  }

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    // A click aimed at Stop can land after the stream ends and the button
    // has flipped back to Send — swallow submits in that grace window.
    if (Date.now() - sendPendingFlipAtRef.current < 300) {
      return;
    }
    void submitDraft();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Backspace" && references.length && !event.nativeEvent.isComposing &&
        event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
      event.preventDefault();
      onReferencesChange(referenceIds.slice(0, -1));
      return;
    }
    if (
      !event.nativeEvent.isComposing &&
      composerKeyAction(event, shortcutOverrides) === "toggle-plan"
    ) {
      event.preventDefault();
      if (!sendPending && !shellMode) {
        void onWorkflowModeChange(
          workflowMode === "plan" ? "default" : "plan",
        );
      }
      return;
    }

    if (event.key === "Escape") {
      if (shellMode) {
        event.preventDefault();
        onDraftChange(exitShellModeDraft(draft));
        focusTextarea();
        return;
      }
      if (mentionActive && mentionToken) {
        event.preventDefault();
        setDismissedMentionKey(mentionToken.key);
        return;
      }
      if (slashDraft && !slashDismissed) {
        event.preventDefault();
        setSlashDismissed(true);
        setDismissedDraft(draft);
      }
      return;
    }

    if (!mentionActive && !slashActive && recallPrompt(event)) {
      return;
    }

    if (mentionActive && event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedMentionIndex((current) =>
        mentionResults.length === 0
          ? 0
          : (current + 1) % mentionResults.length,
      );
      return;
    }

    if (mentionActive && event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedMentionIndex((current) =>
        mentionResults.length === 0
          ? 0
          : (current - 1 + mentionResults.length) % mentionResults.length,
      );
      return;
    }

    if (slashActive && event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedPaletteIndex((current) =>
        paletteItems.length === 0 ? 0 : (current + 1) % paletteItems.length,
      );
      return;
    }

    if (slashActive && event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedPaletteIndex((current) =>
        paletteItems.length === 0
          ? 0
          : (current - 1 + paletteItems.length) % paletteItems.length,
      );
      return;
    }

    if (
      (event.key === "Enter" || (event.key === "Tab" && mentionActive)) &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      // It can start on a control that moves the focus here, such as Edit on
      // a queued message.
      if (ignoreHeldActivation(event)) {
        return;
      }
      if (mentionActive) {
        const selectedResult = mentionResults[selectedMentionIndex];
        if (selectedResult) {
          selectMention(selectedResult);
        }
        return;
      }
      void submitDraft();
    }
  }

  async function changeCredentialProfile(nextId: string | null) {
    setCredentialProfileError(null);
    if (!currentConversationId) {
      onCredentialProfileChange(nextId);
      return;
    }
    setCredentialProfilePending(true);
    try {
      const conversation = await ipc.storage.setConversationCredentialProfile({
          conversationId: currentConversationId,
          credentialProfileId: nextId,
        });
      onCredentialProfileChange(nextId, conversation);
    } catch (error) {
      setCredentialProfileError(errorMessage(error));
    } finally {
      setCredentialProfilePending(false);
    }
  }

  return (
    <form
      aria-label={paneRegion ? t("Message composer") : undefined}
      className="chat-composer"
      data-pane-region={paneRegion ? "composer" : undefined}
      onBlur={handleBlur}
      onSubmit={handleSubmit}
    >
      {/* The update card moves above this box, and it hides under the
          menus that open from it (see AppUpdateCard). */}
      <div
        className="relative mx-auto flex max-w-5xl flex-col gap-2"
        data-update-card-avoid=""
      >
        {slashActive ? (
          <CommandPalette
            items={paletteItems}
            onSelect={(item) => void executePaletteItem(item)}
            selectedIndex={selectedPaletteIndex}
            slashDraft={slashDraft}
          />
        ) : null}

        {mentionActive ? (
          <MentionPalette
            currentProject={currentProject}
            error={fileMentionError}
            loading={fileMentionLoading}
            onSelect={selectMention}
            results={mentionResults}
            selectedIndex={selectedMentionIndex}
          />
        ) : null}

        {queuedMessages.length > 0 ? (
          <div className="space-y-1.5">
            <div className="space-y-1.5">
              {queuedMessages.map((message) => (
                <div
                  className="flex items-center gap-2 rounded-lg border border-surface-border/40 bg-surface-raised/50 px-3 py-2 text-xs text-content-secondary"
                  key={message.id}
                >
                  <span className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 text-meta font-semibold uppercase tracking-[0.08em] text-accent">
                    {t("Queued")}
                  </span>
                  <span className="min-w-0 flex-1 truncate" title={message.text}>
                    {message.text || t("Image message")}
                  </span>
                  {message.text && message.attachments?.length ? (
                    <span className="shrink-0 text-content-muted">
                      {message.attachments.length === 1
                        ? t("{count} image", {
                            count: message.attachments.length,
                          })
                        : t("{count} images", {
                            count: message.attachments.length,
                          })}
                    </span>
                  ) : null}
                  {message.editableText !== undefined ? (
                    <button
                      aria-label={t("Edit queued message")}
                      className="shrink-0 rounded-full px-1.5 text-content-muted transition-colors duration-150 hover:bg-surface-panel hover:text-content-primary disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-content-muted"
                      // A draft is never overwritten or joined to this text.
                      disabled={!composerEmpty}
                      onClick={() => editQueuedMessage(message.id)}
                      title={
                        composerEmpty
                          ? undefined
                          : t("Send or clear your draft before you edit a queued message.")
                      }
                      type="button"
                    >
                      {t("Edit")}
                    </button>
                  ) : null}
                  <button
                    aria-label={t("Remove queued message")}
                    className="shrink-0 rounded-full px-1.5 text-content-muted transition-colors duration-150 hover:bg-surface-panel hover:text-content-primary"
                    onClick={() => onRemoveQueued(message.id)}
                    type="button"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div className="flex items-center gap-2 px-1 text-meta text-content-muted">
              <span>{queueNoteLabel(queueWait, t)}</span>
              {onSendQueue && (queueWait === "held" || queueWait === "first-failed") ? (
                <button
                  className="shrink-0 rounded-full px-1.5 font-semibold text-accent transition-colors duration-150 hover:bg-surface-panel"
                  onClick={onSendQueue}
                  type="button"
                >
                  {t("Send queue")}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {stashOpen && stashScope ? (
          <div
            aria-label={t("Stashed drafts")}
            className="space-y-1.5"
            id={stashPanelId}
            role="region"
          >
            <div className="flex items-center gap-2 px-1 text-meta text-content-muted">
              <span className="min-w-0 flex-1">
                {t("{count} of {limit} stashed", {
                  count: stashedDrafts.length,
                  limit: DRAFT_STASH_LIMIT,
                })}
              </span>
              <button
                aria-label={t("Close stashed drafts")}
                className="shrink-0 rounded-full px-1.5 text-content-muted transition-colors duration-150 hover:bg-surface-panel hover:text-content-primary"
                onClick={() => {
                  setStashOpen(false);
                  setRestoreConfirmId(null);
                }}
                type="button"
              >
                ×
              </button>
            </div>
            {stashedDrafts.length === 0 ? (
              <div className="rounded-lg border border-surface-border/40 bg-surface-raised/50 px-3 py-2 text-xs text-content-muted">
                {t("No stashed drafts. Press {shortcut} to stash the composer text.", {
                  shortcut: stashShortcut,
                })}
              </div>
            ) : (
              <ul className="max-h-60 space-y-1.5 overflow-y-auto">
                {stashedDrafts.map((entry) => (
                  <li
                    className="flex items-center gap-2 rounded-lg border border-surface-border/40 bg-surface-raised/50 px-3 py-2 text-xs text-content-secondary"
                    key={entry.id}
                  >
                    {restoreConfirmId === entry.id ? (
                      <>
                        <span className="min-w-0 flex-1" role="status">
                          {t("The composer has text. Stash it and restore this draft?")}
                        </span>
                        <button
                          className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 font-semibold text-accent transition-colors duration-150 hover:bg-accent/20"
                          onClick={() => restoreStashedDraft(entry, true)}
                          type="button"
                        >
                          {t("Stash and restore")}
                        </button>
                        <button
                          className="shrink-0 rounded-full px-2 py-0.5 text-content-muted transition-colors duration-150 hover:bg-surface-panel hover:text-content-primary"
                          onClick={() => setRestoreConfirmId(null)}
                          type="button"
                        >
                          {t("Cancel")}
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="min-w-0 flex-1 truncate" title={entry.text}>
                          {entry.text}
                        </span>
                        <button
                          aria-label={t("Restore stashed draft: {text}", {
                            text: entry.text.slice(0, 80),
                          })}
                          className="shrink-0 rounded-full px-2 py-0.5 text-accent transition-colors duration-150 hover:bg-accent/10"
                          onClick={() => restoreStashedDraft(entry)}
                          type="button"
                        >
                          {t("Restore")}
                        </button>
                        <button
                          aria-label={t("Delete stashed draft: {text}", {
                            text: entry.text.slice(0, 80),
                          })}
                          className="shrink-0 rounded-full px-2 py-0.5 text-content-muted transition-colors duration-150 hover:bg-surface-panel hover:text-content-primary"
                          onClick={() => deleteStashedDraft(entry.id)}
                          type="button"
                        >
                          {t("Delete")}
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ul>
            )}
            <div className="px-1 text-meta text-content-muted">
              {t("Stashed drafts stay on this device. Attachments are not stashed.")}
            </div>
          </div>
        ) : null}

        {shellMode ? (
          <div
            className={`flex w-fit items-center gap-2 rounded-full border px-3 py-1 font-mono text-meta ${
              currentProject
                ? "border-accent/55 bg-accent/10 text-accent"
                : "border-danger/40 bg-danger/10 text-danger"
            }`}
            role="status"
          >
            <span className="font-semibold">!</span>
            <span className="font-semibold uppercase tracking-[0.12em]">
              {t("Shell mode")}
            </span>
            <span className="opacity-80">{shellPresentation.status}</span>
            <span className="opacity-60">{t("Esc exits")}</span>
          </div>
        ) : null}

        <div
          ref={composerDropZoneRef}
          className={`chat-composer__card rounded-xl border bg-surface-raised shadow-sm shadow-[rgb(var(--shadow-color)/0.06)] transition-colors ${
            draggingImages
              ? "border-accent ring-2 ring-accent/20"
              : "border-line-strong"
          }`}
          onDragEnter={(event) => {
            if (event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              setDraggingImages(true);
            }
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDraggingImages(false);
            }
          }}
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes("Files")) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }
          }}
          onDrop={handleImageDrop}
        >
          <div className="chat-composer__context">
            <input
              accept="image/png,image/jpeg,image/webp"
              className="hidden"
              multiple
              onChange={(event) => {
                if (event.target.files?.length) {
                  void addImageFiles(event.target.files);
                }
                event.target.value = "";
              }}
              ref={fileInputRef}
              type="file"
            />
            <button
              aria-label={
                currentProject
                  ? t("Project: {name}. Choose project", {
                      name: currentProject.name,
                    })
                  : t("Project: none. Choose project")
              }
              className="chat-composer__chip chat-composer__project"
              onClick={onOpenProjectSwitcher}
              title={
                currentProject?.rootPath ??
                t("Choose a project for repository tools")
              }
              type="button"
            >
              <span className="truncate">
                {currentProject ? `@${currentProject.name}` : t("Choose project")}
              </span>
            </button>
            <button
              aria-label={t("Attach PNG, JPEG, or WebP images")}
              className="chat-composer__chip"
              disabled={shellMode}
              onClick={() => fileInputRef.current?.click()}
              title={
                shellMode
                  ? t("Attachments are unavailable in direct shell mode")
                  : t("Attach PNG, JPEG, or WebP images")
              }
              type="button"
            >
              <span aria-hidden>+</span> {t("Attach")}
            </button>
            <button
              aria-label={
                dictationListening
                  ? t("Stop dictation")
                  : t("Start dictation")
              }
              aria-pressed={dictationListening}
              className="chat-composer__chip"
              disabled={shellMode}
              onClick={toggleDictation}
              title={
                shellMode
                  ? t("Dictation is unavailable in direct shell mode")
                  : t("Dictate prompt · {shortcut}", {
                      shortcut: dictationShortcut,
                    })
              }
              type="button"
            >
              {dictationListening ? t("■ Listening") : t("◉ Dictate")}
            </button>
            {stashScope ? (
              <button
                aria-label={t("Stash draft")}
                className="chat-composer__chip"
                disabled={!draftStashable}
                onClick={stashCurrentDraft}
                title={t("Stash draft · {shortcut}", { shortcut: stashShortcut })}
                type="button"
              >
                {t("Stash")}
              </button>
            ) : null}
            {stashScope && stashedDrafts.length > 0 ? (
              <button
                aria-controls={stashOpen ? stashPanelId : undefined}
                aria-expanded={stashOpen}
                aria-label={t("Stashed drafts: {count}", {
                  count: stashedDrafts.length,
                })}
                className="chat-composer__chip"
                onClick={() => {
                  setStashOpen((open) => !open);
                  setRestoreConfirmId(null);
                }}
                type="button"
              >
                {t("Stashed · {count}", { count: stashedDrafts.length })}
              </button>
            ) : null}
          </div>
          {attachments.length > 0 ? (
            <div className="flex flex-wrap gap-2 px-2">
              {attachments.map((attachment) => (
                <div
                  className="group/image flex min-w-0 max-w-64 items-center gap-2 rounded-lg border border-surface-border/40 bg-surface-sunken p-1.5 pr-2"
                  key={attachment.id}
                >
                  <img
                    alt={attachment.name}
                    className="h-12 w-12 shrink-0 rounded-md object-cover"
                    src={imageAttachmentDataUrl(attachment)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-xs font-medium text-content-secondary">
                      {attachment.name}
                    </span>
                    <span className="block font-mono text-meta text-content-muted">
                      {t("{size} KB", {
                        size: Math.max(
                          1,
                          Math.round(attachment.sizeBytes / 1024),
                        ),
                      })}
                    </span>
                  </span>
                  <button
                    aria-label={t("Remove {name}", {
                      name: attachment.name,
                    })}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-base text-content-muted transition-colors hover:bg-danger/10 hover:text-danger"
                    onClick={() => removeImageAttachment(attachment.id)}
                    type="button"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          {references.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {references.map(({ id, title }) => (
                <button
                  key={id}
                  type="button"
                  className="chat-composer__chip max-w-full"
                  aria-label={t("Remove {name}", { name: title })}
                  title={title}
                  onClick={() => {
                    onReferencesChange(referenceIds.filter((item) => item !== id));
                    focusTextarea();
                  }}
                >
                  <span className="truncate">@{title}</span> ×
                </button>
              ))}
            </div>
          )}
          <div className="relative">
            {shellMode ? (
              <span className="chat-composer__shell-prefix pointer-events-none absolute font-mono text-sm font-semibold text-accent">
                $
              </span>
            ) : null}
            <textarea
              aria-describedby={primaryDisabledReason ? `${hintsId} ${primaryHelpId}` : hintsId}
              aria-label={
                shellMode ? t("Direct shell command") : t("Message")
              }
              className={`chat-composer__input focus-inset max-h-48 ${shellMode ? "chat-composer__input--shell font-mono" : ""}`}
              onChange={handleDraftChange}
              onKeyDown={handleKeyDown}
              onPaste={handlePaste}
              onSelect={handleTextareaSelect}
              placeholder={placeholder}
              ref={textareaRef}
              rows={1}
              value={draft}
            />
          </div>
          {(commandError ||
            attachmentError ||
            dictationError ||
            steerError ||
            stashError ||
            credentialProfileError ||
            acpModeError) ? (
            <div className="space-y-1.5 px-3 pb-1">
              {commandError ? (
                <ComposerErrorNotice
                  message={commandError}
                  onDismiss={() => setCommandError(null)}
                />
              ) : null}
              {attachmentError ? (
                <ComposerErrorNotice
                  message={attachmentError}
                  onDismiss={() => setAttachmentError(null)}
                />
              ) : null}
              {dictationError ? (
                <ComposerErrorNotice
                  message={dictationError}
                  onDismiss={() => setDictationError(null)}
                />
              ) : null}
              {steerError ? (
                <ComposerErrorNotice
                  message={steerError}
                  onDismiss={() => setSteerError(null)}
                />
              ) : null}
              {stashError ? (
                <ComposerErrorNotice
                  message={stashError}
                  onDismiss={() => setStashError(null)}
                />
              ) : null}
              {credentialProfileError ? (
                <ComposerErrorNotice
                  message={credentialProfileError}
                  onDismiss={() => setCredentialProfileError(null)}
                />
              ) : null}
              {acpModeError ? (
                <ComposerErrorNotice
                  message={acpModeError}
                  onDismiss={() => setAcpModeError(null)}
                />
              ) : null}
            </div>
          ) : null}
          {credentialProfileNotice ? (
            <p
              className="mx-3 mb-1 rounded-md border border-warning/30 bg-warning-surface/45 px-2.5 py-1.5 text-meta text-warning"
              role="status"
            >
              {credentialProfileNotice}
            </p>
          ) : null}

          <div className="chat-composer__response">
            <div className="chat-composer__options">
              {!shellMode ? (
                workflowMode === "plan" ? (
                  <div className="relative" ref={modeMenuRef}>
                    <button
                      aria-expanded={modeMenuOpen}
                      aria-haspopup="listbox"
                      aria-label={t("Workflow and access: {label}", {
                        label: modePresentation.label,
                      })}
                      className="chat-composer__control border-warning/30 bg-warning-surface/55 font-semibold text-warning"
                      disabled={sendPending}
                      onClick={() => {
                        setResponseMenuOpen(false);
                        setModeMenuOpen((open) => !open);
                      }}
                      title={t(
                        "{description} Shift+Tab toggles Plan mode.",
                        { description: modePresentation.description },
                      )}
                      type="button"
                    >
                      <span className="truncate">{modePresentation.label}</span>
                      <span aria-hidden className="text-meta">▾</span>
                    </button>
                    {modeMenuOpen ? (
                      <div
                        aria-label={t("Workflow and access: {label}", {
                          label: modePresentation.label,
                        })}
                        className="absolute bottom-full left-0 z-local-menu mb-2 w-80 max-w-[calc(100vw-3rem)] overflow-hidden rounded-xl border border-surface-border/35 bg-surface-panel p-1.5 text-xs text-content-secondary shadow-xl shadow-[rgb(var(--shadow-color)/0.24)]"
                        role="listbox"
                      >
                        <button
                          aria-selected="true"
                          className="flex w-full items-start gap-2 rounded-lg bg-warning-surface/55 px-2.5 py-2 text-left text-warning focus:bg-surface-raised"
                          onClick={() => setModeMenuOpen(false)}
                          role="option"
                          type="button"
                        >
                          <span className="w-3 pt-0.5 text-center" aria-hidden>✓</span>
                          <span>
                            <span className="block font-semibold">{t("Plan · read-only")}</span>
                            <span className="mt-0.5 block text-meta text-content-muted">
                              {t("Explore and propose a plan without changing files.")}
                            </span>
                          </span>
                        </button>
                        <div className="my-1 border-t border-surface-border/25" />
                        {(["chat", "sandbox", "on_failure", "ask", "full_access"] as const).map((mode) => {
                          const option = composerModePresentationLabel("default", mode, t);
                          const disabled =
                            accessLocked ||
                            (mode !== "chat" && agentAccessUnavailableReason !== null);
                          const disabledReason =
                            accessLockedReason ?? agentAccessUnavailableReason;
                          return (
                            <button
                              aria-selected="false"
                              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-raised hover:text-content-primary focus:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-45"
                              disabled={disabled}
                              key={mode}
                              onClick={() => void selectComposerMode("default", mode)}
                              role="option"
                              title={disabled ? disabledReason ?? undefined : option.description}
                              type="button"
                            >
                              <span className="w-3 pt-0.5 text-center" aria-hidden />
                              <span>
                                <span className="block font-semibold">{option.label}</span>
                                <span className="mt-0.5 block text-meta text-content-muted">
                                  {disabled ? disabledReason : option.description}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="chat-composer__mode" ref={modeMenuRef}>
                    <div
                      aria-label={t("Chat mode")}
                      className="chat-composer__segments"
                      role="radiogroup"
                    >
                      <button
                        aria-checked={chatMode === "chat"}
                        aria-label={t("Chat")}
                        disabled={sendPending || accessLocked}
                        onClick={() => void selectComposerMode("default", "chat")}
                        role="radio"
                        title={accessLockedReason ?? undefined}
                        type="button"
                      >
                        {t("Chat")}
                      </button>
                      <button
                        aria-checked={chatMode !== "chat"}
                        aria-label={t("Agent")}
                        disabled={
                          agentAccessUnavailableReason !== null ||
                          sendPending ||
                          accessLocked
                        }
                        onClick={selectAgentSegment}
                        role="radio"
                        title={
                          accessLockedReason ??
                          agentAccessUnavailableReason ??
                          undefined
                        }
                        type="button"
                      >
                        {t("Agent")}
                      </button>
                    </div>
                    {chatMode !== "chat" && accessLabel ? (
                      <div className="relative">
                        <button
                          aria-expanded={modeMenuOpen}
                          aria-haspopup="listbox"
                          aria-label={t("Agent access: {access}", {
                            access: accessLabel,
                          })}
                          className={`chat-composer__control font-semibold ${
                            accessLocked
                              ? "border-warning/30 bg-warning-surface/55 text-warning disabled:cursor-not-allowed"
                              : chatMode === "full_access"
                                ? "border-danger/25 bg-danger/10 text-danger"
                                : chatMode === "legacy_restricted"
                                  ? "border-warning/30 bg-warning-surface/55 text-warning"
                                  : "border-accent/25 bg-accent/10 text-accent"
                          }`}
                          data-access-mode={accessLocked ? "locked" : chatMode}
                          disabled={sendPending || accessLocked}
                          onClick={() => {
                            setResponseMenuOpen(false);
                            setModeMenuOpen((open) => !open);
                          }}
                          title={accessLockedReason ?? undefined}
                          type="button"
                        >
                          {chatMode === "full_access" && !accessLocked ? (
                            <span aria-hidden>⚠</span>
                          ) : null}
                          <span>{accessLabel}</span>
                          <span aria-hidden className="text-meta">
                            {accessLocked ? "🔒" : "▾"}
                          </span>
                        </button>
                        {modeMenuOpen ? (
                          <div
                            aria-label={t("Agent access")}
                            className="absolute bottom-full left-0 z-local-menu mb-2 w-80 max-w-[calc(100vw-3rem)] overflow-hidden rounded-xl border border-surface-border/35 bg-surface-panel p-1.5 text-xs text-content-secondary shadow-xl shadow-[rgb(var(--shadow-color)/0.24)]"
                            role="listbox"
                          >
                            {(["sandbox", "on_failure", "ask", "full_access"] as const).map((mode) => {
                              const option = composerModePresentationLabel("default", mode, t);
                              const selected = chatMode === mode;
                              const disabled = !selected && agentAccessUnavailableReason !== null;
                              return (
                                <button
                                  aria-selected={selected}
                                  className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors focus:bg-surface-raised disabled:cursor-not-allowed disabled:opacity-45 ${
                                    selected
                                      ? mode === "full_access"
                                        ? "bg-danger/10 text-danger"
                                        : "bg-accent/10 text-accent"
                                      : mode === "full_access"
                                        ? "text-danger hover:bg-danger/10"
                                        : "hover:bg-surface-raised hover:text-content-primary"
                                  }`}
                                  disabled={disabled}
                                  key={mode}
                                  onClick={() => void selectComposerMode("default", mode)}
                                  role="option"
                                  title={disabled ? agentAccessUnavailableReason ?? undefined : option.description}
                                  type="button"
                                >
                                  <span className="w-3 pt-0.5 text-center" aria-hidden>{selected ? "✓" : ""}</span>
                                  <span>
                                    <span className="block font-semibold">
                                      {composerModeAccessLabelTranslated(mode, t)}
                                    </span>
                                    <span className="mt-0.5 block text-meta text-content-muted">
                                      {disabled ? agentAccessUnavailableReason : option.description}
                                    </span>
                                  </span>
                                </button>
                              );
                            })}
                            {chatMode === "legacy_restricted" ? (
                              <div
                                aria-selected="true"
                                className="flex items-start gap-2 rounded-lg bg-warning-surface/55 px-2.5 py-2 text-warning opacity-75"
                                role="option"
                              >
                                <span className="w-3 text-center" aria-hidden>✓</span>
                                <span>
                                  <span className="block font-semibold">{t("Restricted (legacy)")}</span>
                                  <span className="mt-0.5 block text-meta">{t("Legacy policy; choose a current access mode.")}</span>
                                </span>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )
              ) : null}

              {!shellMode && acpModes && acpModes.availableModes.length > 0 && onAcpModeChange ? (
                <AcpModeControl
                  key={currentConversationId ?? ""}
                  modes={acpModes}
                  onChange={onAcpModeChange}
                  onError={setAcpModeError}
                />
              ) : null}

              {!shellMode && selectedModelInfo && responseOptionsLabel !== null ? (
                <div className="chat-composer__model" ref={responseMenuRef}>
                  <button
                    aria-label={t("Response options: {options}", {
                      options: responseOptionsLabel,
                    })}
                    aria-expanded={responseMenuOpen}
                    aria-haspopup="dialog"
                    className="chat-composer__control w-full border-line-strong text-content-secondary hover:bg-surface-sunken hover:text-content-primary"
                    onClick={() => {
                      setModeMenuOpen(false);
                      setResponseMenuOpen((open) => !open);
                    }}
                    title={responseOptionsLabel}
                    type="button"
                  >
                    <span className="truncate">{responseOptionsLabel}</span>
                    <span aria-hidden className="text-meta">▾</span>
                  </button>
                  {responseMenuOpen ? (
                    <div
                      aria-label={t("Response options")}
                      className="absolute bottom-full left-[8px] z-local-menu mb-2 w-72 max-w-[calc(100%-16px)] space-y-3 rounded-xl border border-surface-border/35 bg-surface-panel p-3 text-xs text-content-secondary shadow-xl shadow-[rgb(var(--shadow-color)/0.24)]"
                      data-update-card-yield=""
                      role="dialog"
                    >
                      <label className="block space-y-1.5">
                        <span className="font-semibold text-content-primary">
                          {t("Model")}
                        </span>
                        <select
                          className="w-full rounded-lg border border-line-strong bg-surface-raised px-2.5 py-2 text-sm text-content-primary"
                          onChange={(event) => onModelChange(event.target.value)}
                          value={selectedModelInfo.id}
                        >
                  {nativeModels.length > 0 ? (
                    <optgroup label={t("Direct API")}>
                      {nativeModels.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.label}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  {sessionModelGroups.map(([group, groupModels]) => (
                    <optgroup key={group} label={group}>
                      {groupModels.map((model) => (
                        <option key={model.id} value={model.id}>
                          {model.label}
                          {model.modelBadge
                            ? ` · ${modelBadgeLabel(model.modelBadge, t)}`
                            : ""}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                {selectedModelInfo.modelBadge ? (
                  <span className="inline-flex w-fit rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-meta font-semibold text-accent-strong">
                    {modelBadgeLabel(selectedModelInfo.modelBadge, t)}
                  </span>
                ) : null}
                {selectedModelInfo.agentBackend && resolvedModel ? (
                  <span className="font-mono text-meta text-content-muted">
                    {t("Resolved: {model}", { model: resolvedModel })}
                  </span>
                ) : null}
              </label>
                      <label className="block space-y-1.5">
                        <span className="font-semibold text-content-primary">
                          {t("Credential profile")}
                        </span>
                        <select
                          className="w-full rounded-lg border border-line-strong bg-surface-raised px-2.5 py-2 text-sm text-content-primary disabled:cursor-not-allowed disabled:opacity-60"
                          disabled={credentialProfilePending}
                          onChange={(event) =>
                            void changeCredentialProfile(
                              event.target.value || null,
                            )
                          }
                          value={credentialProfileId ?? ""}
                        >
                          <option value="">{t("Default (no pin)")}</option>
                          {credentialProfileId && !pinnedProfileIsEligible ? (
                            <option disabled value={credentialProfileId}>
                              {t("Pinned: {name} ({status})", {
                                name:
                                  pinnedProfile?.name ?? t("Unknown profile"),
                                status: credentialProfileStatusLabel(
                                  pinnedProfile,
                                  credentialProfilesLoaded,
                                  t,
                                ),
                              })}
                            </option>
                          ) : null}
                          {eligibleProfiles.map((profile) => (
                            <option key={profile.id} value={profile.id}>
                              {profile.name}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="font-semibold text-content-primary">
                          {t("Reasoning effort")}
                        </span>
                        <select
                          className="w-full rounded-lg border border-line-strong bg-surface-raised px-2.5 py-2 text-sm text-content-primary"
                          onChange={(event) => onEffortChange(event.target.value)}
                          value={selectedEffort}
                        >
                          {selectedModelInfo.reasoningEfforts.map((effort) => (
                            <option key={effort} value={effort}>
                              {reasoningEffortLabel(effort, t)}
                            </option>
                          ))}
                        </select>
                      </label>
                      {fastModeAvailable ? (
                        <button
                          aria-pressed={fastMode}
                          className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-2 text-left transition-colors ${
                            fastMode ? "border-accent/40 bg-accent/10 text-accent" : "border-surface-border/40 hover:bg-surface-raised"
                          }`}
                          onClick={() => onFastModeChange(!fastMode)}
                          type="button"
                        >
                          <span>
                            <span className="block font-semibold">
                              {t("Fast responses")}
                            </span>
                            <span className="mt-0.5 block text-meta text-content-muted">
                              {t("Uses more ChatGPT credits.")}
                            </span>
                          </span>
                          <span className="text-meta font-semibold uppercase">
                            {fastMode ? t("On") : t("Off")}
                          </span>
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>

            <div className="chat-composer__submit">
              <div className="chat-composer__hints" id={hintsId}>
                {showSubmitHint ? (
                  <span className="sr-only">{t("Enter: {action}", { action: primaryAction.label })}</span>
                ) : null}
                <span>
                  <kbd aria-hidden>⇧↵</kbd>
                  <span aria-hidden>{t("New line")}</span>
                  <span className="sr-only">{t("Shift+Enter for a new line")}</span>
                </span>
                {showSlashHint ? (
                  <span>
                    <kbd aria-hidden>/</kbd>
                    <span aria-hidden>{t("Commands")}</span>
                    <span className="sr-only">{t("Type / for commands")}</span>
                  </span>
                ) : null}
              </div>
              {sendPending && primaryAction.kind !== "stop" ? (
                <button
                  className="chat-composer__control border-danger/35 font-semibold text-danger hover:bg-danger/10"
                  disabled={cancelAndRevertPending || (stopRequested && !canRepeatStop)}
                  onClick={onCancel}
                  type="button"
                >
                  {t("Stop")}
                </button>
              ) : null}
              {sendPending && stopAndRevertAvailable ? (
                <button
                  className="chat-composer__control border-danger/35 font-semibold text-danger hover:bg-danger/10"
                  disabled={cancelAndRevertPending || stopRequested}
                  onClick={onCancelAndRevert}
                  title={
                    !currentConversationId
                      ? t(
                          "Stopping and reverting as soon as the conversation id is available",
                        )
                      : undefined
                  }
                  type="button"
                >
                  {t("Stop & revert")}
                </button>
              ) : null}
              <span className="inline-flex" title={primaryDisabledReason ?? undefined}>
                <button
                  aria-describedby={primaryDisabledReason ? primaryHelpId : undefined}
                  aria-label={primaryAction.ariaLabel}
                  className={`chat-composer__control chat-composer__primary font-semibold ${
                    primaryAction.kind === "stop"
                      ? "border-danger/35 bg-danger/10 text-danger hover:bg-danger/15"
                      : "border-transparent bg-accent text-accent-contrast hover:bg-accent-strong"
                  }`}
                  disabled={primaryDisabledReason !== null && !(primaryAction.kind === "stop" && canRepeatStop && !steerPending)}
                  onClick={primaryAction.kind === "stop" ? handleStopClick : undefined}
                  title={
                    primaryAction.kind === "stop" && !currentConversationId
                      ? t("Stopping as soon as the conversation id is available")
                      : undefined
                  }
                  type={primaryAction.kind === "stop" ? "button" : "submit"}
                >
                  {primaryAction.label}
                  {showSubmitHint ? <kbd aria-hidden>↵</kbd> : null}
                </button>
              </span>
            </div>
          </div>
          {/* Keep guidance independent of focus so a pointer press never moves the toolbar. */}
          {primaryDisabledReason ? (
            <p
              aria-live="polite"
              className={emptySend ? "sr-only" : "chat-composer__help"}
              id={primaryHelpId}
            >
              {primaryDisabledReason}
            </p>
          ) : null}
        </div>
      </div>
    </form>
  );
}

function ComposerErrorNotice({
  message,
  onDismiss,
}: {
  message: string;
  onDismiss: () => void;
}) {
  const t = useT();
  return (
    <div
      className="flex items-start gap-2 rounded-lg border border-danger/25 bg-danger/10 px-3 py-2 text-xs text-danger"
      role="alert"
    >
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{message}</span>
      <button
        aria-label={t("Dismiss error")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-base transition-colors hover:bg-danger/10"
        onClick={onDismiss}
        type="button"
      >
        ×
      </button>
    </div>
  );
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function CommandPalette({
  items,
  onSelect,
  selectedIndex,
  slashDraft,
}: {
  items: PaletteItem[];
  onSelect: (item: PaletteItem) => void;
  selectedIndex: number;
  slashDraft: SlashDraft;
}) {
  const t = useT();
  return (
    <div
      className="absolute bottom-[calc(100%+0.75rem)] left-0 z-local-actions w-full max-w-2xl overflow-hidden rounded-lg border border-surface-border/30 bg-surface-glass/95 shadow-2xl shadow-[rgb(var(--shadow-color)/0.22)] backdrop-blur-xl"
      data-update-card-yield=""
    >
      <div className="border-b border-surface-border/25 px-3 py-2 text-meta uppercase tracking-[0.16em] text-content-muted">
        {slashDraft.hasArgs ? `/${slashDraft.commandName}` : t("Commands")}
      </div>
      {items.length === 0 ? (
        <div className="px-3 py-4 text-sm text-content-muted">
          {t("No matches")}
        </div>
      ) : (
        <div className="max-h-72 overflow-y-auto p-1">
          {items.map((item, index) => (
            <button
              className={`flex w-full items-start justify-between gap-3 rounded-md px-3 py-2 text-left transition duration-150 ${
                index === selectedIndex
                  ? "bg-accent/10 text-content-primary"
                  : "text-content-secondary hover:bg-surface-raised/70"
              }`}
              key={`${item.kind}-${itemLabel(item)}`}
              onMouseDown={(event) => {
                event.preventDefault();
                onSelect(item);
              }}
              type="button"
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-medium">
                  {paletteItemDisplayLabel(item, t)}
                </span>
                <span className="mt-0.5 block truncate font-mono text-meta text-content-muted">
                  {itemDescription(item, t)}
                </span>
              </span>
              {index === selectedIndex ? (
                <span className="shrink-0 rounded-full border border-accent/25 bg-accent/10 px-2 py-0.5 font-mono text-meta text-accent">
                  {t("Enter")}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function MentionPalette({
  currentProject,
  error,
  loading,
  onSelect,
  results,
  selectedIndex,
}: {
  currentProject: Project | null;
  error: string | null;
  loading: boolean;
  onSelect: (result: ProjectFileSearchResult | ConversationSummary) => void;
  results: (ProjectFileSearchResult | ConversationSummary)[];
  selectedIndex: number;
}) {
  const t = useT();
  const activeOption = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);
  const disabledLabel = !currentProject
    ? t("No project")
    : error
      ? t("Could not search files")
      : loading
        ? t("Searching files")
        : t("No matches");

  return (
    <div
      className="absolute bottom-[calc(100%+0.75rem)] left-0 z-local-actions w-full max-w-2xl overflow-hidden rounded-lg border border-surface-border/30 bg-surface-glass/95 shadow-2xl shadow-[rgb(var(--shadow-color)/0.22)] backdrop-blur-xl"
      data-update-card-yield=""
    >
      <div className="border-b border-surface-border/25 px-3 py-2 text-meta uppercase tracking-[0.16em] text-content-muted">
        {t("Conversations")} · {t("Files")}
      </div>
      {results.length === 0 ? (
        <div className="px-3 py-4 text-sm text-content-muted" title={error ?? undefined}>
          {disabledLabel}
        </div>
      ) : (
        <div className="max-h-72 overflow-y-auto p-1">
          {results.map((result, index) => (
            <button
              className={`flex w-full items-start justify-between gap-3 rounded-md px-3 py-2 text-left transition duration-150 ${
                index === selectedIndex
                  ? "bg-accent/10 text-content-primary"
                  : "text-content-secondary hover:bg-surface-raised/70"
              }`}
              key={"id" in result ? "thread:" + result.id : "file:" + result.path}
              ref={index === selectedIndex ? activeOption : undefined}
              onMouseDown={(event) => {
                event.preventDefault();
                onSelect(result);
              }}
              type="button"
            >
              <span className="min-w-0">
                <span className="block truncate font-mono text-sm font-medium">
                  {"id" in result ? "@" + result.title : result.path}
                </span>
                <span className="mt-0.5 block truncate font-mono text-meta text-content-muted">
                  {"id" in result ? t("Conversation") : t("Reference this file")}
                </span>
              </span>
              {index === selectedIndex ? (
                <span className="shrink-0 rounded-full border border-accent/25 bg-accent/10 px-2 py-0.5 font-mono text-meta text-accent">
                  {t("Enter")}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function buildPaletteItems(
  slashDraft: SlashDraft | null,
  slashActive: boolean,
  commands: CommandRegistryEntry[],
  models: ChatModel[],
  selectedModelInfo: ChatModel | undefined,
  t: Translate,
): PaletteItem[] {
  if (!slashDraft || !slashActive) {
    return [];
  }

  const modelCommand = commands.find((command) => command.name === "model");
  if (slashDraft.hasArgs && slashDraft.commandName === "model" && modelCommand) {
    const query = slashDraft.args.trim().toLowerCase();
    return models
      .filter((model) => model.id.toLowerCase().includes(query))
      .map((model) => ({
        kind: "model" as const,
        command: modelCommand,
        value: model.id,
        description: modelPaletteDescription(model, t),
      }));
  }

  const effortCommand = commands.find(
    (command) => command.name === "effort",
  );
  if (slashDraft.hasArgs && slashDraft.commandName === "effort" && effortCommand) {
    const query = slashDraft.args.trim().toLowerCase();
    const efforts = selectedModelInfo?.reasoningEfforts.length
      ? selectedModelInfo.reasoningEfforts
      : defaultEfforts;
    return efforts
      .filter((effort) => effort.toLowerCase().includes(query))
      .map((effort) => ({
        kind: "effort" as const,
        command: effortCommand,
        value: effort,
        description: effortDescription(effort, t),
      }));
  }

  const themeCommand = commands.find((command) => command.name === "theme");
  if (slashDraft.hasArgs && slashDraft.commandName === "theme" && themeCommand) {
    const query = slashDraft.args.trim().toLowerCase();
    return themePreferences
      .filter((theme) => theme.includes(query))
      .map((theme) => ({
        kind: "theme" as const,
        command: themeCommand,
        value: theme,
        description: t("Switch to this theme"),
      }));
  }

  const query = slashDraft.commandQuery.toLowerCase();
  return matchCommands(commands, query).map(({ command }) => ({
    kind: "command" as const,
    command,
  }));
}

function modelPaletteDescription(model: ChatModel, t: Translate) {
  if (model.reasoningEfforts.includes("ultra")) {
    return t("supports ultra");
  }
  if (model.reasoningEfforts.includes("max")) {
    return t("supports max");
  }
  const levelCount = model.reasoningEfforts.length;
  return levelCount === 1
    ? t("default effort {effort} · {count} level", {
        effort: model.defaultEffort,
        count: levelCount,
      })
    : t("default effort {effort} · {count} levels", {
        effort: model.defaultEffort,
        count: levelCount,
      });
}

function modelBadgeLabel(modelBadge: string, t: Translate) {
  return modelBadge === "via Codex CLI" ? t("via Codex CLI") : modelBadge;
}

function effortDescription(effort: string, t: Translate) {
  switch (effort) {
    case "low":
      return t("fastest, lightest");
    case "medium":
      return t("balanced (default)");
    case "high":
      return t("deeper reasoning");
    case "xhigh":
      return t("extra high — deeper still");
    case "max":
      return t("deepest reasoning, slowest");
    case "ultra":
      return t("multi-agent, most capable");
    default:
      return t("reasoning level");
  }
}

function reasoningEffortLabel(effort: string, t: Translate) {
  switch (effort) {
    case "low":
      return t("low");
    case "medium":
      return t("medium");
    case "high":
      return t("high");
    case "xhigh":
      return t("xhigh");
    case "max":
      return t("max");
    case "ultra":
      return t("ultra");
    default:
      return effort;
  }
}

function credentialProfileStatusLabel(
  profile: CredentialProfile | null,
  profilesLoaded: boolean,
  t: Translate,
) {
  if (!profile) {
    return profilesLoaded ? t("removed") : t("unavailable");
  }
  switch (profile.status) {
    case "active":
      return profile.provider;
    case "disabled":
      return t("disabled");
    case "invalid":
      return t("invalid");
  }
}

function parseSlashDraft(draft: string): SlashDraft | null {
  if (!draft.startsWith("/")) {
    return null;
  }

  // Command name ends at the first whitespace; args keep the rest of the
  // draft verbatim, including newlines (multi-line /goal text).
  const body = draft.slice(1);
  const separator = body.search(/\s/);
  if (separator < 0) {
    return {
      commandQuery: body,
      commandName: body,
      args: "",
      hasArgs: false,
    };
  }

  const commandName = body.slice(0, separator);
  return {
    commandQuery: commandName,
    commandName,
    args: body.slice(separator + 1),
    hasArgs: true,
  };
}

function itemLabel(item: PaletteItem) {
  return item.kind === "command" ? item.command.name : item.value;
}

function paletteItemDisplayLabel(item: PaletteItem, t: Translate) {
  switch (item.kind) {
    case "command":
      return `/${item.command.name} ${item.command.argsHint}`.trim();
    case "model":
      return item.value;
    case "effort":
      return reasoningEffortLabel(item.value, t);
    case "theme":
      return themePreferenceLabel(item.value, t);
  }
}

function themePreferenceLabel(theme: ThemePreference, t: Translate) {
  switch (theme) {
    case "system":
      return t("system");
    case "light":
      return t("light");
    case "dark":
      return t("dark");
  }
}

function itemDescription(item: PaletteItem, t: Translate) {
  return item.kind === "command"
    ? commandDescriptionLabel(item.command, t)
    : item.description;
}
