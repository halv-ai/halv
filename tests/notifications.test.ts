import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  notificationEnabled,
  notificationPermissionAction,
  sendChatBanner,
  sendTestNotificationLater,
  TEST_NOTIFICATION_DELAY_MS,
} from "../src/notifications.ts";
import type { AppPreferences } from "../src/types.ts";

function preferences(
  overrides: Partial<AppPreferences> = {},
): AppPreferences {
  return {
    subagentConcurrencyLimit: null,
    completionNotifications: "background",
    permissionNotifications: true,
    questionNotifications: true,
    ...overrides,
  };
}

test("completion delivery supports never, background, and always", () => {
  assert.equal(notificationEnabled(preferences({ completionNotifications: "never" }), "completion", false), false);
  assert.equal(notificationEnabled(preferences(), "completion", false), true);
  assert.equal(notificationEnabled(preferences(), "completion", true), false);
  assert.equal(notificationEnabled(preferences({ completionNotifications: "always" }), "completion", true), true);
});

test("permission and question toggles are independent", () => {
  const value = preferences({ permissionNotifications: false, questionNotifications: true });
  assert.equal(notificationEnabled(value, "permission", false), false);
  assert.equal(notificationEnabled(value, "question", false), true);
  assert.equal(notificationEnabled(value, "question", true), false);
});

test("an error banner ignores the never setting but keeps the focus rule", () => {
  const never = preferences({ completionNotifications: "never" });
  assert.equal(notificationEnabled(never, "error", false), true);
  assert.equal(notificationEnabled(never, "error", true), false);
  assert.equal(notificationEnabled(preferences(), "error", false), true);
  assert.equal(notificationEnabled(preferences(), "error", true), false);
  const always = preferences({ completionNotifications: "always" });
  assert.equal(notificationEnabled(always, "error", true), true);
  assert.equal(notificationEnabled(null, "error", false), true);
  assert.equal(notificationEnabled(null, "error", true), false);
});

test("an error banner ignores the permission and question toggles", () => {
  const value = preferences({
    permissionNotifications: false,
    questionNotifications: false,
  });
  assert.equal(notificationEnabled(value, "error", false), true);
});

function chatBannerCalls(isMac: boolean, allowed = true) {
  const calls: string[] = [];
  const done = sendChatBanner(
    { title: "Halv finished", body: "Fix the tab order", kind: "completion" },
    isMac,
    {
      native: ({ title, kind }) => {
        calls.push(`native ${title} ${kind}`);
        return Promise.resolve();
      },
      pluginAllows: () => {
        calls.push("pluginAllows");
        return Promise.resolve(allowed);
      },
      plugin: ({ title }) => {
        calls.push(`plugin ${title}`);
      },
    },
  );
  return done.then(() => calls);
}

test("a chat banner on macOS never reaches the plugin", async () => {
  assert.deepEqual(await chatBannerCalls(true), ["native Halv finished completion"]);
});

test("a chat banner on Windows and Linux follows the plugin permission", async () => {
  assert.deepEqual(await chatBannerCalls(false), ["pluginAllows", "plugin Halv finished"]);
  assert.deepEqual(await chatBannerCalls(false, false), ["pluginAllows"]);
});

test("the macOS app contains no crate of the old notification API", () => {
  // macOS refuses the old API in a process that also uses the new one, and no
  // banner shows. A crate in another table would reach the macOS app.
  const manifest = readFileSync("src-tauri/Cargo.toml", "utf8");
  const tables = manifest.split(/^(?=\[)/m);
  for (const crate of ["notify-rust", "tauri-plugin-notification"]) {
    const users = tables.filter((table) => new RegExp(`^${crate}\\b`, "m").test(table));
    assert.equal(users.length, 1, crate);
    const [header] = users[0].split("\n");
    assert.match(header, /^\[target\./, crate);
    assert.ok(
      !header.includes("macos") || header.includes('not(target_os = "macos")'),
      `${crate} is in ${header}`,
    );
  }
  const main = readFileSync("src-tauri/capabilities/default.json", "utf8");
  assert.doesNotMatch(main, /"notification:/);
});

test("the settings notice names the fix for each macOS state", () => {
  assert.equal(notificationPermissionAction("denied"), "openSettings");
  assert.equal(notificationPermissionAction("bannersOff"), "openSettings");
  assert.equal(notificationPermissionAction("notDetermined"), "request");
  assert.equal(notificationPermissionAction("granted"), null);
  assert.equal(notificationPermissionAction("unknown"), null);
});

test("the settings test banner waits so the user can put another app in front", async () => {
  // No banner shows while Halv is the frontmost app.
  const events: string[] = [];
  let releaseWait: () => void = () => {};
  const waits: number[] = [];
  const done = sendTestNotificationLater({
    send: async () => {
      events.push("send");
    },
    wait: (ms) => {
      waits.push(ms);
      return new Promise<void>((resolve) => {
        releaseWait = resolve;
      });
    },
  });
  await Promise.resolve();
  assert.deepEqual(events, [], "the banner must not go out while Halv is in front");
  assert.deepEqual(waits, [TEST_NOTIFICATION_DELAY_MS]);
  assert.ok(TEST_NOTIFICATION_DELAY_MS >= 3_000);
  releaseWait();
  await done;
  assert.deepEqual(events, ["send"]);
});
