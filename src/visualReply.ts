// The parent needs DOM access for sizing. Never pair this with allow-scripts:
// same-origin script could access the app and remove the sandbox.
export const VISUAL_SANDBOX = "allow-same-origin";

// srcdoc inherits the app CSP. Keep previews static in development too, with
// a separate policy that also restricts resources and form submissions.
const POLICY = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'";

export function visualDocument(markup: string) {
  return `<meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer"><body>${markup}`;
}

const BLOCKED =
  "meta, link, base, script, noscript, iframe, frame, frameset, portal, object, embed, template, animate, set, animateTransform, animateMotion";

// Same parse as the frame's srcdoc, in a document with no browsing context, so
// nothing loads in the app.
function parseBody(markup: string) {
  return new DOMParser().parseFromString(`<body>${markup}`, "text/html");
}

function strip(doc: Document) {
  let changed = false;
  for (const element of doc.querySelectorAll(BLOCKED)) {
    element.remove();
    changed = true;
  }
  for (const element of doc.body.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.localName;
      const navigates = name === "href" &&
        (element.localName === "a" || element.localName === "area" || !attribute.value.startsWith("#"));
      if (name === "autofocus" || name === "ping" || navigates) {
        element.removeAttributeNode(attribute);
        changed = true;
      }
    }
  }
  return changed;
}

const VISUAL_ELEMENTS = new Set([
  "img", "svg", "hr", "input", "button", "select", "textarea", "meter", "progress", "video",
]);

// A detached document has no layout. Count text and potentially painted boxes
// after discarding non-visual subtrees from the disposable second parse.
function hasVisualContent(body: HTMLElement) {
  for (const node of body.querySelectorAll("style, title, [hidden], input[type=hidden]")) node.remove();
  if (body.textContent?.trim()) return true;
  for (const node of body.querySelectorAll("*")) {
    if (VISUAL_ELEMENTS.has(node.localName) || node.hasAttribute("style")) return true;
  }
  return false;
}

// CSP fetch directives do not cover link navigation, refresh or DNS hints.
// Serialized markup can parse into a different tree (mXSS), so the result must
// survive the frame's own parse unchanged; otherwise there is no preview.
export function staticMarkup(html: string): string | null {
  const first = parseBody(html);
  if (first.body.localName !== "body") return null;
  strip(first);
  const markup = first.body.innerHTML;
  const second = parseBody(markup);
  if (second.body.localName !== "body" || second.head.childNodes.length || strip(second)) return null;
  return second.body.innerHTML === markup && hasVisualContent(second.body) ? markup : null;
}

// Markdown also produces a code node for a fence that is still streaming.
export function closedHtmlFence(source: string) {
  const opening = /^(`{3,}|~{3,})[ \t]*html(?:[ \t].*)?$/i.exec(source.split(/\r?\n/, 1)[0]);
  const closing = /\n {0,3}(`{3,}|~{3,})[ \t]*$/.exec(source);
  return Boolean(opening && closing && closing[1].startsWith(opening[1]));
}
