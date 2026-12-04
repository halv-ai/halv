export type TurnArtifactRef = {
  turnId: string;
  createdAt: string;
  // The user message of the turn. A retry records its artifacts under the
  // ID of its own reply and keeps the user message here. Older rows have none.
  anchorMessageId?: string | null;
};

export type UserTurnRef = {
  messageId: string;
  messageCreatedAt: string;
  // IDs of the replies to this user message, before the next user message.
  replyMessageIds: ReadonlySet<string>;
  latestUserMessageId: string | null;
  streaming: boolean;
  // IDs of all the messages that the transcript shows.
  knownMessageIds: ReadonlySet<string>;
};

export type TranscriptTurnIndex = {
  knownMessageIds: ReadonlySet<string>;
  replyIdsByUserMessage: ReadonlyMap<string, ReadonlySet<string>>;
};

const EMPTY_REPLY_IDS: ReadonlySet<string> = new Set();

// Groups each reply with the user message before it.
export function indexTranscriptTurns(
  messages: ReadonlyArray<{ id: string; role: string }>,
): TranscriptTurnIndex {
  const knownMessageIds = new Set<string>();
  const replyIdsByUserMessage = new Map<string, Set<string>>();
  let currentReplies: Set<string> | null = null;
  for (const message of messages) {
    knownMessageIds.add(message.id);
    if (message.role === "user") {
      currentReplies = new Set();
      replyIdsByUserMessage.set(message.id, currentReplies);
    } else if (message.role === "assistant" && currentReplies) {
      currentReplies.add(message.id);
    }
  }
  return { knownMessageIds, replyIdsByUserMessage };
}

export function replyIdsForUserMessage(
  index: TranscriptTurnIndex,
  messageId: string,
): ReadonlySet<string> {
  return index.replyIdsByUserMessage.get(messageId) ?? EMPTY_REPLY_IDS;
}

export function artifactBelongsToUserTurn(
  artifact: TurnArtifactRef,
  turn: UserTurnRef,
) {
  // A send records its artifacts under the ID of its user message.
  if (artifact.turnId === turn.messageId) {
    return true;
  }
  // A retry keeps the user message and records under the ID of its reply.
  if (turn.replyMessageIds.has(artifact.turnId)) {
    return true;
  }
  // A later retry deletes the failed reply of an earlier retry. The anchor
  // still names the user message, so the earlier diff stays visible.
  const anchor = artifact.anchorMessageId ?? null;
  if (anchor !== null && turn.knownMessageIds.has(anchor)) {
    return anchor === turn.messageId;
  }
  // While a turn streams, the user message can still have a local ID, and
  // the reply of a retry does not exist yet.
  const artifactTime = Date.parse(artifact.createdAt);
  const messageTime = Date.parse(turn.messageCreatedAt);
  return (
    turn.messageId === turn.latestUserMessageId &&
    turn.streaming &&
    !turn.knownMessageIds.has(artifact.turnId) &&
    Number.isFinite(artifactTime) &&
    Number.isFinite(messageTime) &&
    artifactTime >= messageTime - 1_000
  );
}

export function shouldShowTaskPlanForUserTurn(
  messageId: string,
  latestUserMessageId: string | null,
  streaming: boolean,
  hasTaskPlan: boolean,
) {
  return messageId === latestUserMessageId && streaming && hasTaskPlan;
}
