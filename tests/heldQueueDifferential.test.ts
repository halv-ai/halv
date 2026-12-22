import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import * as real from "../src/heldQueue.ts";
import type { QueuedMessage } from "../src/types.ts";

// The oracle below is written from the rules of the held queue, not from
// src/heldQueue.ts. The system under test is the real module behind a fake
// storage, driven with the same calls App makes.

const CONVERSATIONS = ["c1", "c2"] as const;
const SEED = Number(process.env.HALV_FUZZ_SEED ?? 20261221);
const RUNS = Number(process.env.HALV_FUZZ_RUNS ?? 300);

type Impl = Pick<
  typeof real,
  | "emptyHeldQueueState"
  | "restoreHeldQueues"
  | "setConversationHeld"
  | "syncHeldQueues"
  | "queuedAdmission"
  | "markFailedHead"
  | "withFailedFirst"
  | "withMessageAfterFailedFirst"
  | "restoredQueueAppends"
>;

type Step = { state: real.HeldQueueState; writes: real.HeldQueueWrite[] };

const message = (id: string, conversationId: string): QueuedMessage => ({
  id,
  text: `text ${id}`,
  conversationId,
});

function createSystem(impl: Impl) {
  let queued: QueuedMessage[] = [];
  let state = impl.emptyHeldQueueState;
  const disk = new Map<string, string>();
  const inFlight = new Map<string, string>();
  const admissions = new Map<string, ReturnType<typeof real.queuedAdmission>>();
  const appends = new Set<string>();
  const apply = (step: Step) => {
    state = step.state;
    for (const { conversationId, queue } of step.writes) {
      if (queue === null) disk.delete(conversationId);
      else disk.set(conversationId, queue);
    }
  };
  const replace = (next: readonly QueuedMessage[]) => {
    queued = [...next];
    apply(impl.syncHeldQueues(state, queued));
  };
  const setHeld = (conversationId: string, held: boolean) => {
    appends.delete(conversationId);
    apply(impl.setConversationHeld(state, queued, conversationId, held));
  };
  const holdFailed = (conversationId: string, item: QueuedMessage) => {
    setHeld(conversationId, true);
    replace(impl.markFailedHead(queued, item));
  };
  const dispatch = (conversationId: string, refused = false) => {
    if (state.held.has(conversationId) || inFlight.has(conversationId)) return;
    const next = queued.find((item) => item.conversationId === conversationId);
    if (!next) return;
    const released = state.releasing.has(conversationId);
    const admission = impl.queuedAdmission(
      { durable: true, released },
      () => queued.includes(next),
      () => inFlight.set(conversationId, next.id),
      () => replace(queued.filter((item) => item !== next)),
    );
    if (refused) {
      admission.reject();
      if (released) holdFailed(conversationId, next);
      return;
    }
    admissions.set(conversationId, admission);
    admission.admit();
  };
  return {
    get queued() { return queued; },
    get held() { return state.held; },
    get inFlight() { return inFlight; },
    disk,
    firstSendFailed(conversationId: string, id: string) {
      setHeld(conversationId, true);
      replace(impl.withFailedFirst(queued, message(id, conversationId)));
    },
    enqueue(conversationId: string, id: string) {
      replace([...queued, message(id, conversationId)]);
    },
    sendAgain(conversationId: string, id: string) {
      const next = appends.has(conversationId)
        ? [...queued, message(id, conversationId)]
        : impl.withMessageAfterFailedFirst(queued, conversationId, message(id, conversationId));
      if (next) replace(next);
      setHeld(conversationId, false);
      if (next) dispatch(conversationId);
    },
    dispatchNext: (conversationId: string) => dispatch(conversationId),
    refuseNext: (conversationId: string) => dispatch(conversationId, true),
    accept(conversationId: string) {
      admissions.get(conversationId)?.accept();
      admissions.delete(conversationId);
      inFlight.delete(conversationId);
    },
    commitWithoutAck(conversationId: string) {
      const row = disk.get(conversationId);
      assert.ok(row);
      const [head, ...tail] = real.parseHeldQueue(conversationId, row);
      assert.equal(head.id, inFlight.get(conversationId));
      if (tail.length) disk.set(conversationId, real.serializeHeldQueue(tail));
      else disk.delete(conversationId);
    },
    interrupt(conversationId: string) {
      const item = queued.find((entry) => entry.id === inFlight.get(conversationId));
      inFlight.delete(conversationId);
      admissions.delete(conversationId);
      if (item) holdFailed(conversationId, item);
    },
    remove(id: string) {
      for (const [conversationId, inflightId] of inFlight) {
        if (inflightId === id) {
          inFlight.delete(conversationId);
          admissions.delete(conversationId);
        }
      }
      replace(queued.filter((item) => item.id !== id));
    },
    // The app quits with every memory gone and opens again from storage only.
    crashAndReopen(draftOnly: (conversationId: string) => boolean = () => false) {
      queued = [];
      state = impl.emptyHeldQueueState;
      inFlight.clear();
      admissions.clear();
      const rows = [...disk].map(([conversationId, queue]) => ({ conversationId, queue }));
      const restored = impl.restoreHeldQueues(state, queued, rows, new Set(CONVERSATIONS));
      apply(restored);
      queued = [...restored.queued];
      appends.clear();
      for (const id of state.held) {
        if (impl.restoredQueueAppends(queued.filter((item) => item.conversationId === id), draftOnly(id))) appends.add(id);
      }
    },
  };
}

