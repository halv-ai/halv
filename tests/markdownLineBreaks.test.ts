import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkLineBreaks } from "../src/markdownLineBreaks.ts";

function html(content: string) {
  return renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm, remarkLineBreaks] },
      content,
    ),
  );
}

const breaks = (content: string) => html(content).split("<br/>").length - 1;

test("each line of a paragraph stays on its own row", () => {
  assert.equal(html("one\ntwo\nthree"), "<p>one<br/>\ntwo<br/>\nthree</p>");
  assert.equal(html("**one\ntwo**"), "<p><strong>one<br/>\ntwo</strong></p>");
});

test("a Markdown hard break does not add a second row", () => {
  assert.equal(breaks("one  \ntwo"), 1);
  assert.equal(breaks("one\\\ntwo"), 1);
});

test("a list item keeps its lines, and the list gets no empty rows", () => {
  assert.equal(breaks("- one\nsecond row\n- two"), 1);
  assert.equal(breaks("- one\n  - nested\n- two"), 0);
  assert.equal(breaks("- one\n\n- two"), 0);
});

test("code and the space between paragraphs do not change", () => {
  assert.equal(breaks("one\n\ntwo"), 0);
  assert.equal(breaks("```\none\ntwo\n```"), 0);
  assert.equal(breaks("`one\ntwo`"), 0);
});
