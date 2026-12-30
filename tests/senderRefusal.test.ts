import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { compileFunction } from "node:vm";
import { referenceScope } from "../src/draftStash.ts";
import { holdForSend } from "../src/sendReceipt.ts";

// The senders that do not go through `sendMessage`. Its own table is in chatQueueAdmission.test.ts.
type Fixture = { deliver: () => Promise<unknown>; drop: (what: string) => void; error: (value: unknown) => void };
type Sender = {
  name: string;
  file: string;
  /** The first text of the handler body and the text after it. */
  body: [from: string, to: string];
  /** What leaves the field after the message is stored. */
  drops: string[];
  /** A sender without its own error text shows the error of its store. */
  showsError: boolean;
  scope: (fixture: Fixture) => Record<string, unknown>;
};

const TEXT = "Fixture message";
const nothing = () => {};
const emptied = (what: string, { drop }: Fixture) => (value: unknown) => {
  if (value === "" || value === null || (Array.isArray(value) && value.length === 0)) drop(what);
};
const updated = (what: string, { drop }: Fixture) => (update: (current: string) => string | null) => {
  if (update("fixture-root\0line") === null) drop(what);
};

const SENDERS: Sender[] = [
  {
    name: "agent session",
    file: "components/AgentSessionView.tsx",
    body: ["  async function send() {\n", "\n  }\n"],
    drops: ["text"],
    showsError: false,
    scope: (fixture) => ({
      draft: TEXT, composerDisabled: false, entry: { session: { id: "session" } },
      setSending: nothing, setDraft: emptied("text", fixture), onSend: fixture.deliver,
    }),
  },
  {
    name: "steer in the composer",
    file: "components/ChatComposer.tsx",
    body: ["    const trimmed = draft.trim();\n    if (sendPending", "\n    onSend(currentMentionPaths()"],
    // App takes the text out of the draft.
    drops: [],
    showsError: true,
    scope: (fixture) => ({
      draft: TEXT, sendPending: true, primaryAction: { kind: "steer" },
      setSteerPending: nothing, setSteerError: fixture.error, errorMessage: String, currentMentionPaths: () => [],
      onDraftChange: emptied("text", fixture), setFileMentions: emptied("mentions", fixture), onSteer: fixture.deliver,
    }),
  },
  {
    name: "steer in App",
    file: "App.tsx",
    body: ["          onSteer={async (text, paths, submittedDraft) => {\n", "\n          }}"],
    drops: ["text", "references"],
    showsError: true,
    scope: (fixture) => ({
      text: TEXT, paths: [], submittedDraft: TEXT, references: [], referenceIds: ["reference"], referencedText: (text: string) => text,
      handleSteerMessage: fixture.deliver, removeSentText: () => fixture.drop("text"),
      setReferenceIds: (change: (current: string[]) => string[]) => {
        if (change(["reference"]).length === 0) fixture.drop("references");
      },
      referenceScope, currentConversationId: "a", flushSync: (update: () => void) => update(),
    }),
  },
  {
    name: "message to a sub-agent",
    file: "components/SubagentActivityPanel.tsx",
    body: ["                    onSubmit={(event) => {\n", "\n                    }}"],
    drops: ["text"],
    showsError: true,
    scope: (fixture) => ({
      event: { preventDefault: nothing }, messageDraft: TEXT, messagePending: false, agent: { agentId: "agent" },
      setMessagePending: nothing, setMessageError: fixture.error, setMessageDraft: emptied("text", fixture),
      onSendMessage: fixture.deliver,
    }),
  },
  {
    name: "review of a turn",
    file: "components/MessageList.tsx",
    body: ["  async function sendReview() {\n", "\n  }\n"],
    drops: ["comments", "selected line"],
    showsError: true,
    scope: (fixture) => ({
      sending: false, pending: [["key", TEXT]], targets: new Map([["key", { path: "a.ts", line: {} }]]),
      reviewFeedback: () => [], formatReviewMessage: () => TEXT, t: (text: string) => text,
      turnDiff: { turnId: "turn" }, conversationId: "conversation", setSending: nothing, setFailed: fixture.error,
      reviewCommentStore: { clearSent: () => fixture.drop("comments") },
      setSelectedLine: emptied("selected line", fixture),
      onSend: async () => { await fixture.deliver(); return true; },
    }),
  },
  {
    name: "review of a snapshot",
    file: "components/DiffRail.tsx",
    body: ["  async function sendComments() {\n", "\n  }\n"],
    drops: ["comments", "selected line"],
    showsError: true,
    scope: (fixture) => ({
      activeSnapshot: { snapshot: { id: "snapshot" } }, activeRoot: "fixture-root", activeCommentCount: 1,
      ownerPane: () => ({ agentKind: "codex", sessionEnded: false, title: "Pane" }), sending: false,
      activeComments: [["key", TEXT]], reviewTargets: new Map([["key", { path: "a.ts", line: {} }]]),
      reviewFeedback: () => [], formatReviewMessage: () => TEXT, t: (text: string) => text, errorMessage: String,
      commentKey: (root: string, key: string) => `${root}\0${key}`, setSending: nothing,
      setFooterMessage: (message: { text: string } | null) => {
        if (message && !message.text.startsWith("Review feedback sent")) fixture.error(message.text);
      },
      reviewCommentStore: { clearSent: () => fixture.drop("comments") },
      setSelectedLineId: updated("selected line", fixture),
      sendToPane: fixture.deliver,
    }),
  },
];

