import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import { checkManifest } from "../scripts/feature-flag-manifest.ts";

const manifest = (revision: number, flags: Record<string, unknown> = {}) =>
  JSON.stringify({ schema: 1, revision, flags });

test("the manifest in the repository is valid and turns nothing off", () => {
  const text = readFileSync(new URL("../feature-flags.json", import.meta.url), "utf8");
  assert.deepEqual(checkManifest(text, null), {
    ok: true,
    publish: true,
    summary: "revision 1 turns off no flag",
  });
});

test("a first manifest publishes and names the flags it turns off", () => {
  assert.deepEqual(checkManifest(manifest(1, { agentChat: false, projectTree: true }), null), {
    ok: true,
    publish: true,
    summary: "revision 1 turns off agentChat",
  });
});

test("a misspelled flag name stops the publish", () => {
  const result = checkManifest(manifest(2, { agentchat: false }), null);
  assert.equal(result.ok, false);
  assert.match(result.ok ? "" : result.problems.join(), /agentchat is not in FEATURE_FLAG_REGISTRY/);
});

test("a manifest that the app refuses stops the publish", () => {
  for (const text of ["{", manifest(0), JSON.stringify({ schema: 1, revision: 1, flags: { agentChat: "off" } })]) {
    assert.equal(checkManifest(text, null).ok, false, text);
  }
});

test("a new manifest needs a higher revision than the published one", () => {
  const published = manifest(4, { agentChat: false });
  for (const revision of [3, 4]) {
    const result = checkManifest(manifest(revision), published);
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.problems.join(), /must be higher than the published revision 4/);
  }
  assert.deepEqual(checkManifest(manifest(5), published), {
    ok: true,
    publish: true,
    summary: "revision 5 turns off no flag",
  });
});

test("the same file again needs no upload", () => {
  const published = manifest(4, { agentChat: false });
  assert.deepEqual(checkManifest(`${published}\n`, published), {
    ok: true,
    publish: false,
    summary: "revision 4 turns off agentChat",
  });
});

test("a published file that the app refuses does not block a fix", () => {
  assert.equal(checkManifest(manifest(1), "<html>not a manifest</html>").ok, true);
});
