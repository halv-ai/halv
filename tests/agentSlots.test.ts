import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AGENT_SLOTS_FULL, agentErrorText } from "../src/agentSlots.ts";
import type { Translate } from "../src/i18n/runtime.tsx";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const LOCALES = ["de", "es", "fr", "it", "ja", "ko", "nl", "pt-BR", "zh-CN", "zh-TW"];

test("the native refusal has the sentence that the window translates", () => {
  const native = /const AGENT_SLOTS_FULL: &str = "([^"]+)";/.exec(
    read("src-tauri/src/agent_sessions/mod.rs"),
  );
  assert.equal(native?.[1], AGENT_SLOTS_FULL);
});

test("every catalog translates the refusal", () => {
  for (const locale of LOCALES) {
    const catalog = JSON.parse(read(`src/i18n/catalogs/${locale}.json`)) as Record<string, string>;
    const t = ((source: string) => catalog[source] ?? source) as Translate;
    const text = agentErrorText(AGENT_SLOTS_FULL, t);
    assert.notEqual(text, AGENT_SLOTS_FULL, locale);
    assert.match(text, /32/, locale);
    assert.equal(agentErrorText(`Terminal: ${AGENT_SLOTS_FULL}`, t), `Terminal: ${text}`, locale);
  }
});

test("other errors stay as they came", () => {
  const t = (() => "translated") as Translate;
  assert.equal(agentErrorText("the agent stopped", t), "the agent stopped");
});
