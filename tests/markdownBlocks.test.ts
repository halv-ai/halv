import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { splitMarkdownBlocks } from "../src/markdownBlocks.ts";

const render = (content: string) =>
  renderToStaticMarkup(
    createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, content),
  );

function assertSameAsWhole(content: string) {
  const blocks = splitMarkdownBlocks(content, 0);
  assert.equal(blocks.join(""), content);
  assert.equal(
    blocks.map(render).join("\n"),
    render(content),
    JSON.stringify(content),
  );
}

const samples: Record<string, string> = {
  "headings, paragraphs and tables":
    "# Title\n\nText with **bold**\nand a break.\n\nSetext\n---\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n---\n\nEnd.\n",
  "loose lists and text after them":
    "Steps:\n\n1. One\n\n2. Two\n\n   More on two.\n\n- [ ] A task\n\n\n- Other\n\nAfter the list.\n\n* * *\n\n**Bold** start.",
  "a fence with blank lines and Markdown inside":
    "Look:\n\n```md\n# Not a title\n\n- item\n\n~~~\n\ntext\n```\n\nAfter.\n\n~~~~\n```\n\nx\n~~~\n\ny\n~~~~\n\nEnd.",
  "a fence that a list item holds":
    "1. Run:\n\n   ```sh\n   one\n\n   two\n   ```\n\n2. Then:\n\nText.\n\n```\na\n\nb\n```\n",
  "a fence that the end of a list closes":
    "- Run:\n\n  ```sh\n  one\n\nText.\n\n```\na\n\nb\n```\n\nEnd.",
  "a fence on the line of a list item":
    "- ```sh\n  one\n\nText.\n\n```\na\n\nb\n```\n\nEnd.",
  "an indented fence with text at the start of the line":
    "  ```\na\n\nb\n  ```\n\nEnd.",
  "an indented fence inside a fence":
    "Look:\n\n```md\n1. Install:\n\n    ```sh\n    pnpm i\n    ```\n\nThen run it.\n\n2. Build\n```\n\n**End.**",
  "a fence with a tab before it inside a fence":
    "Look:\n\n```md\n- Install:\n\n\t```sh\n\tpnpm i\n\t```\n\nThen run it.\n\n- Build\n```\n\n**End.**",
  "a closing fence with a few spaces around it":
    "```\na\n\nb\n   ``` \t\n\nText.\n\n```\nc\n\nd\n```\n\nEnd.",
  "indented code that looks like a fence":
    "    ```\n```\na\n\nb\n```\n\nEnd.",
  "indented code that looks like a fence, with less indentation inside":
    "\t```\n 1. y\n\t```\n\n```\na\n\nb\n```\n\nEnd.",
  "a fence in a list with a deeper fence inside":
    "- Run:\n\n  ```md\n  a\n\n      ```\n\n  b\n  ```\n\nText.\n\nEnd.",
  "indented code": "Text.\n\n    a\n\n    b\n\nEnd.\n\n\tc\n\nd",
  quotes:
    "> One\n\n> Two\n> ```\n> code\n\nText.\n\n> - a\n>\n> - b\n\nEnd.",
  "a reference definition":
    "See [the docs][d].\n\nText.\n\n[d]: https://example.com\n\nEnd.",
  "a footnote": "Text[^1].\n\nOther.\n\n[^1]: The note.\n\nEnd.",
  HTML: "Text.\n\n<!-- a\n\n**b** -->\n\nEnd.\n\n<pre>\n\nx\n\n</pre>\n\nEnd.",
  "inline code at the start of a line":
    "```a``` b\n\nText.\n\n``x``\n\nEnd.",
  "Windows line ends":
    "One.\r\n\r\nTwo.\r\n\r\n- a\r\n\r\n- b\r\n\r\nEnd.",
};

for (const [name, content] of Object.entries(samples)) {
  test(`Markdown blocks render like the whole message: ${name}`, () => {
    // Every prefix is a moment of the same reply while it streams in.
    for (let end = 1; end <= content.length; end++) {
      assertSameAsWhole(content.slice(0, end));
    }
  });
}

test("Markdown blocks render like the whole message in mixed order", () => {
  const parts = [
    "Text.",
    "- item",
    "  more",
    "   ```\n   x\n\n   y\n   ```",
    "```\na\n\nb\n```",
    "> quote",
    "2. two",
    "# Title",
    "    code",
    "~~~\nopen",
    "***",
    "| a |\n| - |\n| b |",
    "\\* text",
  ];
  let seed = 7;
  const next = () => (seed = (seed * 48271) % 2147483647);
  for (let round = 0; round < 1500; round++) {
    assertSameAsWhole(
      Array.from(
        { length: 2 + (next() % 5) },
        () => parts[next() % parts.length] + (next() % 4 ? "\n\n" : "\n"),
      ).join(""),
    );
  }
});

test("a long reply keeps its finished blocks while it grows", () => {
  const before =
    "# Plan\n\nFirst part.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nThe end of";
  const blocks = splitMarkdownBlocks(before, 0);
  assert.deepEqual(blocks, [
    "# Plan\n\n",
    "First part.\n\n",
    "```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n",
    "The end of",
  ]);
  assert.deepEqual(
    splitMarkdownBlocks(`${before} the reply.`, 0).slice(0, 3),
    blocks.slice(0, 3),
  );
});

test("a README with an indented fence stays in one code block", () => {
  for (const indent of ["    ", "\t"]) {
    const readme = `\`\`\`md\n# App\n\n${"word ".repeat(200).trim()}\n\n1. Install:\n\n${indent}\`\`\`sh\n${indent}pnpm i\n${indent}\`\`\`\n\nThen run it.\n\n2. Build\n\`\`\`\n\n`;
    const end = "That is all. **Tell me** if it works.";
    const blocks = splitMarkdownBlocks(`Here is the README:\n\n${readme}${end}`);
    assert.deepEqual(blocks, [`Here is the README:\n\n${readme}`, end]);
    assert.equal(
      blocks.map(render).join("\n"),
      render(`Here is the README:\n\n${readme}${end}`),
    );
  }
});

test("a long reply with code in its lists still gets many parts", () => {
  for (const indent of ["  ", "    ", "\t"]) {
    const section = `Text.\n\n- Run:\n\n${indent}\`\`\`sh\n${indent}one\n\n${indent}two\n${indent}\`\`\`\n\n`;
    assert.equal(splitMarkdownBlocks(section.repeat(5), 0).length, 5);
    assertSameAsWhole(section.repeat(5));
  }
});

test("a short message stays in one part, and a long one gets few parts", () => {
  const paragraph = `${"word ".repeat(60).trim()}\n\n`;
  assert.equal(splitMarkdownBlocks(paragraph.repeat(3)).length, 1);
  const blocks = splitMarkdownBlocks(paragraph.repeat(40));
  assert.equal(blocks.length, 10);
  assert.equal(blocks.join(""), paragraph.repeat(40));
});
