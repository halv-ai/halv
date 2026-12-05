import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";

const composer = readFileSync(
  new URL("../src/components/ChatComposer.tsx", import.meta.url),
  "utf8",
);

test("context controls come before the input and response controls come after it", () => {
  const context = composer.indexOf('className="chat-composer__context"');
  const input = composer.indexOf("<textarea");
  const response = composer.indexOf('className="chat-composer__response"');
  assert.ok(context >= 0 && context < input && input < response);
  const contextControls = composer.slice(context, input);
  assert.match(contextControls, /onClick=\{onOpenProjectSwitcher\}/);
  assert.match(contextControls, /Attach PNG, JPEG, or WebP images/);
  assert.match(contextControls, /onClick=\{toggleDictation\}/);
  const responseControls = composer.slice(response);
  assert.match(responseControls, /role="radiogroup"/);
  assert.match(responseControls, /Response options: \{options\}/);
  assert.match(responseControls, /aria-label=\{primaryAction\.ariaLabel\}/);
});

test("keyboard hints are not gated on focus and disabled Send has a neutral style", () => {
  assert.match(composer, /<kbd aria-hidden>⇧↵<\/kbd>/);
  assert.match(composer, /<kbd aria-hidden>\/<\/kbd>/);
  assert.doesNotMatch(composer, /composerFocused|onFocusCapture|onBlurCapture/);
  assert.match(composer, /import "\.\/ChatComposer\.css"/);

  const css = readFileSync(new URL("../src/components/ChatComposer.css", import.meta.url), "utf8");
  const declarations = new Map<string, string>();
  postcss.parse(css).walkRules(".chat-composer .chat-composer__primary:disabled", (rule) => {
    rule.walkDecls((declaration) => {
      declarations.set(declaration.prop, declaration.value);
    });
  });
  assert.equal(declarations.get("background"), "rgb(var(--surface-sunken))");
  assert.equal(declarations.get("color"), "rgb(var(--content-muted))");
});
