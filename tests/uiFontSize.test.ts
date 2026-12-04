import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's test runner needs the source extension.
import {
  DEFAULT_UI_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  UI_FONT_SIZE_STORAGE_KEY,
  applyUiFontSize,
  readUiFontSize,
} from "../src/uiFontSize.ts";

function memoryStorage(initial?: string) {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set(UI_FONT_SIZE_STORAGE_KEY, initial);
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test("the default UI font size is 14 px", () => {
  assert.equal(DEFAULT_UI_FONT_SIZE, 14);
});

test("a profile without a saved size reads the default, not the minimum", () => {
  assert.equal(readUiFontSize(memoryStorage()), DEFAULT_UI_FONT_SIZE);
  assert.equal(readUiFontSize(memoryStorage("")), DEFAULT_UI_FONT_SIZE);
  assert.equal(readUiFontSize(memoryStorage("  ")), DEFAULT_UI_FONT_SIZE);
  assert.equal(readUiFontSize(memoryStorage("large")), DEFAULT_UI_FONT_SIZE);
  assert.equal(readUiFontSize(null), DEFAULT_UI_FONT_SIZE);
});

test("a saved size is kept, including the 13 px minimum", () => {
  assert.equal(readUiFontSize(memoryStorage("13")), 13);
  assert.equal(readUiFontSize(memoryStorage("16")), 16);
  assert.equal(readUiFontSize(memoryStorage("4")), MIN_UI_FONT_SIZE);
  assert.equal(readUiFontSize(memoryStorage("40")), MAX_UI_FONT_SIZE);
});

test("a storage error reads the default", () => {
  const storage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {},
  };
  assert.equal(readUiFontSize(storage), DEFAULT_UI_FONT_SIZE);
});

test("startup applies the size without saving it", () => {
  const storage = memoryStorage();
  const root = { style: { fontSize: "" } };
  applyUiFontSize(readUiFontSize(storage), { persist: false, root, storage });
  assert.equal(root.style.fontSize, "14px");
  assert.equal(storage.values.has(UI_FONT_SIZE_STORAGE_KEY), false);
});

test("a shortcut step saves the clamped size", () => {
  const storage = memoryStorage("20");
  const root = { style: { fontSize: "" } };
  assert.equal(applyUiFontSize(readUiFontSize(storage) + 1, { root, storage }), 20);
  assert.equal(root.style.fontSize, "20px");
  assert.equal(storage.values.get(UI_FONT_SIZE_STORAGE_KEY), "20");
  assert.equal(applyUiFontSize(DEFAULT_UI_FONT_SIZE - 1, { root, storage }), 13);
  assert.equal(storage.values.get(UI_FONT_SIZE_STORAGE_KEY), "13");
});
