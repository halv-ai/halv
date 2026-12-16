import { createRoot } from "react-dom/client";
import { Terminal } from "@xterm/xterm";
import { TerminalPane } from "../../src/components/TerminalPane";
import { emitHarnessEvent } from "../../src/harness/mock-ipc";
import { ipc } from "../../src/ipc";
import type { TerminalSession } from "../../src/types";

const replay = "\r\nSnapshot output\r\n";
const live = "\r\nNew live output\r\n";
const noop = () => {};

export function installTerminalReplayProbe() {
  const session: TerminalSession = {
    id: "replay-probe-session",
    projectName: "Replay probe",
    cwd: "/tmp",
    shell: "/bin/sh",
    pid: 123,
    executionProfile: "full_access",
    status: "running",
    cols: 80,
    rows: 24,
    startedAt: new Date().toISOString(),
  };
  const host = document.createElement("div");
  host.id = "terminal-replay-probe";
  host.style.cssText = "position:fixed;inset:0;z-index:10000";
  document.body.append(host);
  const root = createRoot(host);
  const pending: Array<() => void> = [];
  const replayTerminals: Terminal[] = [];
  const liveWrites: number[] = [];
  const attached: string[] = [];
  const errors: string[] = [];
  const input: string[] = [];

  const original = ipc.terminal.attach;
  ipc.terminal.attach = (args) => args.sessionId === session.id
    ? Promise.resolve({ session, sequence: 0, scrollback: replay })
    : original(args);
  const writeInput = ipc.terminal.write;
  ipc.terminal.write = (args) => {
    if (args.sessionId !== session.id) return writeInput(args);
    input.push(args.data);
    return Promise.resolve();
  };
  const resize = ipc.terminal.resize;
  ipc.terminal.resize = (args) => args.sessionId === session.id
    ? Promise.resolve()
    : resize(args);

  const write = Terminal.prototype.write;
  Terminal.prototype.write = function (data, callback) {
    if (data === live) liveWrites.push(replayTerminals.indexOf(this));
    if (data !== replay || !callback) return write.call(this, data, callback);
    replayTerminals.push(this);
    // The parser runs. The probe can withhold or deliver its acknowledgement.
    write.call(this, data, () => pending.push(callback));
  };

  return {
    render(restoredScrollback?: string) {
      root.render(
        <TerminalPane
          active={false}
          closing={false}
          displayStatus="running"
          onActivate={noop}
          onAttachError={(_id, message) => errors.push(message)}
          onAttached={(id) => attached.push(id)}
          onClose={noop}
          onCycleTab={noop}
          onError={noop}
          onInput={noop}
          onPromptSubmitSignalHandled={noop}
          onTitle={noop}
          promptSubmitSignal={0}
          restoredScrollback={restoredScrollback}
          resumeFailure={null}
          resuming={false}
          retryingSupervisor={false}
          session={session}
          shortcutOverrides={{}}
          splitChoices={[]}
          splitting={false}
          supervisorReconnect={null}
          title="Replay probe"
        />,
      );
    },
    emitLive: () => emitHarnessEvent("terminal_event", {
      sessionId: session.id, sequence: 1, kind: "data", data: live,
    }),
    release: (index: number) => pending[index](),
    state: () => ({ pending: pending.length, attached, errors, liveWrites, input }),
  };
}
