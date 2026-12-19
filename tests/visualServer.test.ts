import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { ownsVisualServer, visualPort } from "./visual/server.ts";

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
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  assert.equal(await ownsVisualServer(url, "/repo/a"), true);
  assert.equal(await ownsVisualServer(url, "/repo/b"), false);
  assert.equal(await ownsVisualServer(`${url}/unmarked`, "/repo/a"), false);
  assert.equal(await ownsVisualServer(`${url}/broken`, "/repo/a"), false);
});
