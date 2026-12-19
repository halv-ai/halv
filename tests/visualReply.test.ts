import assert from "node:assert/strict";
import test from "node:test";
import { closedHtmlFence, staticMarkup, visualDocument, VISUAL_SANDBOX } from "../src/visualReply.ts";

test("visual replies install a static policy before any untrusted markup", () => {
  const hostile = '</head><meta http-equiv="refresh"><script>parent.close()</script>';
  const doc = visualDocument(hostile);
  assert.ok(doc.startsWith(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'">`));
  assert.ok(doc.endsWith(hostile));
  assert.equal(VISUAL_SANDBOX, "allow-same-origin");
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

// Node has no DOMParser. Model just the flat, already serialized fixtures below.
// The visual spec exercises the browser's HTML parser and mutation checks.
class FixtureParser {
  parseFromString(source: string) {
    let html = source.slice("<body>".length);
    function querySelectorAll(selector: string) {
      const tags = selector.split(/,\s*/);
      return Array.from(html.matchAll(/<([a-z]+)\b[^>]*>(?:[^<]*<\/\1>)?/g), ([raw, localName]) => ({
        localName,
        attributes: [],
        hasAttribute: (name: string) => raw.includes(` ${name}=`),
        remove: () => { html = html.replace(raw, ""); },
      })).filter(({ localName }) => selector === "*" || tags.includes(localName));
    }
    return {
      head: { childNodes: [] },
      body: {
        localName: "body",
        get innerHTML() { return html; },
        get textContent() { return html.replace(/<[^>]*>/g, ""); },
        querySelectorAll,
      },
      querySelectorAll,
    };
  }
}

for (const [name, html, visible] of [
  ["script only", '<script type="module" src="/src/harness/entry.ts"></script>', false],
  ["link and meta only", '<link rel="stylesheet"><meta charset="utf-8">', false],
  ["style only", "<style>p { color: red }</style>", false],
  ["whitespace and comments", " \n<!-- nothing -->\t", false],
  ["empty wrapper", "<div></div>", false],
  ["paragraph", "<p>Hello</p>", true],
  ["data image", '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">', true],
  ["SVG", "<svg></svg>", true],
  ["horizontal rule", "<hr>", true],
  ["form control", "<input>", true],
  ["styled box", '<div style="background:red;height:1em"></div>', true],
] as const) {
  test(`staticMarkup: ${name}`, (t) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "DOMParser");
    Object.defineProperty(globalThis, "DOMParser", { configurable: true, value: FixtureParser });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, "DOMParser", previous);
      else Reflect.deleteProperty(globalThis, "DOMParser");
    });
    assert.equal(staticMarkup(html), visible ? html : null);
  });
}
