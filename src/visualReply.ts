export const VISUAL_SANDBOX = "allow-scripts";

// srcdoc inherits the app CSP. Keep previews static in development too, since
// even an opaque frame can navigate itself with a script.
const POLICY = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'";

export function visualDocument(markup: string) {
  return `<meta http-equiv="Content-Security-Policy" content="${POLICY}"><meta name="referrer" content="no-referrer"><body>${markup}`;
}

// CSP fetch directives do not cover link navigation, refresh or DNS hints.
// Parse in an inert template so resources cannot load in the app document.
export function staticMarkup(html: string) {
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const element of template.content.querySelectorAll(
    "meta, link, base, script, noscript, iframe, object, embed, template, animate, set, animateTransform, animateMotion",
  )) {
    element.remove();
  }
  for (const element of template.content.querySelectorAll("*")) {
    element.removeAttribute("autofocus");
    element.removeAttribute("ping");
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.localName !== "href") continue;
      if (element.localName === "a" || element.localName === "area" || !attribute.value.startsWith("#")) {
        element.removeAttributeNode(attribute);
      }
    }
  }
  return template.innerHTML;
}

// Markdown also produces a code node for a fence that is still streaming.
export function closedHtmlFence(source: string) {
  const opening = /^(`{3,}|~{3,})[ \t]*html(?:[ \t].*)?$/i.exec(source.split(/\r?\n/, 1)[0]);
  const closing = /\n {0,3}(`{3,}|~{3,})[ \t]*$/.exec(source);
  return Boolean(opening && closing && closing[1].startsWith(opening[1]));
}
