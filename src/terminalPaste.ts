/** C0 controls except TAB, LF and CR, and the C1 controls U+0080 to U+009F. */
const PASTE_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u0080-\u009f]/g;

/**
 * Remove control characters from text before a terminal paste.
 *
 * xterm.js 6 puts pasted text between ESC[200~ and ESC[201~ as is. Text that
 * contains ESC[201~ ends the bracketed paste early, and the shell runs the
 * rest as typed input. An 8-bit CSI (U+009B) can do the same in a program
 * that reads C1 controls. TAB, LF and CR stay, so a multi-line paste keeps
 * its lines.
 */
export function sanitizeTerminalPaste(text: string): string {
  return text.replace(PASTE_CONTROLS, "");
}

const BRACKETED_PASTE_START = "\u001b[200~";
const BRACKETED_PASTE_END = "\u001b[201~";

/**
 * The bytes that put `text` in the composer of an agent CLI in a terminal.
 *
 * Claude Code and Codex always turn on bracketed paste, so their text goes
 * between ESC[200~ and ESC[201~: its line breaks stay in the composer and do
 * not submit it. The text loses its control characters first, so it cannot
 * end the paste early. Other CLIs get the clean text alone.
 */
export function agentTerminalPaste(text: string, agentKind: string | null): string {
  const clean = sanitizeTerminalPaste(text);
  return agentKind === "claude" || agentKind === "codex"
    ? `${BRACKETED_PASTE_START}${clean}${BRACKETED_PASTE_END}`
    : clean;
}

export type AgentTerminalSubmitDeps = {
  write: (args: { sessionId: string; data: string }) => Promise<unknown>;
  wait?: (ms: number) => Promise<void>;
  /**
   * Why the agent cannot take input now, or null. A CLI waiting on an
   * approval or a question reads the PTY as its answer: Enter would approve.
   */
  blocked?: () => string | null;
};

/**
 * Type `text` into the agent CLI of a terminal session and submit it.
 *
 * A terminal session has no protocol input, only its PTY. The paste and the
 * Enter key go in separate writes, so the submit never lands inside the paste.
 * Each write first asks `blocked`, so nothing reaches an agent that waits on
 * the user, even when it started waiting during the paste.
 */
export async function submitToAgentTerminal(
  sessionId: string,
  agentKind: string | null,
  text: string,
  deps: AgentTerminalSubmitDeps,
) {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const refuseIfBlocked = () => {
    const reason = deps.blocked?.() ?? null;
    if (reason) throw new Error(reason);
  };
  refuseIfBlocked();
  await deps.write({ sessionId, data: agentTerminalPaste(text, agentKind) });
  await wait(160);
  refuseIfBlocked();
  await deps.write({ sessionId, data: "\r" });
}

/**
 * Take each clipboard paste into one terminal from xterm.js, and paste its
 * text without control characters.
 *
 * xterm.js reads the clipboard in a paste listener on its textarea and in one
 * on its root element. The capture listeners of this filter run before them.
 * The composition guard also listens on the owner of the textarea, and it
 * sends a pending edit before the paste. Create this filter after the guard,
 * so that the guard listener runs first.
 */
export function createTerminalPasteFilter(
  root: EventTarget,
  textarea: HTMLTextAreaElement,
  paste: (text: string) => void,
) {
  const owner: EventTarget = textarea.parentElement ?? textarea;
  const takePaste = (event: Event) => {
    // The browser must not insert the text, and xterm.js must not paste it.
    event.preventDefault();
    event.stopImmediatePropagation();
    // xterm.js pastes an empty text too. A CLI can then read an image from
    // the clipboard.
    const text = (event as ClipboardEvent).clipboardData?.getData("text/plain");
    if (text !== undefined) paste(sanitizeTerminalPaste(text));
  };
  // A paste into the textarea passes the owner, and the owner listener takes
  // it. The root listener takes only the other pastes.
  const takeOtherPaste = (event: Event) => {
    const target = event.target as Node | null;
    if (target && (owner as Partial<Node>).contains?.(target)) return;
    takePaste(event);
  };
  owner.addEventListener("paste", takePaste, true);
  root.addEventListener("paste", takeOtherPaste, true);

  return {
    dispose() {
      owner.removeEventListener("paste", takePaste, true);
      root.removeEventListener("paste", takeOtherPaste, true);
    },
  };
}
