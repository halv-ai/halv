import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error Node's test runner needs the source extension.
import {
  agentKindForBackend,
  agentSessionForConversationMode,
  conversationAgentKind,
  conversationDisplayTitle,
  conversationNamingTerminal,
  conversationNamingTitle,
  conversationTerminalStatus,
  modeForComposerDraft,
  terminalBackendForConversation,
  modeForConversationSelection,
} from "../src/conversationMode.ts";
import type { AgentSessionEntry } from "../src/agentSessions.ts";

function entry(
  id: string,
  mode: "gui" | "terminal_embedded",
): AgentSessionEntry {
  return {
    session: {
      id,
      agentKind: "codex",
      laneKind: "codexChatGpt",
      mode,
      conversationId: "conversation-1",
      cwd: "/tmp/project",
      pid: 1,
      status: "running",
      createdAt: "2026-08-17T12:00:00Z",
      lastActiveAt: "2026-08-17T12:00:00Z",
    },
    transcript: [],
    turns: [],
    totals: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      totalCostUsd: 0,
      savingsTokens: 0,
    },
    model: null,
    turnSequence: 0,
    turnActive: false,
  };
}

test("stores mode on the conversation while Pro only selects the next default", () => {
  const chat = { mode: "chat" as const };
  const agent = { mode: "agent" as const };

  assert.equal(modeForConversationSelection(chat), "chat");
  assert.equal(modeForConversationSelection(agent), "agent");
  assert.equal(modeForConversationSelection(undefined), "chat");
});

test("ACP runs in chat and cannot continue in a terminal", () => {
  assert.equal(agentKindForBackend("acp_session"), "acp");
  assert.equal(terminalBackendForConversation({ mode: "chat", agentBackend: "acp_session" }, null), null);
});

test("maps the Grok session backend to the Grok agent", () => {
  assert.equal(agentKindForBackend("grok_session"), "grok");
});

test("selection restores the session that matches the conversation mode", () => {
  const gui = entry("gui-session", "gui");
  const terminal = entry("terminal-session", "terminal_embedded");

  assert.equal(
    agentSessionForConversationMode([gui, terminal], "conversation-1", "chat")
      ?.session.id,
    "gui-session",
  );
  assert.equal(
    agentSessionForConversationMode(
      [gui, terminal],
      "conversation-1",
      "agent",
    )?.session.id,
    "terminal-session",
  );
});

function ended(
  item: AgentSessionEntry,
  createdAt: string,
  lastActiveAt = createdAt,
): AgentSessionEntry {
  return {
    ...item,
    session: { ...item.session, status: "exited", createdAt, lastActiveAt },
  };
}

function live(
  item: AgentSessionEntry,
  status: "running" | "waiting_input",
  createdAt: string,
): AgentSessionEntry {
  return {
    ...item,
    session: { ...item.session, status, createdAt, lastActiveAt: createdAt },
  };
}

test("a live GUI session outranks an ended terminal in an agent conversation (#776)", () => {
  // The conversation ran a terminal that exited, then went on in the GUI.
  // The GUI → terminal switch reads this entry: it must see the GUI session.
  const oldTerminal = ended(
    entry("old-terminal", "terminal_embedded"),
    "2026-12-13T10:00:00Z",
  );
  const gui = live(entry("gui-session", "gui"), "waiting_input", "2026-12-13T11:00:00Z");

  for (const order of [
    [oldTerminal, gui],
    [gui, oldTerminal],
  ]) {
    assert.equal(
      agentSessionForConversationMode(order, "conversation-1", "agent")?.session.id,
      "gui-session",
    );
  }
  // A live terminal still wins over the GUI session.
  const liveTerminal = live(
    entry("live-terminal", "terminal_embedded"),
    "running",
    "2026-12-13T12:00:00Z",
  );
  assert.equal(
    agentSessionForConversationMode(
      [gui, oldTerminal, liveTerminal],
      "conversation-1",
      "agent",
    )?.session.id,
    "live-terminal",
  );
  // Chat mode keeps its own ranking.
  assert.equal(
    agentSessionForConversationMode(
      [oldTerminal, liveTerminal, gui],
      "conversation-1",
      "chat",
    )?.session.id,
    "gui-session",
  );
});

