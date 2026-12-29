import { readFileSync, writeFileSync } from "node:fs";
const path = "tests/visual/workspace-desktop-fit.visual.spec.ts";
const text = readFileSync(path, "utf8");
const start = text.indexOf("async function expectMoreButton");
const end = text.indexOf("const viewports = [");
writeFileSync(path, `${text.slice(0, start)}async function expectMoreButton(more: Locator) {
  if (await more.isEnabled()) await expectTarget(more);
}

${text.slice(end)}`);
