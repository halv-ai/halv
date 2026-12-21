import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { localeDefinitions } from "../src/i18n/config.ts";

const catalogLocales = localeDefinitions.filter(({ code }) => code !== "en");

// The saved terminal card. The audit accepts a catalog value copied from the
// English text, so a copy shows English to every other language (QA of #358).
const missingConversation =
  "Halv cannot tell which Antigravity conversation this terminal had, so it cannot resume it. The saved scrollback stays here. Select Start fresh to start a new conversation.";

const exitCardMessages = [
  "Saved terminal",
  "Resume",
  "Start fresh",
  "Resuming…",
  "Resume failed",
  missingConversation,
  "Terminal failed",
  "Saved scrollback is read-only until the terminal resumes.",
  "The resumed process exited with code {exitCode}.",
  "Process exited ({exitCode})",
  "Retry connection",
  "Close pane",
  "Stop and close pane",
  "Close {title}",
  // The notice of an agy launch that could not save its conversation id.
  "Antigravity opened without saving its conversation, so this tab may not resume after you reopen Halv.",
];

for (const { code } of catalogLocales) {
  test(`the saved terminal card is translated in ${code}`, () => {
    const catalog = JSON.parse(
      readFileSync(new URL(`../src/i18n/catalogs/${code}.json`, import.meta.url), "utf8"),
    ) as Record<string, string>;
    for (const message of exitCardMessages) {
      const value = catalog[message];
      assert.ok(value && value.trim() !== "", `${code} lacks "${message}"`);
      assert.notEqual(value, message, `${code} copies "${message}"`);
    }
    const button = catalog["Start fresh"];
    assert.ok(
      button && catalog[missingConversation]?.includes(button),
      `${code} must name the Start fresh button in the Antigravity notice`,
    );
  });
}