/** `retried` means that it failed, and that the user then sent again. */
type OracleMessage = { id: string; failedFirst: boolean; retried?: boolean };
type OracleConversation = {
  /** Whether the queue waits for the user to send again. It can outlive an emptied queue. */
  held: boolean;
  /** Whether storage has a row: the queue is waiting or going out one by one. */
  row: "none" | "ordinary" | "held" | "releasing";
  /** Whether the queue is older than the next message, as after a restart. */
  older: boolean;
  unsent: OracleMessage[];
  sent: string[];
  expected: string[];
  inFlight: string | null;
};

function createOracle() {
  const conversations = new Map<string, OracleConversation>(
    CONVERSATIONS.map((id) => [id, { held: false, row: "none", older: false, unsent: [], sent: [], expected: [], inFlight: null }]),
  );
  return conversations;
}

type Choice = { kind: string; conversation: number; pick: number };

const KINDS = [
  "firstSendFailed",
  "enqueue",
  "sendAgain",
  "dispatchNext",
  "accept",
  "refuse",
  "sendFailed",
  "stop",
  "remove",
  "crash",
  "ambiguousCrash",
] as const;

const choiceArbitrary: fc.Arbitrary<Choice> = fc.record({
  kind: fc.constantFrom(...KINDS),
  conversation: fc.nat(CONVERSATIONS.length - 1),
  pick: fc.nat(9),
});

/** Runs a sequence on both sides and returns a description of the first divergence. */
function runSequence(impl: Impl, choices: readonly Choice[]): string | null {
  const system = createSystem(impl);
  const oracle = createOracle();
  let counter = 0;
  const log: string[] = [];

  for (const [index, choice] of choices.entries()) {
    const id = CONVERSATIONS[choice.conversation];
    const model = oracle.get(id)!;
    const fresh = () => `m${++counter}`;
    const label = `step ${index} ${choice.kind}(${id})`;
    switch (choice.kind) {
      case "firstSendFailed": {
        if ((model.row !== "none" && model.row !== "ordinary") || model.inFlight !== null) continue;
        const messageId = fresh();
        model.row = "held";
        model.held = true;
        model.older = false;
        model.unsent.unshift({ id: messageId, failedFirst: true });
        model.expected.splice(model.sent.length, 0, messageId);
        system.firstSendFailed(id, messageId);
        break;
      }
      case "enqueue": {
        const messageId = fresh();
        if (model.row === "none") model.row = model.held ? "held" : "ordinary";
        model.unsent.push({ id: messageId, failedFirst: false });
        model.expected.push(messageId);
        system.enqueue(id, messageId);
        break;
      }
      case "sendAgain": {
        if (model.row !== "held") continue;
        const messageId = fresh();
        const at = model.unsent.findIndex((entry) => entry.failedFirst);
        const position = model.older ? model.unsent.length : at + 1;
        for (const entry of model.unsent) {
          if (entry.failedFirst) Object.assign(entry, { failedFirst: false, retried: true });
        }
        model.unsent.splice(position, 0, { id: messageId, failedFirst: false });
        model.expected.splice(model.sent.length + position, 0, messageId);
        model.inFlight = model.unsent[0].id;
        model.row = "releasing";
        model.held = false;
        model.older = false;
        system.sendAgain(id, messageId);
        break;
      }
      case "dispatchNext": {
        if (model.held || model.inFlight !== null || model.unsent.length === 0) continue;
        model.inFlight = model.unsent[0].id;
        system.dispatchNext(id);
        break;
      }
      case "accept": {
        if (model.inFlight === null) continue;
        const accepted = model.inFlight;
        model.unsent = model.unsent.filter((entry) => entry.id !== accepted);
        model.sent.push(accepted);
        model.inFlight = null;
        system.accept(id);
        break;
      }
      // The app refuses the head before it sends it, for example without a subscription.
      case "refuse": {
        if (model.held || model.inFlight !== null || model.unsent.length === 0) continue;
        if (model.row === "ordinary") {
          const [refused] = model.unsent.splice(0, 1);
          model.expected = model.expected.filter((entry) => entry !== refused.id);
        } else {
          model.unsent[0].failedFirst = true;
          model.row = "held";
          model.held = true;
        }
        system.refuseNext(id);
        break;
      }
      case "sendFailed":
      case "stop": {
        if (model.inFlight === null) continue;
        model.unsent[0].failedFirst = true;
        model.inFlight = null;
        model.row = "held";
        model.held = true;
        model.older = false;
        system.interrupt(id);
        break;
      }
      case "remove": {
        if (model.unsent.length === 0) continue;
        const [removed] = model.unsent.splice(choice.pick % model.unsent.length, 1);
        model.expected = model.expected.filter((entry) => entry !== removed.id);
        if (model.inFlight === removed.id) model.inFlight = null;
        system.remove(removed.id);
        break;
      }
      case "ambiguousCrash":
      case "crash": {
        if (choice.kind === "ambiguousCrash") {
          if (model.inFlight === null) continue;
          model.sent.push(model.inFlight);
          model.unsent.shift();
          system.commitWithoutAck(id);
        }
        for (const conversation of oracle.values()) {
          conversation.inFlight = null;
          conversation.row = conversation.unsent.length > 0 ? "held" : "none";
          conversation.held = conversation.unsent.length > 0;
          // In a conversation with no message, the next one is a first message again.
          conversation.older = conversation.held && !conversation.unsent.some((entry) => entry.failedFirst) &&
            (conversation.sent.length > 0 || conversation.unsent.some((entry) => entry.retried));
        }
        system.crashAndReopen((conversation) => oracle.get(conversation)!.sent.length === 0);
        break;
      }
    }
    for (const conversation of oracle.values()) {
      if (conversation.unsent.length === 0 && conversation.row !== "none") conversation.row = "none";
    }
    log.push(label);
    const divergence = compare(system, oracle);
    if (divergence) return `${divergence}\n  after: ${log.join(" -> ")}`;
  }
  return null;
}