const read = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

function between(file: string, [from, to]: Sender["body"]) {
  const text = read(file);
  const start = text.indexOf(from);
  assert.notEqual(start, -1, `${file} has the sender`);
  assert.equal(text.indexOf(from, start + 1), -1, `${file} has the sender once`);
  const body = start + (from.endsWith("{\n") ? from.length : 0);
  return text.slice(body, text.indexOf(to, body));
}

function start(sender: Sender) {
  let resolve: () => void = nothing;
  let reject: (error: Error) => void = nothing;
  const answer = new Promise<void>((accept, refuse) => { resolve = accept; reject = refuse; });
  const dropped: string[] = [];
  const errors: unknown[] = [];
  let sent = 0;
  const scope: Record<string, unknown> = {
    holdForSend,
    ...sender.scope({
      deliver: () => { sent += 1; return answer; },
      drop: (what) => dropped.push(what),
      error: (value) => { if (value) errors.push(value); },
    }),
  };
  const body = stripTypeScriptTypes(`async function run() {\n${between(sender.file, sender.body)}\n}`);
  const build = compileFunction(`${body}\nreturn run;`, Object.keys(scope)) as (...args: unknown[]) => () => Promise<void>;
  const run = build(...Object.values(scope));
  // App passes the rejection of a steer on to the composer, which shows it.
  const done = run().catch((error: unknown) => { errors.push(error); });
  return { resolve, reject, dropped, errors, done, sentCount: () => sent };
}

for (const sender of SENDERS) {
  test(`${sender.name}: the text stays until the message is stored, then leaves once`, async () => {
    const send = start(sender);
    await setImmediate();
    assert.equal(send.sentCount(), 1);
    assert.deepEqual(send.dropped, [], "nothing is dropped while the send waits");
    send.resolve();
    await send.done;
    await setImmediate();
    assert.deepEqual(send.dropped, sender.drops);
    assert.deepEqual(send.errors, []);
    assert.equal(send.sentCount(), 1);
  });

  test(`${sender.name}: a refused message keeps its text`, async () => {
    const send = start(sender);
    await setImmediate();
    send.reject(new Error("Fixture storage refused the message"));
    await send.done;
    await setImmediate();
    assert.deepEqual(send.dropped, []);
    assert.equal(send.errors.length > 0, sender.showsError);
    assert.equal(send.sentCount(), 1);
  });
}

test("message queued for a new conversation: the queue has it before the composer drops it", () => {
  const events: string[] = [];
  const item = { id: "item", text: TEXT };
  const scope = {
    holdForSend, item, waitForDelivery: false, queuedRef: { current: [] },
    replaceQueuedMessages: (items: unknown[]) => { if (items.includes(item)) events.push("queued"); },
    setDraft: () => events.push("text"),
    setDraftAttachments: () => events.push("attachments"),
    setReferenceIds: () => events.push("references"),
  };
  const body = between("App.tsx", ["    if (waitForDelivery) item.turnReview = true;\n", "\n  }\n"]);
  const source = `${stripTypeScriptTypes(`function run() {\n${body}\n}`)}\nrun();`;
  const queue = compileFunction(source, Object.keys(scope)) as (...args: unknown[]) => void;
  queue(...Object.values(scope));
  assert.deepEqual(events, ["queued", "text", "attachments", "references"]);
});
