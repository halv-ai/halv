import assert from "node:assert/strict";
import test from "node:test";
import { isLongMessage } from "../src/longMessage.ts";

test("a message folds by its number of rows", () => {
  assert.equal(isLongMessage("Fix the login test"), false);
  assert.equal(isLongMessage(Array(16).fill("one row").join("\n")), false);
  assert.equal(isLongMessage(Array(17).fill("one row").join("\n")), true);
});

test("one line without breaks folds when it fills many rows", () => {
  assert.equal(isLongMessage("x".repeat(1_600)), false);
  assert.equal(isLongMessage("x".repeat(1_601)), true);
});

test("empty lines do not make a message long", () => {
  assert.equal(isLongMessage(`first${"\n".repeat(60)}last`), false);
  assert.equal(isLongMessage(""), false);
});
