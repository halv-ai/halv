import assert from "node:assert/strict";
import test from "node:test";
import {
  nextTranscriptFollow,
  showTranscriptJump,
  shrankToTranscriptEnd,
  type TranscriptGeometry,
} from "../src/transcriptFollow.ts";

const at = (top: number, scrollHeight = 2000): TranscriptGeometry => ({
  top,
  scrollHeight,
  clientHeight: 600,
});
const END = 1400;

test("a short move up during a reply stops the follow", () => {
  assert.equal(
    nextTranscriptFollow({
      following: true, previous: at(END), current: at(END - 20), streaming: true,
    }),
    false,
  );
});

test("a short move up with no reply running stays at the end", () => {
  assert.equal(
    nextTranscriptFollow({
      following: true, previous: at(END), current: at(END - 20), streaming: false,
    }),
    true,
  );
  assert.equal(
    nextTranscriptFollow({
      following: true, previous: at(END), current: at(END - 200), streaming: false,
    }),
    false,
  );
});

test("new content and a scroll on its way to the end keep the follow", () => {
  assert.equal(
    nextTranscriptFollow({
      following: true, previous: at(END), current: at(END, 2600), streaming: true,
    }),
    true,
  );
  assert.equal(
    nextTranscriptFollow({
      following: true, previous: at(100), current: at(400), streaming: false,
    }),
    true,
  );
});

test("a move up that the page makes keeps the follow, and starts none", () => {
  const move = { previous: at(END), current: at(END - 200), streaming: true, byReader: false };
  assert.equal(nextTranscriptFollow({ ...move, following: true }), true);
  assert.equal(nextTranscriptFollow({ ...move, following: false }), false);
});

test("content that shrinks is not a move by the reader", () => {
  assert.equal(
    nextTranscriptFollow({
      following: true, previous: at(END), current: at(1000, 1800), streaming: true,
    }),
    true,
  );
});

test("shorter content at the end counts, a move by the reader does not", () => {
  assert.equal(shrankToTranscriptEnd(at(END), at(1200, 1800)), true);
  // The reader is above the new end.
  assert.equal(shrankToTranscriptEnd(at(END), at(1000, 1800)), false);
  assert.equal(shrankToTranscriptEnd(at(END), at(END - 40)), false);
  assert.equal(shrankToTranscriptEnd(at(END), at(END, 2600)), false);
});

test("the follow starts again near the end, not before", () => {
  assert.equal(
    nextTranscriptFollow({
      following: false, previous: at(200), current: at(600), streaming: true,
    }),
    false,
  );
  assert.equal(
    nextTranscriptFollow({
      following: false, previous: at(1200), current: at(END - 50), streaming: true,
    }),
    true,
  );
});

test("the button shows only to a reader far from the end", () => {
  assert.equal(showTranscriptJump({ following: false, current: at(200) }), true);
  assert.equal(showTranscriptJump({ following: false, current: at(END - 20) }), false);
  assert.equal(showTranscriptJump({ following: true, current: at(200) }), false);
});
