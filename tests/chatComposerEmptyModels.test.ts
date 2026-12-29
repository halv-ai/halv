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
    shortcutOverrides: {},
    mentionSeedPaths: [],
    mentionSeedSignal: 0,
    currentConversationId: null,
    credentialProfiles: [],
    credentialProfilesLoaded: true,
    credentialProfileId: null,
    onDraftChange: noop,
    onEmptiedChange: noop,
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

type KeyHandler = (event: unknown) => void;

/** The key handler of the message field, taken from the rendered composer. */
function messageKeyHandler(overrides: Partial<ComposerProps>) {
  let handler: KeyHandler | undefined;
  const visit = (node: React.ReactNode) => {
    React.Children.forEach(node, (child) => {
      if (!React.isValidElement<{ children?: React.ReactNode; onKeyDown?: KeyHandler }>(child)) return;
      if (child.type === "textarea") handler = child.props.onKeyDown;
      visit(child.props.children);
    });
  };
  function Probe() {
    const tree = composer.ChatComposer(props(overrides));
    visit(tree);
    return tree;
  }
  ReactDOMServer.renderToStaticMarkup(React.createElement(Probe));
  assert.ok(handler, "the message field has a key handler");
  return handler;
}

function enter(repeat: boolean) {
  const state = { prevented: false };
  return {
    state,
    event: {
      key: "Enter",
      keyCode: 13,
      repeat,
      nativeEvent: { isComposing: false },
      currentTarget: { selectionStart: 5, selectionEnd: 5, value: "Hello" },
      preventDefault: () => {
        state.prevented = true;
      },
    },
  };
}

test("a held Enter does not submit the draft", () => {
  // Edit on a queued message moves the focus here while Enter is still down.
  const sent: string[] = [];
  const routes: [string, Partial<ComposerProps>][] = [
    ["send", {}],
    ["send", { sendPending: true }],
    ["steer", { sendPending: true, steerAvailable: true }],
  ];
  for (const [route, overrides] of routes) {
    const press = messageKeyHandler({
      ...overrides,
      draft: "Hello",
      onSend: () => void sent.push("send"),
      onSteer: async () => void sent.push("steer"),
    });
    const held = enter(true);
    press(held.event);
    assert.deepEqual(sent, [], `${route}: a repeat does nothing`);
    assert.equal(held.state.prevented, true, `${route}: a repeat adds no line break`);
    press(enter(false).event);
    assert.deepEqual(sent.splice(0), [route], `${route}: a new press submits`);
  }
});

test("the app owns the draft when Enter queues a message", () => {
  const actions: string[] = [];
  const press = messageKeyHandler({
    draft: "NEXT",
    sendPending: true,
    onSend: () => void actions.push("submit"),
    onDraftChange: () => void actions.push("draft"),
    onAttachmentsChange: () => void actions.push("attachments"),
  });
  press(enter(false).event);
  assert.deepEqual(actions, ["submit"]);
});
