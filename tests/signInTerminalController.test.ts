import assert from "node:assert/strict";
import test from "node:test";
import {
  createSignInTerminalController,
  type SignInTerminalCallbacks,
} from "../src/signInTerminalController.ts";

function harness(callbacks: SignInTerminalCallbacks = {}) {
  const log: string[] = [];
  const shown: Array<string | null> = [];
  const watchers = new Map<string, () => void>();
  const controller = createSignInTerminalController({
    setSessionId: (sessionId) => shown.push(sessionId),
    dismiss: async (sessionId) => {
      log.push(`dismiss ${sessionId}`);
    },
    watchExit: (sessionId, onExit) => {
      log.push(`watch ${sessionId}`);
      watchers.set(sessionId, onExit);
      return () => {
        log.push(`unwatch ${sessionId}`);
        watchers.delete(sessionId);
      };
    },
    callbacks: () => ({
      onEnd: () => log.push("end"),
      onForgotten: () => log.push("forgotten"),
      ...callbacks,
    }),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { controller, log, shown, watchers, settle };
}

test("a late exit of an old login does not end the new login", async () => {
  const { controller, log, shown, settle } = harness();
  controller.start("login-a");
  controller.start("login-b");
  // The listener of A still runs: React has not changed it yet.
  controller.exited("login-a", 0);
  await settle();
  assert.deepEqual(shown, ["login-a", "login-b"]);
  assert.deepEqual(log, ["dismiss login-a", "forgotten"]);
  // The exit of B ends B.
  controller.exited("login-b", 0);
  await settle();
  assert.deepEqual(shown, ["login-a", "login-b", null]);
  assert.deepEqual(log, ["dismiss login-a", "forgotten", "dismiss login-b", "end", "forgotten"]);
});

test("a failed login stays until the user closes it", async () => {
  const { controller, log, shown, settle } = harness();
  controller.start("login-a");
  controller.exited("login-a", 1);
  await settle();
  assert.deepEqual(shown, ["login-a"]);
  assert.deepEqual(log, []);
  controller.end();
  controller.end();
  await settle();
  assert.deepEqual(shown, ["login-a", null]);
  assert.deepEqual(log, ["dismiss login-a", "end", "forgotten"]);
});

test("a panel that goes away ends its running login", async () => {
  const { controller, log, shown, settle } = harness();
  controller.start("login-a");
  controller.setActive(false);
  await settle();
  assert.deepEqual(shown, ["login-a", null]);
  assert.deepEqual(log, ["dismiss login-a", "end", "forgotten"]);
  // A later exit of the login changes nothing.
  controller.exited("login-a", 0);
  controller.setActive(false);
  await settle();
  assert.deepEqual(log, ["dismiss login-a", "end", "forgotten"]);
});

test("a login that starts after its panel went away ends at once", async () => {
  const { controller, log, shown, settle } = harness();
  controller.setActive(false);
  controller.start("login-a");
  await settle();
  assert.deepEqual(shown, []);
  assert.deepEqual(log, ["dismiss login-a", "end", "forgotten"]);
  // The panel shows again: a new login shows.
  controller.setActive(true);
  controller.start("login-b");
  assert.deepEqual(shown, ["login-b"]);
});

test("a detached login runs on, and Halv forgets it after its exit", async () => {
  const left: string[] = [];
  const { controller, log, shown, watchers, settle } = harness({
    onLeave: (sessionId) => {
      left.push(sessionId);
      return "detach";
    },
  });
  controller.start("login-a");
  controller.setActive(false);
  await settle();
  assert.deepEqual(left, ["login-a"]);
  assert.deepEqual(shown, ["login-a", null]);
  // No stop of the login: only a watch of its exit.
  assert.deepEqual(log, ["watch login-a"]);
  watchers.get("login-a")!();
  watchers.get("login-a")?.();
  await settle();
  assert.deepEqual(log, ["watch login-a", "unwatch login-a", "dismiss login-a", "end", "forgotten"]);
});

test("only the login of the panel goes when the panel goes away", async () => {
  const { controller, log, settle } = harness({
    onLeave: (sessionId) => (sessionId === "login-b" ? "end" : "detach"),
  });
  controller.start("login-a");
  controller.start("login-b");
  controller.setActive(false);
  await settle();
  // A ended when B replaced it. B ends now. No other terminal is touched.
  assert.deepEqual(log, ["dismiss login-a", "dismiss login-b", "end", "forgotten", "forgotten"]);
});