function compare(system: ReturnType<typeof createSystem>, oracle: Map<string, OracleConversation>) {
  for (const [id, model] of oracle) {
    const unsentIds = model.unsent.map((entry) => entry.id);
    const memory = system.queued.filter((item) => item.conversationId === id).map((item) => item.id);
    // sent followed by held is everything that was expected, with no repeats.
    const accounted = [...model.sent, ...unsentIds];
    if (new Set(accounted).size !== accounted.length) return `${id}: a message is both sent and waiting, or twice in one`;
    if (accounted.join() !== model.expected.join()) return `${id}: lost or reordered user input`;
    const flags = system.queued.filter((item) => item.conversationId === id && item.failedFirstSend);
    if (flags.map((item) => item.id).join() !== model.unsent.filter((item) => item.failedFirst).map((item) => item.id).join()) {
      return `${id}: incorrect retry position`;
    }
    if (memory.join() !== unsentIds.join()) {
      return `${id}: memory queue [${memory.join()}] but the oracle expects [${unsentIds.join()}]`;
    }
    const row = system.disk.get(id);
    if (unsentIds.length > 0 && row === undefined) {
      return `${id}: [${unsentIds.join()}] are waiting but storage has no row`;
    }
    if (unsentIds.length === 0 && row !== undefined) return `${id}: storage keeps a row for an empty queue`;
    if (row !== undefined) {
      const onDisk = (JSON.parse(row) as QueuedMessage[]).map((item) => item.id);
      if (onDisk.join() !== unsentIds.join()) {
        return `${id}: storage holds [${onDisk.join()}] but the oracle expects [${unsentIds.join()}]`;
      }
    }
    if (system.held.has(id) !== model.held) {
      return `${id}: held is ${String(system.held.has(id))} but the oracle says ${model.row}`;
    }
    const flying = system.inFlight.get(id) ?? null;
    if (flying !== model.inFlight) return `${id}: in flight ${flying ?? "none"} but the oracle says ${model.inFlight ?? "none"}`;
  }
  return null;
}

/** Throws, with the seed and the shrunk sequence, when the impl diverges. */
async function check(impl: Impl, runs = RUNS) {
  await fc.assert(
    fc.property(fc.array(choiceArbitrary, { maxLength: 40 }), (choices) => {
      const divergence = runSequence(impl, choices);
      if (divergence) throw new Error(divergence);
    }),
    {
      seed: SEED, numRuns: runs,
      examples: [
        ["firstSendFailed", "enqueue", "sendAgain", "accept", "dispatchNext", "sendFailed", "crash"],
        ["firstSendFailed", "enqueue", "sendAgain", "ambiguousCrash"],
        ["enqueue", "dispatchNext", "crash"],
        ["firstSendFailed", "enqueue", "sendAgain", "crash", "sendAgain"],
      ].map((steps): [Choice[]] => [steps.map((kind) => ({ kind, conversation: 0, pick: 0 }))]),
    },
  );
}

