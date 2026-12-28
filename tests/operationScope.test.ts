import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { createOperationScope, useOperationScope } from "../src/operationScope.ts";

type Scope = ReturnType<typeof useOperationScope>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A screen that shows the text it loads, as a component does. */
function createScreen() {
  const screen = {
    text: "",
    async load(scope: Scope, result: Promise<string>, key = "load") {
      const operation = scope.begin(key);
      const text = await result;
      if (operation.isCurrent()) screen.text = text;
    },
  };
  return screen;
}

// The probe renders nothing, so React needs only this DOM member. React also
// reads `window` after the last test, thus the stub stays.
Object.defineProperty(globalThis, "window", { configurable: true, value: { HTMLIFrameElement: class {} } });

function mountHook(firstOwner: string, firstActive = true) {
  const ownerDocument = { nodeType: 9, addEventListener() {}, activeElement: null };
  const container = {
    nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument, addEventListener() {}, textContent: "",
  };
  const root = createRoot(container as unknown as Element);
  const scopes: Scope[] = [];
  function Probe({ owner, active }: { owner: string; active: boolean }) {
    scopes.push(useOperationScope(owner, active));
    return null;
  }
  const show = (owner: string, active = true): Scope => {
    flushSync(() => { root.render(createElement(Probe, { owner, active })); });
    return scopes[scopes.length - 1];
  };
  const unmount = () => { flushSync(() => { root.unmount(); }); };
  return { scope: show(firstOwner, firstActive), show, unmount };
}

test("the last operation of a key wins, in any order of completion", async () => {
  const scope = createOperationScope("a");
  const screen = createScreen();
  const [first, second] = [deferred<string>(), deferred<string>()];
  const loads = [screen.load(scope, first.promise), screen.load(scope, second.promise)];
  second.resolve("second");
  await loads[1];
  first.resolve("first");
  await loads[0];
  assert.equal(screen.text, "second");
});

test("the newest operation still updates the screen when the old one ends first", async () => {
  const scope = createOperationScope("a");
  const screen = createScreen();
  const [first, second] = [deferred<string>(), deferred<string>()];
  const loads = [screen.load(scope, first.promise), screen.load(scope, second.promise)];
  first.resolve("first");
  await loads[0];
  assert.equal(screen.text, "");
  second.resolve("second");
  await loads[1];
  assert.equal(screen.text, "second");
});

test("a new operation aborts the signal of the old one and leaves other keys alone", () => {
  const scope = createOperationScope("a");
  const old = scope.begin("load");
  const other = scope.begin("save");
  const latest = scope.begin("load");
  assert.deepEqual([old, other, latest].map((o) => [o.isCurrent(), o.signal.aborted]), [[false, true], [true, false], [true, false]]);
});

test("cancelAll stops every operation and the scope can start new ones", () => {
  const scope = createOperationScope("a");
  const operations = [scope.begin("load"), scope.begin("save")];
  scope.cancelAll();
  assert.deepEqual(operations.map((o) => o.isCurrent()), [false, false]);
  assert.equal(scope.begin("load").isCurrent(), true);
});

test("an abort listener that starts the key again keeps the last start", () => {
  const scope = createOperationScope("a");
  let restarted: ReturnType<Scope["begin"]> | undefined;
  scope.begin("load").signal.addEventListener("abort", () => { restarted = scope.begin("load"); });
  const replaced = scope.begin("load");
  assert.equal(replaced.isCurrent(), false);
  assert.equal(restarted?.isCurrent(), true);
});

test("a new owner drops the work of the old one, also after a return to it", async () => {
  const hook = mountHook("a");
  const screen = createScreen();
  const slow = deferred<string>();
  const load = screen.load(hook.scope, slow.promise);
  hook.show("b");
  const back = hook.show("a");
  slow.resolve("from the first visit to a");
  await load;
  assert.equal(screen.text, "");

  await screen.load(back, Promise.resolve("from the second visit to a"));
  assert.equal(screen.text, "from the second visit to a");
  hook.unmount();
});

test("an operation that starts after its owner left never becomes current", () => {
  const hook = mountHook("a");
  hook.show("b");
  // A handler of the render for `a` runs late, such as after a dialog.
  const late = hook.scope.begin("load");
  assert.deepEqual([late.owner, late.isCurrent(), late.signal.aborted], ["a", false, true]);
  const back = hook.show("a");
  const current = back.begin("load");
  assert.deepEqual([late.isCurrent(), current.isCurrent()], [false, true]);
  hook.scope.begin("load");
  assert.equal(current.isCurrent(), true, "the old scope cannot cancel the new one");
  hook.unmount();
});

test("an unmount drops the work in progress and any later start", () => {
  const hook = mountHook("a");
  const pending = hook.scope.begin("load");
  assert.equal(pending.isCurrent(), true);
  hook.unmount();
  assert.equal(pending.isCurrent(), false);
  assert.equal(hook.scope.begin("load").isCurrent(), false);
});

test("a render with the same owner keeps the work in progress", () => {
  const hook = mountHook("a");
  const pending = hook.scope.begin("load");
  assert.equal(hook.show("a"), hook.scope);
  assert.equal(pending.isCurrent(), true);
  hook.unmount();
});

test("an inactive owner starts nothing, and activation does not revive old work", () => {
  const hook = mountHook("a", false);
  const early = hook.scope.begin("load");
  assert.equal(early.isCurrent(), false);
  const open = hook.show("a", true).begin("load");
  assert.deepEqual([early.isCurrent(), open.isCurrent()], [false, true]);
  hook.show("a", false);
  hook.show("a", true);
  assert.deepEqual([early.isCurrent(), open.isCurrent()], [false, false]);
  hook.unmount();
});

test("an accepted send keeps its result with the owner that sent it", async () => {
  const hook = mountHook("a");
  const replies = new Map<string, string[]>();
  let shown = "";
  const send = async (scope: Scope, reply: Promise<string>) => {
    const operation = scope.begin("send");
    const text = await reply;
    replies.set(operation.owner, [...(replies.get(operation.owner) ?? []), text]);
    if (operation.isCurrent()) shown = text;
  };
  const [first, second] = [deferred<string>(), deferred<string>()];
  const sends = [send(hook.scope, first.promise), send(hook.scope, second.promise)];
  hook.show("b");
  first.resolve("one");
  second.resolve("two");
  await Promise.all(sends);
  assert.deepEqual([...replies], [["a", ["one", "two"]]]);
  assert.equal(shown, "");
  hook.unmount();
});
