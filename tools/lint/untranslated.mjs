// Finds interface text that a catalog in src/i18n/catalogs still shows in English, and
// holds it to tools/lint/untranslated-baseline.json.
//
//   pnpm untranslated         Fails on any English text that the baseline does not hold,
//                             and on baseline entries that no longer occur.
//   pnpm untranslated:update  Rewrites the baseline after you translated text.
//                             It refuses to add entries.
//
// Text is untranslated when its catalog value is the same as the English source. These are
// correct in English: invariantSources, text without words, such as "{completed}/{total}",
// and the list in tools/lint/same-in-translation.mjs.
//
// A baseline entry is the catalog and the English source. The lint baseline guard also
// judges this baseline in CI, so a pull request cannot add an entry.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { localeDefinitions } from "../../src/i18n/config.ts";
import { invariantSources } from "../../src/i18n/messages.ts";
import { diffBaselines, sortBaseline } from "./lint.mjs";
import { SAME_IN_TRANSLATION } from "./same-in-translation.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const BASELINE_PATH = join(here, "untranslated-baseline.json");
const RULE = "i18n/untranslated";

/** @param {string} locale */
const catalogFile = (locale) => `src/i18n/catalogs/${locale}.json`;

/** @param {string} source */
function hasWords(source) {
  return /\p{L}/u.test(source.replace(/\{[^{}]*\}/g, ""));
}

/**
 * The untranslated text as baseline entries, and the entries of the intentional list
 * that match nothing.
 * @param {Record<string, Record<string, string>>} catalogs The catalog of each locale.
 * @param {Record<string, readonly string[]>} intentional The locales of each intentional source.
 */
export function findUntranslated(catalogs, intentional) {
  /** @type {Record<string, Record<string, Record<string, number>>>} */
  const entries = {};
  const unused = new Set(Object.entries(intentional).flatMap(([source, locales]) =>
    locales.map((locale) => JSON.stringify([source, locale]))));
  for (const [locale, catalog] of Object.entries(catalogs)) {
    for (const [source, value] of Object.entries(catalog)) {
      if (value !== source || invariantSources.has(source) || !hasWords(source)) continue;
      if (unused.delete(JSON.stringify([source, locale]))) continue;
      ((entries[catalogFile(locale)] ??= {})[RULE] ??= {})[source] = 1;
    }
  }
  return {
    baseline: sortBaseline({ version: 1, entries }),
    unused: [...unused].map((key) => {
      const [source, locale] = /** @type {[string, string]} */ (JSON.parse(key));
      return { source, locale };
    }),
  };
}

export function readCatalogs() {
  return Object.fromEntries(localeDefinitions.filter(({ code }) => code !== "en").map(({ code }) =>
    [code, /** @type {Record<string, string>} */ (JSON.parse(readFileSync(join(root, catalogFile(code)), "utf8")))]));
}

/** @param {{ file: string, hash: string }[]} entries */
function printEntries(entries) {
  for (const { file, hash } of entries) console.error(`  ${file}  ${JSON.stringify(hash)}`);
}

/** @param {string[]} argv */
function main(argv) {
  const update = argv.includes("--update");
  const { baseline: current, unused } = findUntranslated(readCatalogs(), SAME_IN_TRANSLATION);
  const recorded = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  const { added, fixed } = diffBaselines(recorded, current);
  if (added.length > 0) {
    console.error(`${added.length} catalog value(s) still in English:`);
    printEntries(added);
    console.error("\nTranslate the value in the catalog. If the language uses the same word, add the text and the language to tools/lint/same-in-translation.mjs.");
  }
  if (unused.length > 0) {
    console.error(`${unused.length} entr${unused.length === 1 ? "y" : "ies"} in tools/lint/same-in-translation.mjs that no catalog needs:`);
    for (const { source, locale } of unused) console.error(`  ${locale}  ${JSON.stringify(source)}`);
    console.error("\nThe text has a translation now, or the app does not use it. Remove the language from the entry.");
  }
  if (added.length > 0 || unused.length > 0) {
    if (update) console.error("\nThe baseline was not updated.");
    return 1;
  }
  if (update) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(current, null, 2)}\n`);
    console.log(`Updated tools/lint/untranslated-baseline.json: ${fixed.length} entr${fixed.length === 1 ? "y" : "ies"} removed.`);
    return 0;
  }
  if (fixed.length > 0) {
    console.error(`${fixed.length} baseline entr${fixed.length === 1 ? "y no longer occurs" : "ies no longer occur"}. Run \`pnpm untranslated:update\` to drop ${fixed.length === 1 ? "it" : "them"}:`);
    printEntries(fixed);
    return 1;
  }
  console.log("No untranslated text outside the baseline.");
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error);
    process.exitCode = 2;
  }
}
