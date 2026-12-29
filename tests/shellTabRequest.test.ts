import assert from "node:assert/strict";
import test from "node:test";
import { shellTabMayShow } from "../src/shellTabRequest.ts";

const start = { request: 1, visit: 4, covered: false };
const stayed = { ...start, shownKey: "conversation:a" };

test("the terminal shows to a user who stayed in the same view", () => {
  assert.equal(shellTabMayShow(start, stayed, "shell:one"), true);
});

test("the terminal does not show to a user who went to another tab, or went and came back", () => {
  assert.equal(shellTabMayShow(start, { ...stayed, visit: 5, shownKey: "conversation:b" }, "shell:one"), false);
  assert.equal(shellTabMayShow(start, { ...stayed, visit: 6 }, "shell:one"), false);
});

test("the terminal gets the keyboard when its tab is already on the screen", () => {
  assert.equal(shellTabMayShow(start, { ...stayed, visit: 5, shownKey: "shell:one" }, "shell:one"), true);
});

test("the terminal does not close a surface that the user opened after the request", () => {
  assert.equal(shellTabMayShow(start, { ...stayed, covered: true }, "shell:one"), false);
  assert.equal(shellTabMayShow({ ...start, covered: true }, { ...stayed, covered: true }, "shell:one"), true);
});

test("only the terminal of the last request shows", () => {
  assert.equal(shellTabMayShow(start, { ...stayed, request: 2 }, "shell:one"), false);
});