test("the held queue module agrees with the oracle after every step", async () => {
  await check(real);
});

test("a crash after sending again and before the first message is accepted keeps the whole queue", () => {
  const system = createSystem(real);
  system.firstSendFailed("c1", "first");
  system.enqueue("c1", "queued");
  system.sendAgain("c1", "again");
  assert.deepEqual(system.inFlight.get("c1"), "first", "the first message is on its way, not accepted");
  system.crashAndReopen();
  assert.deepEqual(system.queued.map((item) => item.id), ["first", "again", "queued"]);
  assert.equal(system.held.has("c1"), true, "the reopened queue is held, so nothing sends by itself");
  assert.equal(system.inFlight.size, 0);
});

test("storage and memory stay equal after each accepted message", () => {
  const system = createSystem(real);
  system.firstSendFailed("c1", "a");
  system.enqueue("c1", "b");
  system.sendAgain("c1", "c");
  system.accept("c1");
  assert.deepEqual((JSON.parse(system.disk.get("c1")!) as QueuedMessage[]).map((item) => item.id), ["c", "b"]);
  system.dispatchNext("c1");
  system.accept("c1");
  system.dispatchNext("c1");
  system.accept("c1");
  assert.equal(system.disk.has("c1"), false, "the row goes away with the last accepted message");
});

// Each mutant breaks one rule of the module. The suite has to notice.
const mutants: Record<string, Impl> = {
  "consumes at admission before the ack": {
    ...real,
    queuedAdmission: (admission, current, hide, consume) => real.queuedAdmission({ ...admission, durable: false }, current, hide, consume),
  },
  "forgets the failed head": {
    ...real,
    markFailedHead: (queued) => queued,
  },
  "loses a line": {
    ...real,
    syncHeldQueues: (state, queued) => {
      const dropped = queued.length > 1 ? queued.slice(0, -1) : queued;
      return real.syncHeldQueues(state, dropped);
    },
  },
  "does not persist": {
    ...real,
    syncHeldQueues: (state, queued) => ({ ...real.syncHeldQueues(state, queued), writes: [] }),
  },
  "reorders": {
    ...real,
    syncHeldQueues: (state, queued) => real.syncHeldQueues(state, [...queued].reverse()),
  },
  "duplicates after reopen": {
    ...real,
    restoreHeldQueues: (state, queued, rows, ids) => {
      const restored = real.restoreHeldQueues(state, queued, rows, ids);
      return { ...restored, queued: restored.queued.length > 0 ? [restored.queued[0], ...restored.queued] : restored.queued };
    },
  },
  "does not save an ordinary queue": {
    ...real,
    syncHeldQueues: (state, queued) => real.syncHeldQueues(
      state,
      queued.filter(({ conversationId }) => state.held.has(conversationId!) || state.releasing.has(conversationId!)),
    ),
  },
  "keeps a refused message in an ordinary queue": {
    ...real,
    queuedAdmission: (admission, ...rest) => real.queuedAdmission({ ...admission, released: true }, ...rest),
  },
  "keeps the failed mark after the user sends again": {
    ...real,
    withMessageAfterFailedFirst: (queued, conversationId, item) => real.withMessageAfterFailedFirst(queued, conversationId, item)
      ?.map((entry) => entry.failedFirstSend === false ? { ...entry, failedFirstSend: true } : entry) ?? null,
  },
  "sends the next message before the queue after a restart": {
    ...real,
    restoredQueueAppends: () => false,
  },
  "sends the next message after the queue when a first message failed": {
    ...real,
    restoredQueueAppends: () => true,
  },
  "clears the disk copy on Retry": {
    ...real,
    setConversationHeld: (state, queued, conversationId, held) => {
      const step = real.setConversationHeld(state, queued, conversationId, held);
      if (held || state.held.has(conversationId) === held) return step;
      const saved = new Map(step.state.saved);
      saved.delete(conversationId);
      return {
        state: { ...step.state, saved },
        writes: [...step.writes.filter((write) => write.conversationId !== conversationId), { conversationId, queue: null }],
      };
    },
  },
};

for (const [name, impl] of Object.entries(mutants)) {
  test(`the suite catches a module that ${name}`, async () => {
    await assert.rejects(check(impl), /Property failed after/);
  });
}
