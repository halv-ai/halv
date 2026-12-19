import assert from "node:assert/strict";
import test from "node:test";
import { closedHtmlFence, visualDocument, VISUAL_SANDBOX } from "../src/visualReply.ts";

test("visual replies install a static policy before any untrusted markup", () => {
  const hostile = '</head><meta http-equiv="refresh"><script>parent.close()</script>';
  const doc = visualDocument(hostile);
  assert.ok(doc.startsWith(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'">`));
  assert.ok(doc.endsWith(hostile));
  assert.equal(VISUAL_SANDBOX, "allow-scripts");
});

test("only a complete HTML fence with a matching terminator becomes a visual", () => {
  assert.ok(closedHtmlFence("```html\n<p>ok</p>\n```"));
  assert.ok(closedHtmlFence("~~~HTML title\r\n<p>ok</p>\r\n  ~~~~  "));
  for (const source of [
    "```html", "```html\n<p>partial", "```html\n    ```", "````html\n```",
    "```html\n~~~", "```html\n```more", "```html.foo\n```", "```xml\n```",
  ]) {
    assert.equal(closedHtmlFence(source), false, source);
  }
});
