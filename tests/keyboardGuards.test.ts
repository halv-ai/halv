import assert from "node:assert/strict";
import test from "node:test";
import {
  focusFirstEnabled,
  focusFirstLive,
  ignoreHeldActivationAfterFocusMove,
  isTabKey,
  wrapDialogTab,
} from "../src/keyboardGuards.ts";

type KeyListener = (event: Pick<KeyboardEvent, "key" | "repeat" | "preventDefault" | "stopPropagation">) => void;

function keyboardDocument() {
  const listeners = new Map<string, KeyListener>();
  const document = {
    addEventListener(type: string, listener: KeyListener, capture: boolean) {
      assert.equal(capture, true);
      listeners.set(type, listener);
    },
    removeEventListener(type: string, listener: KeyListener, capture: boolean) {
      if (capture && listeners.get(type) === listener) listeners.delete(type);
    },
  };
  function dispatch(type: string, key: string, repeat: boolean) {
    const calls: string[] = [];
    listeners.get(type)?.({
      key,
      repeat,
      preventDefault: () => calls.push("preventDefault"),
      stopPropagation: () => calls.push("stopPropagation"),
    });
    return calls;
  }
  return { document, listeners, dispatch };
}

for (const release of ["keydown", "keyup"]) {
  test(`held activation after a focus move stops on the first fresh ${release}`, (t) => {
    const { document, listeners, dispatch } = keyboardDocument();
    const original = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", { configurable: true, value: document });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, "document", original);
      else Reflect.deleteProperty(globalThis, "document");
    });

    ignoreHeldActivationAfterFocusMove();
    assert.deepEqual([...listeners.keys()].sort(), ["keydown", "keyup"]);
    assert.deepEqual(dispatch("keydown", "ArrowDown", true), []);
    for (const key of ["Enter", " ", "Enter"]) {
      assert.deepEqual(dispatch("keydown", key, true), ["preventDefault", "stopPropagation"]);
    }
    assert.deepEqual(dispatch(release, "Enter", false), []);
    assert.equal(listeners.size, 0);
    for (const key of ["Enter", " "]) {
      assert.deepEqual(dispatch("keydown", key, true), []);
    }
  });
}

test("dialog Tab wraps at either end and otherwise leaves native navigation alone", () => {
  const ownerDocument = {
    activeElement: null as unknown,
    defaultView: { getComputedStyle: () => ({ visibility: "visible" }) },
  };
  function control(visible = true) {
    return {
      closest: () => null,
      getClientRects: () => visible ? [{}] : [],
      focus() { ownerDocument.activeElement = this; },
    };
  }
  const [first, middle, last] = [control(), control(), control()];
  const controls = [control(false), first, middle, last, control(false)];
  const container = { ownerDocument, querySelectorAll: () => controls } as unknown as HTMLElement;

  function press(shiftKey: boolean, key = "Tab") {
    let prevented = false;
    const handled = wrapDialogTab({ key, shiftKey, preventDefault: () => { prevented = true; } }, container);
    assert.equal(prevented, handled);
    return handled;
  }
  first.focus();
  assert.equal(press(false), false);
  assert.equal(press(true), true);
  assert.equal(ownerDocument.activeElement, last);
  assert.equal(press(false, "ArrowDown"), false);
  assert.equal(press(false), true);
  assert.equal(ownerDocument.activeElement, first);
  middle.focus();
  assert.equal(press(false), false);
  assert.equal(press(true), false);
  assert.equal(ownerDocument.activeElement, middle);
  controls.length = 0;
  assert.equal(press(false), false);
});

test("a native listener reads Shift+Tab from the code when WebKitGTK gives no name", () => {
  assert.equal(isTabKey({ key: "Tab", code: "Tab" }), true);
  assert.equal(isTabKey({ key: "Unidentified", code: "Tab" }), true);
  assert.equal(isTabKey({ key: "Unidentified", code: "KeyA" }), false);
  // A layout can put another key on the place of Tab.
  assert.equal(isTabKey({ key: "Escape", code: "Tab" }), false);
});

test("initial focus skips disabled controls and falls back to the dialog", () => {
  const focused: string[] = [];
  const control = (name: string, disabled: boolean) => ({ disabled, focus: () => focused.push(name) });
  const dialog = control("dialog", false);

  focusFirstEnabled([control("new", false), control("close", false)], dialog);
  focusFirstEnabled([control("new", true), control("close", false)], dialog);
  focusFirstEnabled([null, control("close", true)], dialog);

  assert.deepEqual(focused, ["new", "close", "dialog"]);
});

test("restored focus skips a trigger that left the page or refuses the focus", () => {
  let active: unknown = null;
  const target = (name: string, isConnected: boolean, takesFocus = true) => {
    const node = { name, isConnected, focus: () => (takesFocus ? (active = node) : undefined) };
    return node;
  };
  const detached = target("more", false);
  const hidden = target("hidden", true, false);
  const menu = target("menu", true);

  assert.equal(focusFirstLive([detached, null, hidden, menu], () => active)?.name, "menu");
  assert.equal(active, menu);
  active = null;
  assert.equal(focusFirstLive([detached, undefined], () => active), null);
  assert.equal(active, null);
});
