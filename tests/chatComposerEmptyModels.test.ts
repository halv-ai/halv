import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

// Node strips types but does not compile JSX. Vite loads the component the
// way the app does, and React stays the copy that this test imports.
type ComposerModule = typeof import("../src/components/ChatComposer.tsx");
type ComposerProps = Parameters<ComposerModule["ChatComposer"]>[0];
type CommandEntry = ComposerProps["commands"][number];

let server: ViteDevServer;
let composer: ComposerModule;

before(async () => {
  server = await createServer({
    appType: "custom",
    clearScreen: false,
    logLevel: "silent",
    optimizeDeps: { noDiscovery: true },
    server: { hmr: false, middlewareMode: true, watch: null },
  });
  composer = (await server.ssrLoadModule(
    "/src/components/ChatComposer.tsx",
  )) as ComposerModule;
});

after(async () => {
  await server?.close();
});

function command(name: string): CommandEntry {
  return {
    id: name,
    name,
    argsHint: "",
    description: name,
    category: "model",
    handler: () => undefined,
  } as unknown as CommandEntry;
}

function props(overrides: Partial<ComposerProps> = {}): ComposerProps {
  const noop = () => undefined;
  return {
    draft: "",
    conversations: [],
    references: [],
    onReferencesChange: noop,
    attachments: [],
    commands: [command("model"), command("effort")],
    models: [],
    directApiModelsAvailable: false,
    inTerminal: false,
    agentBackend: null,
    selectedModel: "gpt-5.5",
    resolvedModel: null,
    selectedEffort: "medium",
    fastMode: false,
    fastModeAvailable: false,
    currentProject: null,
    workspaceId: null,
    agentMode: true,
    agentModeAvailable: true,
    agentModeStatus: "",
    approvalPolicy: "on_request",
    workflowMode: "default",
    proxyDown: false,
    sendPending: false,
    steerAvailable: false,
    cancelAndRevertPending: false,
    stopAndRevertAvailable: false,
    stopRequested: false,
    queuedMessages: [],
    focusSignal: 0,
    dictationSignal: 0,
    dictationShortcut: "",
    mentionSeedPaths: [],
    mentionSeedSignal: 0,
    currentConversationId: null,
    credentialProfiles: [],
    credentialProfilesLoaded: true,
    credentialProfileId: null,
    onDraftChange: noop,
    readPromptHistory: () => [],
    onAttachmentsChange: noop,
    onModelChange: noop,
    onEffortChange: noop,
    onFastModeChange: noop,
    onOpenProjectSwitcher: noop,
    onCommandPaletteOpen: noop,
    onRunCommand: async () => undefined,
    onModeChange: noop,
    onWorkflowModeChange: async () => undefined,
    onQueueMessage: noop,
    onSteer: async () => undefined,
    onEditQueued: noop,
    onRemoveQueued: noop,
    onSend: noop,
    onCancel: noop,
    onCancelAndRevert: noop,
    onCredentialProfileChange: noop,
    ...overrides,
  } as ComposerProps;
}

function render(overrides: Partial<ComposerProps> = {}) {
  return ReactDOMServer.renderToStaticMarkup(
    React.createElement(composer.ChatComposer, props(overrides)),
  );
}

test("the composer renders with an empty model list", () => {
  // A new profile with no API key and no signed-in CLI has no model. The
  // app shows its "Not connected" state, so the composer must not throw.
  const html = render();
  assert.match(html, /aria-label="Message"/);
  // With no model, the composer shows no model to choose.
  assert.doesNotMatch(html, /Response options/);
});

test("the slash palette works with an empty model list", () => {
  assert.doesNotThrow(() => render({ draft: "/effort " }));
  assert.doesNotThrow(() => render({ draft: "/model " }));
});

test("the composer still shows the model when the list has one", () => {
  const html = render({
    models: [
      {
        id: "claude-cli/claude-opus-5-5",
        label: "Opus 5.5",
        provider: "claude_cli",
        reasoningEfforts: ["high"],
        defaultEffort: "high",
        supportsFastMode: false,
        agentBackend: "claude_session",
        agentSessionModel: "claude-opus-5-5",
      },
    ],
    selectedModel: "claude-cli/claude-opus-5-5",
    selectedEffort: "high",
  });
  assert.match(html, /Response options: Opus 5\.5/);
});

test("the picker and selected chip keep conversation titles outside the textarea", () => {
  const thread = { id: "a", title: "Roadmap", projectId: 1 } as ComposerProps["conversations"][number];
  const base = {
    conversations: [thread],
    currentProject: { id: 1, name: "Halv" } as ComposerProps["currentProject"],
  };
  assert.match(render({ ...base, draft: "@road" }), /@Roadmap/);
  const html = render({ ...base, references: [thread], draft: "Compare" });
  assert.match(html, /aria-label="Remove Roadmap"/);
  assert.match(html, />Compare<\/textarea>/);
});