test("the newest ended terminal is the agent session, whatever the list order", () => {
  // The list is ordered by activity. An older terminal that was active
  // later must not hide the run that just exited (#181 review, finding 1).
  const older = ended(
    entry("older-terminal", "terminal_embedded"),
    "2026-12-13T10:00:00Z",
    "2026-12-13T12:30:00Z",
  );
  const newer = ended(
    entry("newer-terminal", "terminal_embedded"),
    "2026-12-13T12:00:00Z",
    "2026-12-13T12:00:01Z",
  );
  const endedGui = ended(entry("ended-gui", "gui"), "2026-12-13T13:00:00Z");
  assert.equal(
    agentSessionForConversationMode(
      [endedGui, older, newer],
      "conversation-1",
      "agent",
    )?.session.id,
    "newer-terminal",
  );
});

test("agent rows use their layered terminal title without changing chat rows", () => {
  assert.equal(
    conversationDisplayTitle(
      {
        mode: "agent",
        title: "Original conversation",
        titleSource: "generated",
      },
      "Release audit",
    ),
    "Release audit",
  );
  assert.equal(
    conversationDisplayTitle(
      {
        mode: "chat",
        title: "Original conversation",
        titleSource: "generated",
      },
      "Release audit",
    ),
    "Original conversation",
  );
});

test("a restored agent tab keeps its saved session title and agent before any pane runs", () => {
  // After a restart no terminal runs yet. Storage still names the tab with
  // its newest session, so it no longer reads "New conversation".
  const restored = {
    mode: "agent" as const,
    title: "New conversation",
    titleSource: "default" as const,
    agentBackend: null,
    agentKind: "gemini",
    agentTitle: "Gemini 1",
  };
  assert.equal(conversationDisplayTitle(restored, null), "Gemini 1");
  assert.equal(conversationAgentKind(restored), "gemini");
  // A live terminal title still wins over the saved one.
  assert.equal(conversationDisplayTitle(restored, "Fix the login"), "Fix the login");
  // A manual conversation title still wins over both.
  assert.equal(
    conversationDisplayTitle({ ...restored, title: "Mine", titleSource: "manual" }, null),
    "Mine",
  );
  // A chat conversation keeps its own title.
  assert.equal(
    conversationDisplayTitle({ ...restored, mode: "chat", title: "Chat" }, null),
    "Chat",
  );
  // Without a saved session, the backend names the agent; an unknown kind
  // never reaches the icon.
  assert.equal(
    conversationAgentKind({ agentBackend: "claude_session", agentKind: null }),
    "claude",
  );
  assert.equal(
    conversationAgentKind({ agentBackend: "codex_session", agentKind: "unknown" }),
    "codex",
  );
  assert.equal(conversationAgentKind({ agentBackend: null }), null);
});

test("manual conversation title wins over agent title", () => {
  assert.equal(
    conversationDisplayTitle(
      {
        mode: "agent",
        title: "Manual conversation",
        titleSource: "manual",
      },
      "Release audit",
    ),
    "Manual conversation",
  );
});

test("conversation naming terminal prefers titled panes and has a stable fallback", () => {
  const terminals = [
    {
      id: "terminal-3",
      conversationId: "conversation-1",
      customTitle: null,
    },
    {
      id: "terminal-1",
      conversationId: "conversation-1",
      customTitle: "  ",
    },
    {
      id: "terminal-4",
      conversationId: "conversation-1",
      customTitle: "Later title",
    },
    {
      id: "terminal-2",
      conversationId: "conversation-1",
      customTitle: "Release audit",
    },
    {
      id: "terminal-0",
      conversationId: "conversation-2",
      customTitle: "Other conversation",
    },
  ];

  assert.equal(
    conversationNamingTerminal(terminals, "conversation-1")?.id,
    "terminal-2",
  );
  assert.equal(
    conversationNamingTerminal(
      terminals.filter(
        (terminal) => !["terminal-2", "terminal-4"].includes(terminal.id),
      ),
      "conversation-1",
    )?.id,
    "terminal-1",
  );
});

