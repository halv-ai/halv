import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

// Node strips types but does not compile JSX. Vite loads the component the
// way the app does.
type CardModule = typeof import("../src/components/AgentStopCard.tsx");

let server: ViteDevServer;
let card: CardModule;

before(async () => {
  server = await createServer({
    appType: "custom",
    clearScreen: false,
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    server: { hmr: false, middlewareMode: true, watch: null },
  });
  card = (await server.ssrLoadModule("/src/components/AgentStopCard.tsx")) as CardModule;
});

after(async () => {
  await server?.close();
});

const stop = {
  reason: "usageLimit" as const,
  window: "weekly" as const,
  progress: "none" as const,
  agentKind: "claude" as const,
  laneKind: "claudeSubscription",
  accountId: "acct-a",
  agentSessionId: "session-a",
};

const targets = {
  claudeAccounts: [
    {
      kind: "claudeAccount" as const,
      accountId: "acct-b",
      email: "b@example.test",
      plan: "Max",
      blocker: null,
    },
  ],
  claudeBlocker: null,
  codex: {
    kind: "codex" as const,
    model: "codex-model",
    label: "Codex model",
    email: null,
    plan: null,
    blocker: null,
  },
};

function render(extra: { notice?: React.ReactNode; offer?: React.ReactNode } = {}) {
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(card.AgentStopCard, {
      accountEmail: "a@example.test",
      contextPreview: "context",
      errorText: null,
      onContinue: () => {},
      pending: false,
      stop,
      targets,
      ...extra,
    }),
  );
}

test("the stop card has no notice or offer area when nothing fills them", () => {
  const html = render();
  assert.match(html, /Stopped: weekly limit/);
  assert.doesNotMatch(html, /data-agent-stop-notice/);
  assert.doesNotMatch(html, /data-agent-stop-offer/);
});

test("the stop card shows the notice under the title and the offer after the actions", () => {
  const html = render({
    notice: React.createElement("span", null, "NOTICE-SLOT"),
    offer: React.createElement("span", null, "OFFER-SLOT"),
  });
  const title = html.indexOf("Stopped: weekly limit");
  const notice = html.indexOf("NOTICE-SLOT");
  const actions = html.indexOf('data-agent-stop-target="codex"');
  const offer = html.indexOf("OFFER-SLOT");
  assert.ok(title >= 0 && notice > title, "the notice follows the title");
  assert.ok(actions > notice, "the actions follow the notice");
  assert.ok(offer > actions, "the offer follows the actions");
});
