import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { addedEntries } from "./baseline-guard.mjs";
import { diffBaselines } from "./lint.mjs";
import { SAME_IN_TRANSLATION } from "./same-in-translation.mjs";
import { findUntranslated, readCatalogs } from "./untranslated.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const recorded = JSON.parse(readFileSync(join(here, "untranslated-baseline.json"), "utf8"));

const found = (catalogs, intentional = {}) => findUntranslated(catalogs, intentional).baseline.entries;
const entry = (...sources) => ({ "i18n/untranslated": Object.fromEntries(sources.map((source) => [source, 1])) });

test("text that a catalog keeps in English is an entry of that catalog", () => {
  assert.deepEqual(found({
    de: { "Close tab": "Close tab", "Open tab": "Tab öffnen" },
    fr: { "Close tab": "Fermer l'onglet", "Open tab": "Open tab" },
    it: { "Close tab": "Chiudi scheda", "Open tab": "Apri scheda" },
  }), {
    "src/i18n/catalogs/de.json": entry("Close tab"),
    "src/i18n/catalogs/fr.json": entry("Open tab"),
  });
});

test("invariant terms and text without words are not entries", () => {
  assert.deepEqual(found({ de: { Halv: "Halv", "{completed}/{total}": "{completed}/{total}", "⌘1": "⌘1" } }), {});
  assert.deepEqual(found({ de: { "{count} left": "{count} left" } }), { "src/i18n/catalogs/de.json": entry("{count} left") });
});

test("the intentional list applies only to the languages that it names", () => {
  const catalogs = { de: { Name: "Name" }, fr: { Name: "Name" } };
  assert.deepEqual(found(catalogs, { Name: ["de"] }), { "src/i18n/catalogs/fr.json": entry("Name") });
});

test("an intentional entry that no catalog needs is reported", () => {
  const catalogs = { de: { Name: "Name" }, fr: { Name: "Nom" } };
  assert.deepEqual(findUntranslated(catalogs, { Name: ["de"] }).unused, []);
  assert.deepEqual(findUntranslated(catalogs, { Name: ["de", "fr"], Gone: ["de"] }).unused,
    [{ source: "Name", locale: "fr" }, { source: "Gone", locale: "de" }]);
});

test("new English text is refused, and a translation drops its entry", () => {
  const before = findUntranslated({ de: { "Close tab": "Close tab" } }, {}).baseline;
  const more = findUntranslated({ de: { "Close tab": "Close tab", "Open tab": "Open tab" } }, {}).baseline;
  assert.equal(diffBaselines(before, more).added.length, 1);
  assert.equal(addedEntries(before, more).length, 1);
  const translated = findUntranslated({ de: { "Close tab": "Tab schließen" } }, {}).baseline;
  assert.equal(diffBaselines(before, translated).fixed.length, 1);
  assert.deepEqual(addedEntries(before, translated), []);
});

test("the catalogs match the baseline and the intentional list", () => {
  const { baseline, unused } = findUntranslated(readCatalogs(), SAME_IN_TRANSLATION);
  assert.deepEqual(diffBaselines(recorded, baseline), { added: [], fixed: [] });
  assert.deepEqual(unused, []);
});

test("CI checks the translations and guards the baseline", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.match(scripts["test:i18n"], /node tools\/lint\/untranslated\.mjs$/);
  const workflow = readFileSync(join(root, ".github/workflows/build.yml"), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  lint-tools:\n"), workflow.indexOf("\n  lint:\n"));
  assert.match(job, /run: pnpm test:i18n\n/);
  const guard = workflow.slice(workflow.indexOf("\n  lint-baseline:\n"), workflow.indexOf("\n  validate-release:\n"));
  assert.match(guard, /^ {12}tools\/lint\/untranslated-baseline\.json$/m);
  assert.match(guard, /base\/tools\/lint\/baseline-guard\.mjs base\/tools\/lint\/untranslated-baseline\.json head\/tools\/lint\/untranslated-baseline\.json/);
});
