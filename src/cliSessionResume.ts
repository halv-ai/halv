import type { AgentKind, AgentSession } from "./agentSessions.ts";

// The resumes that run now, one for each CLI session. A send and a terminal
// panel can both resume the same session, and two processes must not write
// to one transcript. Module state, because the panel that mounts during a
// send must see the resume before the next render.
const running = new Map<string, Promise<AgentSession>>();

const keyOf = (agentKind: AgentKind, cliSessionId: string) => `${agentKind}:${cliSessionId}`;

export const cliSessionResume = {
  running(agentKind: AgentKind, cliSessionId: string) {
    return running.get(keyOf(agentKind, cliSessionId)) ?? null;
  },

  /**
   * Runs `resume`, or joins the resume of this CLI session that runs now.
   * All callers get the same new session, or the same error.
   */
  run(agentKind: AgentKind, cliSessionId: string, resume: () => Promise<AgentSession>) {
    const key = keyOf(agentKind, cliSessionId);
    const current = running.get(key);
    if (current) return current;
    const next = resume().finally(() => running.delete(key));
    running.set(key, next);
    return next;
  },
};
