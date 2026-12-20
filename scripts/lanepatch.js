// Rig only: the fake gemini/codex CLIs have no sign-in files, so mark their lanes signed in
// (the PR's own visual spec does the same through ipc.agent.sessionLaneOptions).
window.__qaPatch = window.__qaPatch || {};
window.__qaPatch["agent_session_lane_options"] = (j) => j.map((a) => (a.agentKind === "gemini" || a.agentKind === "codex") ? { ...a, lanes: a.lanes.map((l, i) => i === 0 ? { ...l, loggedIn: true } : l) } : a);
