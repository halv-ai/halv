import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

type SettingsModule = typeof import("../src/components/SettingsConnections.tsx");

test("the auto-continue opt-in is available with no Halv account only while agent chat is enabled", async () => {
  // Xterm is browser-only, and the sign-in terminal is not open in this test.
  const terminal = "\0settings-test-terminal";
  const server = await createServer({
    appType: "custom",
    logLevel: "silent",
    plugins: [{
      name: "settings-test-terminal",
      enforce: "pre",
      resolveId(id) {
        if (id === "./TerminalPanel") return terminal;
      },
      load(id) {
        if (id === terminal) {
          return 'export function TerminalPanel() { throw new Error("Unexpected sign-in terminal"); }';
        }
      },
    }],
    server: { hmr: false, middlewareMode: true, watch: null },
  });
  try {
    const { SettingsConnections } = await server.ssrLoadModule(
      "/src/components/SettingsConnections.tsx",
    ) as SettingsModule;
    const { featureFlagStore } = await server.ssrLoadModule("/src/featureFlags.ts") as
      typeof import("../src/featureFlags");
    const { autoContinueSetting } = await server.ssrLoadModule("/src/agentAutoContinue.ts") as
      typeof import("../src/agentAutoContinue");
    const noop = () => {};
    const render = () => renderToStaticMarkup(React.createElement(SettingsConnections, {
      account: null,
      onAccountStatusChange: noop,
      onHalvSignIn: noop,
      chatGptConnected: false,
      chatGptPending: false,
      logoutPending: false,
      onChatGptLogin: noop,
      onChatGptLogout: noop,
      onConnectionsChanged: noop,
    }));
    assert.doesNotMatch(render(), /Continue automatically after a usage limit/);
    featureFlagStore.set("agentChat", true);

    const html = render();
    const checkboxMarkup = (markup: string) => markup.match(/<input\b[^>]*\bid="agent-auto-continue-setting"[^>]*>/)?.[0];
    const checkbox = checkboxMarkup(html);
    assert.ok(checkbox, "the auto-continue checkbox is present");
    assert.match(checkbox, /\btype="checkbox"/);
    assert.doesNotMatch(checkbox, /\b(?:checked|disabled)(?:=|\s|\/?>)/);
    assert.match(html, /Continue automatically after a usage limit/);
    assert.match(html, /shortened request, recent context, and any partial answer to another account or provider\./);
    assert.match(html, /never falls back to a paid API\./);
    assert.match(html, /If the agent used tools, you must continue manually\./);
    assert.match(html, /may violate its terms of service\./);

    autoContinueSetting.setEnabled(true);
    featureFlagStore.set("agentChat", false);
    assert.equal(checkboxMarkup(render()), undefined);
    featureFlagStore.set("agentChat", true);
    assert.match(checkboxMarkup(render()) ?? "", /\bchecked=""/);
  } finally {
    await server.close();
  }
});
