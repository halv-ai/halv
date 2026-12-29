// Starts the AppImage through WebKitWebDriver and runs native chat commands.
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const [appImage, expected] = process.argv.slice(2);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const project = path.join(os.homedir(), "qa-project");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "hello.txt"), "hello\n");
execFileSync("git", ["init", "-q", project]);
fs.writeFileSync("/tmp/halv-qa-marker", "host");

spawn("WebKitWebDriver", ["--port=4444"], {
  stdio: "inherit",
  env: { ...process.env, TAURI_AUTOMATION: "true", TAURI_WEBVIEW_AUTOMATION: "true" },
});
await sleep(1500);

async function driver(method, route, body) {
  const response = await fetch(`http://127.0.0.1:4444${route}`, {
    method,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const { value } = await response.json();
  if (!response.ok) throw new Error(`${route}: ${JSON.stringify(value)}`);
  return value;
}

const { sessionId } = await driver("POST", "/session", {
  capabilities: {
    alwaysMatch: { "webkitgtk:browserOptions": { binary: appImage, args: [] } },
  },
});
const session = `/session/${sessionId}`;
await driver("POST", `${session}/timeouts`, { script: 20_000 });
const script = (text, args = []) =>
  driver("POST", `${session}/execute/sync`, { script: text, args });
for (let i = 0; i < 60; i++) {
  if (await script("return !!window.__TAURI_INTERNALS__ && document.readyState === 'complete'")) break;
  await sleep(1000);
}
console.log("PAGE", await script("return location.href + ' ' + document.title"));

async function invoke(command, args) {
  const result = await driver("POST", `${session}/execute/async`, {
    script: `const [command, args, done] = arguments;
      window.__TAURI_INTERNALS__.invoke(command, args).then(
        (value) => done({ value }), (error) => done({ error: String(error) }));`,
    args: [command, args],
  });
  if (result.error) throw new Error(`${command}: ${result.error}`);
  return result.value;
}

const { id: projectId } = await invoke("project_add_local", { path: project });
await invoke("project_set_trust", { id: projectId, level: "trusted" });

const inspect =
  'command -v rtk; rtk --version; ls -A /tmp; cp /bin/true "$(command -v rtk)" && echo COPY_WAS_WRITTEN; true';
const failures = [];
// `ask` runs these commands in the read-only sandbox, `skip_all` without a
// sandbox, `on_failure` in the workspace-write sandbox.
for (const [approvalPolicy, command, needle] of [
  ["ask", "echo hi", "hi"],
  ["ask", "ls -la", "hello.txt"],
  ["skip_all", "echo hi", "hi"],
  ["skip_all", "ls -la", "hello.txt"],
  ["on_failure", inspect, "launchers/appimage/rtk"],
  ["on_failure", "echo changed > written.txt; cat written.txt", "changed"],
]) {
  let text;
  try {
    const response = await invoke("chat_run_shell", {
      conversationId: null, command, model: "gpt-5", projectId, workspaceId: null,
      agentMode: true, approvalPolicy, fastMode: false,
    });
    text = JSON.stringify(response.assistantMessage?.content ?? response);
  } catch (error) {
    text = String(error);
  }
  const passed = text.includes(needle) && !/command not found|COPY_WAS_WRITTEN|halv-qa-marker/.test(text);
  if (!passed) failures.push(`${approvalPolicy}: ${command}`);
  console.log(`CHAT ${passed ? "ok  " : "FAIL"} policy=${approvalPolicy} command=${JSON.stringify(command)}\n     ${text}`);
}
await driver("DELETE", session).catch((error) => console.log("close", String(error)));
console.log("FAILURES", failures.length, failures);
process.exit((failures.length > 0) === (expected === "broken") ? 0 : 1);
