import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { probeVisualServer, visualPort, visualServerHint } from "./visual/server.ts";

test("local visual ports are stable and depend on the worktree", () => {
  const port = visualPort("/repo/a", {});
  assert.ok(port >= 20000 && port < 48000);
  assert.equal(visualPort("/repo/a", {}), port);
  assert.notEqual(visualPort("/repo/b", {}), port);
});

test("CI keeps its default and both environments honor the override", () => {
  assert.equal(visualPort("/repo", { CI: "true" }), 1420);
  assert.equal(visualPort("/repo", { CI: "true", HALV_VISUAL_PORT: "1495" }), 1495);
  assert.equal(visualPort("/repo", { HALV_VISUAL_PORT: "1500" }), 1500);
});

test("only a successful response from this worktree allows reuse", async (t) => {
  const server = createServer((request, response) => {
    if (request.url !== "/unmarked") {
      response.setHeader("X-Halv-Worktree", createHash("sha256").update("/repo/a").digest("hex"));
    }
    if (request.url === "/broken") response.statusCode = 500;
    response.end();
  });
  t.after(() => server.listening && server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  assert.equal(await probeVisualServer(url, "/repo/a"), "ours");
  assert.equal(await probeVisualServer(url, "/repo/b"), "other-root");
  assert.equal(await probeVisualServer(`${url}/unmarked`, "/repo/a"), "foreign");
  assert.equal(await probeVisualServer(`${url}/broken`, "/repo/a"), "foreign");
  server.close();
  await once(server, "close");
  assert.equal(await probeVisualServer(url, "/repo/a"), "free");
});

test("a refused port names HALV_VISUAL_PORT, and a refused reuse names the root", () => {
  assert.equal(visualServerHint("free", 1420, "/repo/a"), null);
  assert.equal(visualServerHint("ours", 1420, "/repo/a"), null);
  const foreign = visualServerHint("foreign", 31234, "/repo/a");
  assert.match(foreign ?? "", /Port 31234 .*HALV_VISUAL_PORT=<port>/);
  const otherRoot = visualServerHint("other-root", 31234, "/repo/a");
  assert.match(otherRoot ?? "", /root is not \/repo\/a.*--root.*symlinked.*start Vite from \/repo\/a.*HALV_VISUAL_PORT=<port>/);
});
