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
  | "withFailedFirst"
  | "withMessageAfterFailedFirst"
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
  const setHeld = (conversationId: string, held: boolean) =>
    apply(impl.setConversationHeld(state, queued, conversationId, held));
  const dispatch = (conversationId: string) => {
    if (state.held.has(conversationId) || inFlight.has(conversationId)) return;
    const next = queued.find((item) => item.conversationId === conversationId);
    if (next) inFlight.set(conversationId, next.id);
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
      const next = impl.withMessageAfterFailedFirst(queued, conversationId, message(id, conversationId));
      if (next) replace(next);
      setHeld(conversationId, false);
      if (next) dispatch(conversationId);
    },
    dispatchNext: dispatch,
    accept(conversationId: string) {
      const id = inFlight.get(conversationId);
      inFlight.delete(conversationId);
      replace(queued.filter((item) => item.id !== id));
    },
    sendFailed(conversationId: string) {
      const id = inFlight.get(conversationId);
      inFlight.delete(conversationId);
      if (queued.find((item) => item.id === id)?.failedFirstSend) setHeld(conversationId, true);
    },
    stop(conversationId: string) {
      inFlight.delete(conversationId);
    },
    remove(id: string) {
      for (const [conversationId, inflightId] of inFlight) {
        if (inflightId === id) inFlight.delete(conversationId);
      }
      replace(queued.filter((item) => item.id !== id));
    },
    // The app quits with every memory gone and opens again from storage only.
    crashAndReopen() {
      queued = [];
      state = impl.emptyHeldQueueState;
      inFlight.clear();
      const rows = [...disk].map(([conversationId, queue]) => ({ conversationId, queue }));
      const restored = impl.restoreHeldQueues(state, queued, rows, new Set(CONVERSATIONS));
      apply(restored);
      queued = [...restored.queued];
    },
  };
}

type OracleMessage = { id: string; failedFirst: boolean };
type OracleConversation = {
  /** Whether the queue waits for the user to send again. It can outlive an emptied queue. */
  held: boolean;
  /** Whether storage has a row: the queue is waiting or going out one by one. */
  row: "none" | "held" | "releasing";
  unsent: OracleMessage[];
  sent: string[];
  expected: string[];
  inFlight: string | null;
};

function createOracle() {
  const conversations = new Map<string, OracleConversation>(
    CONVERSATIONS.map((id) => [id, { held: false, row: "none", unsent: [], sent: [], expected: [], inFlight: null }]),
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
  "sendFailed",
  "stop",
  "remove",
  "crash",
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
        if (model.row !== "none" || model.unsent.length > 0) continue;
        const messageId = fresh();
        model.row = "held";
        model.held = true;
        model.unsent = [{ id: messageId, failedFirst: true }];
        model.expected.push(messageId);
        system.firstSendFailed(id, messageId);
        break;
      }
      case "enqueue": {
        if (model.row === "none") continue;
        const messageId = fresh();
        model.unsent.push({ id: messageId, failedFirst: false });
        model.expected.push(messageId);
        system.enqueue(id, messageId);
        break;
      }
      case "sendAgain": {
        if (model.row !== "held") continue;
        const messageId = fresh();
        const at = model.unsent.findIndex((entry) => entry.failedFirst);
        if (at !== -1) {
          model.unsent.splice(at + 1, 0, { id: messageId, failedFirst: false });
          model.expected.push(messageId);
          model.inFlight = model.unsent[0].id;
        }
        model.row = "releasing";
        model.held = false;
        system.sendAgain(id, messageId);
        break;
      }
      case "dispatchNext": {
        if (model.row !== "releasing" || model.inFlight !== null || model.unsent.length === 0) continue;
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
      case "sendFailed": {
        if (model.inFlight === null) continue;
        const failed = model.unsent.find((entry) => entry.id === model.inFlight);
        model.inFlight = null;
        if (failed?.failedFirst) {
          model.row = "held";
          model.held = true;
        }
        system.sendFailed(id);
        break;
      }
      case "stop": {
        if (model.inFlight === null) continue;
        model.inFlight = null;
        system.stop(id);
        break;
      }
      case "remove": {
        if (model.unsent.length === 0) continue;
        const [removed] = model.unsent.splice(choice.pick % model.unsent.length, 1);
        if (model.inFlight === removed.id) model.inFlight = null;
        system.remove(removed.id);
        break;
      }
      case "crash": {
        for (const conversation of oracle.values()) {
          conversation.inFlight = null;
          conversation.row = conversation.unsent.length > 0 ? "held" : "none";
          conversation.held = conversation.unsent.length > 0;
        }
        system.crashAndReopen();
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
    if (accounted.some((messageId) => !model.expected.includes(messageId))) return `${id}: a message nobody created`;
    if (memory.join() !== unsentIds.join()) {
      return `${id}: memory queue [${memory}] but the oracle expects [${unsentIds}]`;
    }
    const row = system.disk.get(id);
    if (unsentIds.length > 0 && row === undefined) {
      return `${id}: [${unsentIds}] are waiting but storage has no row`;
    }
    if (unsentIds.length === 0 && row !== undefined) return `${id}: storage keeps a row for an empty queue`;
    if (row !== undefined) {
      const onDisk = (JSON.parse(row) as QueuedMessage[]).map((item) => item.id);
      if (onDisk.join() !== unsentIds.join()) {
        return `${id}: storage holds [${onDisk}] but the oracle expects [${unsentIds}]`;
      }
    }
    if (system.held.has(id) !== model.held) {
      return `${id}: held is ${system.held.has(id)} but the oracle says ${model.row}`;
    }
    const flying = system.inFlight.get(id) ?? null;
    if (flying !== model.inFlight) return `${id}: in flight ${flying} but the oracle says ${model.inFlight}`;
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
    { seed: SEED, numRuns: runs },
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
  assert.deepEqual(JSON.parse(system.disk.get("c1")!).map((item: QueuedMessage) => item.id), ["c", "b"]);
  system.dispatchNext("c1");
  system.accept("c1");
  system.dispatchNext("c1");
  system.accept("c1");
  assert.equal(system.disk.has("c1"), false, "the row goes away with the last accepted message");
});

// Each mutant breaks one rule of the module. The suite has to notice.
const mutants: Record<string, Impl> = {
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
