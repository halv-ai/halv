import assert from "node:assert/strict";
import test from "node:test";
import {
  artifactBelongsToUserTurn,
  indexTranscriptTurns,
  replyIdsForUserMessage,
  shouldShowTaskPlanForUserTurn,
  type UserTurnRef,
} from "../src/turnArtifacts.ts";

function userTurn(
  messageId: string,
  messageCreatedAt: string,
  latestUserMessageId: string | null,
  streaming: boolean,
  messages: { id: string; role: string }[],
): UserTurnRef {
  const index = indexTranscriptTurns(messages);
  return {
    messageId,
    messageCreatedAt,
    replyMessageIds: replyIdsForUserMessage(index, messageId),
    latestUserMessageId,
    streaming,
    knownMessageIds: index.knownMessageIds,
  };
}

test("completed task plans disappear when their turn stops streaming", () => {
  assert.equal(
    shouldShowTaskPlanForUserTurn("latest", "latest", false, true),
    false,
  );
  assert.equal(
    shouldShowTaskPlanForUserTurn("latest", "latest", true, true),
    true,
  );
  assert.equal(
    shouldShowTaskPlanForUserTurn("older", "latest", true, true),
    false,
  );
});

test("turn artifacts stay with their originating user message", () => {
  const messages = [
    { id: "older", role: "user" },
    { id: "older-reply", role: "assistant" },
    { id: "latest", role: "user" },
  ];
  const artifact = { turnId: "older", createdAt: "2026-07-14T10:00:00.000Z" };
  assert.equal(
    artifactBelongsToUserTurn(
      artifact,
      userTurn("older", "2026-07-14T10:00:00.000Z", "latest", false, messages),
    ),
    true,
  );
  assert.equal(
    artifactBelongsToUserTurn(
      artifact,
      userTurn("latest", "2026-07-14T10:05:00.000Z", "latest", false, messages),
    ),
    false,
  );
});

test("a live artifact can follow an optimistic user message until storage reloads", () => {
  const messages = [
    { id: "older", role: "user" },
    { id: "local-latest", role: "user" },
  ];
  const artifact = {
    turnId: "persisted-latest",
    createdAt: "2026-07-14T10:05:00.500Z",
  };
  assert.equal(
    artifactBelongsToUserTurn(
      artifact,
      userTurn(
        "local-latest",
        "2026-07-14T10:05:00.000Z",
        "local-latest",
        true,
        messages,
      ),
    ),
    true,
  );
  assert.equal(
    artifactBelongsToUserTurn(
      artifact,
      userTurn(
        "local-latest",
        "2026-07-14T10:05:00.000Z",
        "local-latest",
        false,
        messages,
      ),
    ),
    false,
  );
});

test("an orphaned artifact from an edited-away turn does not jump to a new turn", () => {
  const messages = [{ id: "local-latest", role: "user" }];
  for (const anchorMessageId of [undefined, "deleted-old-turn"]) {
    assert.equal(
      artifactBelongsToUserTurn(
        {
          turnId: "deleted-old-turn",
          createdAt: "2026-07-14T09:00:00.000Z",
          anchorMessageId,
        },
        userTurn(
          "local-latest",
          "2026-07-14T10:05:00.000Z",
          "local-latest",
          true,
          messages,
        ),
      ),
      false,
    );
  }
});

test("a retry diff stays with its user message after the stream and after a reload", () => {
  // Send wrote a file and failed. Retry kept the user message, and its
  // diff has the ID of the reply that the transcript shows.
  const messages = [
    { id: "control", role: "user" },
    { id: "control-reply", role: "assistant" },
    { id: "retry-user", role: "user" },
    { id: "retry-reply", role: "assistant" },
  ];
  const original = {
    turnId: "retry-user",
    createdAt: "2026-07-14T10:05:01.000Z",
    anchorMessageId: "retry-user",
  };
  const retry = {
    turnId: "retry-reply",
    createdAt: "2026-07-14T10:06:00.000Z",
    anchorMessageId: "retry-user",
  };
  const control = {
    turnId: "control",
    createdAt: "2026-07-14T10:00:01.000Z",
    anchorMessageId: "control",
  };
  for (const artifact of [original, retry, { ...retry, anchorMessageId: null }]) {
    assert.equal(
      artifactBelongsToUserTurn(
        artifact,
        userTurn("retry-user", "2026-07-14T10:05:00.000Z", "retry-user", false, messages),
      ),
      true,
    );
    assert.equal(
      artifactBelongsToUserTurn(
        artifact,
        userTurn("control", "2026-07-14T10:00:00.000Z", "retry-user", false, messages),
      ),
      false,
    );
  }
  assert.equal(
    artifactBelongsToUserTurn(
      control,
      userTurn("retry-user", "2026-07-14T10:05:00.000Z", "retry-user", false, messages),
    ),
    false,
  );
});

test("the diff of a failed retry stays visible after a later retry deletes its reply", () => {
  const messages = [
    { id: "older", role: "user" },
    { id: "older-reply", role: "assistant" },
    { id: "retry-user", role: "user" },
    { id: "second-retry-reply", role: "assistant" },
  ];
  const firstRetry = {
    turnId: "deleted-first-retry-reply",
    createdAt: "2026-07-14T10:06:00.000Z",
    anchorMessageId: "retry-user",
  };
  assert.equal(
    artifactBelongsToUserTurn(
      firstRetry,
      userTurn("retry-user", "2026-07-14T10:05:00.000Z", "retry-user", false, messages),
    ),
    true,
  );
  assert.equal(
    artifactBelongsToUserTurn(
      firstRetry,
      userTurn("older", "2026-07-14T10:00:00.000Z", "retry-user", false, messages),
    ),
    false,
  );
  // Without an anchor (rows of older versions), Halv does not guess.
  assert.equal(
    artifactBelongsToUserTurn(
      { ...firstRetry, anchorMessageId: null },
      userTurn("retry-user", "2026-07-14T10:05:00.000Z", "retry-user", false, messages),
    ),
    false,
  );
});

test("the transcript index groups replies with the user message before them", () => {
  const index = indexTranscriptTurns([
    { id: "orphan-reply", role: "assistant" },
    { id: "first", role: "user" },
    { id: "first-reply", role: "assistant" },
    { id: "first-reply-2", role: "assistant" },
    { id: "second", role: "user" },
  ]);
  assert.deepEqual([...replyIdsForUserMessage(index, "first")], [
    "first-reply",
    "first-reply-2",
  ]);
  assert.deepEqual([...replyIdsForUserMessage(index, "second")], []);
  assert.deepEqual([...replyIdsForUserMessage(index, "missing")], []);
  assert.equal(index.knownMessageIds.has("orphan-reply"), true);
});