test("conversation terminal status prefers active work and preserves completion", () => {
  const terminals = [
    {
      conversationId: "conversation-1",
      status: "exited" as const,
      agentKind: "claude",
    },
    {
      conversationId: "conversation-1",
      status: "running" as const,
      agentKind: "codex",
    },
    {
      conversationId: "conversation-2",
      status: "failed" as const,
      agentKind: "claude",
    },
  ];

  assert.equal(
    conversationTerminalStatus(terminals, "conversation-1"),
    "running",
  );
  assert.equal(
    conversationTerminalStatus(terminals, "conversation-2"),
    "failed",
  );
  assert.equal(conversationTerminalStatus(terminals, "missing"), null);
});

test("a running plain shell never marks the conversation as working", () => {
  // After /exit the ended agent and its continuation shell share the pane.
  const terminals = [
    {
      conversationId: "conversation-1",
      status: "exited" as const,
      agentKind: "claude",
    },
    {
      conversationId: "conversation-1",
      status: "running" as const,
      agentKind: null,
    },
    {
      conversationId: "conversation-2",
      status: "running" as const,
      agentKind: null,
    },
  ];

  assert.equal(
    conversationTerminalStatus(terminals, "conversation-1"),
    "exited",
  );
  assert.equal(conversationTerminalStatus(terminals, "conversation-2"), null);
});

test("a plain shell names the conversation only with a custom title", () => {
  const agent = {
    id: "0f6d6c1e-agent",
    conversationId: "conversation-1",
    customTitle: null,
    agentKind: "claude",
    title: "Release audit",
  };
  const shell = {
    id: "terminal-shell",
    conversationId: "conversation-1",
    customTitle: null,
    agentKind: null,
    title: "halv",
  };

  assert.equal(
    conversationNamingTitle([shell, agent], "conversation-1"),
    "Release audit",
  );
  // The ended agent terminal is gone after a relaunch. The project name of
  // the shell must not replace the stored conversation title.
  assert.equal(conversationNamingTitle([shell], "conversation-1"), null);
  assert.equal(
    conversationDisplayTitle(
      { mode: "agent", title: "Stored title", titleSource: "generated" },
      conversationNamingTitle([shell], "conversation-1"),
    ),
    "Stored title",
  );
  const renamedShell = { ...shell, customTitle: "Deploy shell", title: "Deploy shell" };
  assert.equal(
    conversationNamingTitle([renamedShell, agent], "conversation-1"),
    "Deploy shell",
  );
  // The sidebar row still reaches the shell through the naming terminal.
  assert.equal(
    conversationNamingTerminal([shell], "conversation-1")?.id,
    "terminal-shell",
  );
});

test("continues only a text conversation in the terminal of its agent", () => {
  const chat = { mode: "chat" as const, agentBackend: null };

  assert.equal(terminalBackendForConversation(chat, "claude_session"), "claude_session");
  // The saved agent of the conversation wins over the agent of the model.
  assert.equal(
    terminalBackendForConversation({ ...chat, agentBackend: "codex_session" }, "claude_session"),
    "codex_session",
  );
  // No agent CLI runs this model, so there is no terminal to continue in.
  assert.equal(terminalBackendForConversation(chat, null), null);
  assert.equal(
    terminalBackendForConversation({ mode: "agent", agentBackend: "claude_session" }, "claude_session"),
    null,
  );
  assert.equal(terminalBackendForConversation(null, "claude_session"), null);
});

test("the composer starts a text conversation, except a guided task with tools", () => {
  assert.equal(modeForComposerDraft(false, true), "chat");
  assert.equal(modeForComposerDraft(false, false), "chat");
  assert.equal(modeForComposerDraft(true, true), "agent");
  assert.equal(modeForComposerDraft(true, false), "chat");
});
