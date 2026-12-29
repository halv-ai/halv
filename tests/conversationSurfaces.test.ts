import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("shows the terminal of an agent conversation in its own surface", () => {
  const source = readFileSync(
    new URL("../src/App.tsx", import.meta.url),
    "utf8",
  );

  assert.match(source, /await agentSessionStore\.kill\(entry\.session\.id\)/);
  assert.match(source, /await agentSessionStore\.create\(\{/);
  assert.match(source, /showProTerminalSurface[\s\S]*?<TerminalPanel/);
  assert.doesNotMatch(source, /<SessionSavingsMeter/);
  assert.match(
    source,
    /sessionBacked=\{isSessionBackend\([\s\S]*?currentConversation\?\.agentBackend,[\s\S]*?\)\}/,
  );
  assert.match(source, /className="conversation-mode-stack"/);
  assert.match(
    source,
    /terminalAgentSavingsTokens[\s\S]*?refreshSavingsTotals\(\)/,
  );
});

test("has no global switch between chat and terminal", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const panel = readFileSync(
    new URL("../src/components/AgentSessionsPanel.tsx", import.meta.url),
    "utf8",
  );

  for (const source of [app, panel]) assert.doesNotMatch(source, /proMode|ProModeToggle/);
  // One conversation moves to a terminal, and only from its own menu.
  assert.match(app, /data-continue-in-terminal[\s\S]*?void continueInTerminal\(\)/);
  assert.match(app, /async function continueInTerminal\(\)[\s\S]*?chatRouteIsHeld\(conversationId\)/);
  assert.match(panel, /agentTerminalMode\(terminalApp, probeForGhostty\(state\.probe\)\)/);
});

test("keeps the choice of the prepared tour and its draft together", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const firstRunCard = readFileSync(
    new URL("../src/components/FirstRunCard.tsx", import.meta.url),
    "utf8",
  );

  assert.match(
    app,
    /const \[draftAgentMode, setDraftAgentMode\] = useState\(\(\) => newConversationTools\(true\)\)/,
  );
  assert.ok(
    (app.match(/setDraftAgentMode\(conversationDefaultsRef\.current\.agentMode\)/g) ?? [])
      .length >= 4,
  );
  assert.match(
    app,
    /function handlePreparedTaskModeChange\([\s\S]*?ipc\.storage\.setConversationMode[\s\S]*?mode: requestedConversationMode/,
  );
  // A refused access change puts the mode of the draft back.
  assert.match(
    app,
    /!changed &&[\s\S]*?conversationModeChanged[\s\S]*?mode: previousConversationMode/,
  );
  assert.match(app, /<PreparedFirstTask[\s\S]*?error=\{chatError\b/);
  assert.match(firstRunCard, /role="alert"/);
});

test("falls back to Chat for a project-free draft", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(
    app,
    /function newDraftSettings\(guidedTask = guidedTaskPhase === "prepared"\)[\s\S]*?modeForComposerDraft\(guidedTask, draftAgentMode && hasProject\)/,
  );
  assert.match(app, /newDraftSettings\(options\.guidedTask\)/);
  // The first guided task creates its draft before the "prepared" phase renders.
  assert.match(app, /setDraft\(prompt, \{ guidedTask: true \}\)/);
  assert.match(app, /agentMode: draftAgentMode && hasProject/);
  assert.match(
    app,
    /const targetsProjectFreeDraft =[\s\S]*?requestProjectId === null[\s\S]*?startingConversation\.draftOnly/,
  );
  assert.match(
    app,
    /const requestConversationMode = targetsProjectFreeDraft[\s\S]*?\? "chat"/,
  );
  assert.match(
    app,
    /const requestAgentMode =[\s\S]*?!targetsProjectFreeDraft &&/,
  );
});

test("binds every guided tour project pick before draft creation", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const createDraft = app.slice(
    app.indexOf("  function newDraftSettings"),
    app.indexOf("  async function flushConversationDraft"),
  );
  const updateProject = app.slice(
    app.indexOf("  function updateSelectedProjectId"),
    app.indexOf("  async function loadProjects"),
  );

  assert.match(
    createDraft,
    /const projectId = selectedProjectIdRef\.current;/,
  );
  assert.doesNotMatch(createDraft, /\bselectedProjectId\b/);
  assert.match(createDraft, /projectId,/);
  assert.match(
    app,
    /const selectedProjectIdRef = useRef\(selectedProjectId\);[\s\S]*?useEffect\(\(\) => \{[\s\S]*?selectedProjectIdRef\.current = selectedProjectId;[\s\S]*?\}, \[selectedProjectId\]\);/,
  );
  assert.match(
    updateProject,
    /selectedProjectIdRef\.current = projectId;[\s\S]*?setSelectedProjectId\(projectId\);/,
  );

  const paths = [
    ["handleSelectProject", "handleSwitchProjectByFragment"],
    ["handleAddFolder", "handleCloneGithub"],
    ["handleCloneGithub", "handleRemoveProject"],
  ] as const;
  for (const [start, end] of paths) {
    const path = app.slice(
      app.indexOf(`  async function ${start}`),
      app.indexOf(`  async function ${end}`),
    );
    assert.match(path, /updateSelectedProjectId\(project\.id\)/);
    assert.match(
      path,
      /updateSelectedProjectId\(project\.id\)[\s\S]*?prepareGuidedFirstTask\([^)]*\)/,
    );
  }
});

test("opens the Agent sessions panel as a list of terminals", () => {
  const panel = readFileSync(
    new URL("../src/components/AgentSessionsPanel.tsx", import.meta.url),
    "utf8",
  );

  assert.match(panel, /"Open agent terminal"/);
  assert.match(panel, /<summary>\{t\("Advanced options"\)\}<\/summary>/);
  assert.match(
    panel,
    /Agents run in real terminals — savings still measured\./,
  );
  assert.match(panel, /agentKinds\.map\(\(kind\) =>/);
});

test("shows handoff context and terminal identity details", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

  assert.match(app, /appendNotice\(currentConversation\.id, notice\)/);
  assert.match(app, /conversation-terminal-handoff-notice/);
  assert.match(
    app,
    /focusSessionId=\{entry\?\.session\.id \?\? null\}/,
  );
});
