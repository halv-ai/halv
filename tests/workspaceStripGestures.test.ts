import assert from "node:assert/strict";
import test from "node:test";

// Stage S7 of ADR 0010: the pure helpers of the strip gestures. The drag
// threshold, the insertion bar, the drop result and the hover card timing
// copy Orca's tab strip. The overflow follows issue #128 (direction A).

import {
  dropBeforeKey,
  dropIndicatorEdge,
  dropTargetAt,
  fitWorkspaceTabs,
  hoverCardDelay,
  hoverCardPosition,
  isDragDistance,
  moveIndexBefore,
  naturalTabWidth,
  NO_TAB_FIT,
  sameTabFit,
  TAB_HOVER_DELAY_MS,
  TAB_MIN_WIDTH_PX,
} from "../src/workspaceTabStrip.ts";
import { moveTab, type TabFacts, type TabRow, type TabsState } from "../src/workspaceTabs.ts";

const spans = [
  { key: "a", left: 0, right: 100 },
  { key: "b", left: 102, right: 202 },
  { key: "c", left: 204, right: 304 },
];
const keys = spans.map((span) => span.key);

test("a press becomes a drag at 12 px, as in Orca", () => {
  assert.equal(isDragDistance(11, 0), false);
  assert.equal(isDragDistance(0, 12), true);
  assert.equal(isDragDistance(9, 9), true);
});

test("the drop target is the tab under the pointer and its half", () => {
  assert.deepEqual(dropTargetAt(spans, "a", 120), { key: "b", side: "left" });
  assert.deepEqual(dropTargetAt(spans, "a", 180), { key: "b", side: "right" });
  // The dragged tab is no target.
  assert.equal(dropTargetAt(spans, "b", 150), null);
  // Before the first tab and after the last tab count as those tabs.
  assert.deepEqual(dropTargetAt(spans, "b", -40), { key: "a", side: "left" });
  assert.deepEqual(dropTargetAt(spans, "a", 900), { key: "c", side: "right" });
  // The gap between two tabs counts as the next tab.
  assert.deepEqual(dropTargetAt(spans, "a", 203), { key: "c", side: "left" });
  assert.equal(dropTargetAt([], "a", 10), null);
});

test("the insertion bar shows on the left edge of the next tab, else the right edge of the last", () => {
  assert.deepEqual(dropIndicatorEdge(keys, { key: "a", side: "right" }), { key: "b", side: "left" });
  assert.deepEqual(dropIndicatorEdge(keys, { key: "c", side: "right" }), { key: "c", side: "right" });
  assert.deepEqual(dropIndicatorEdge(keys, { key: "a", side: "left" }), { key: "a", side: "left" });
  assert.equal(dropIndicatorEdge(keys, null), null);
  assert.equal(dropIndicatorEdge(keys, { key: "x", side: "left" }), null);
});

test("a drop names the tab that follows, null for the end, undefined for no change", () => {
  assert.equal(dropBeforeKey(keys, "c", { key: "a", side: "left" }), "a");
  assert.equal(dropBeforeKey(keys, "a", { key: "c", side: "right" }), null);
  assert.equal(dropBeforeKey(keys, "a", { key: "b", side: "right" }), "c");
  // The two edges of the dragged tab keep the order.
  assert.equal(dropBeforeKey(keys, "b", { key: "a", side: "right" }), undefined);
  assert.equal(dropBeforeKey(keys, "b", { key: "c", side: "left" }), undefined);
  assert.equal(dropBeforeKey(keys, "b", null), undefined);
});

test("the move index counts every tab of the workspace, also hidden rows", () => {
  // The strip hides "s" (a shell tab with shell tabs off).
  const all = ["a", "s", "b", "c"];
  assert.equal(moveIndexBefore(all, "c", "a"), 0);
  assert.equal(moveIndexBefore(all, "a", null), 3);
  assert.equal(moveIndexBefore(all, "a", "c"), 2);
  assert.equal(moveIndexBefore(all, "a", "gone"), 3);
});

test("a drop result moves the tab in the store model", () => {
  const facts: TabFacts = {
    complete: true,
    conversations: new Map(
      ["a", "b", "c"].map((id) => [
        id,
        { id, projectId: 1, workspaceId: null, mode: "agent", archived: false, createdAt: 0, updatedAt: 0 },
      ]),
    ),
    workspaces: new Map([["primary-1", { id: "primary-1", projectId: 1, kind: "primary" }]]),
  };
  const row = (id: string, position: number): TabRow => ({
    key: `conversation:${id}`,
    conversationId: id,
    shellWorkspaceId: null,
    customTitle: null,
    defaultTitle: null,
    position,
    createdAt: 0,
    activatedAt: null,
  });
  const state: TabsState = {
    rows: { "conversation:a": row("a", 0), "conversation:b": row("b", 1), "conversation:c": row("c", 2) },
    activeByWorkspace: {},
  };
  const stripKeys = ["conversation:a", "conversation:b", "conversation:c"];
  const before = dropBeforeKey(stripKeys, "conversation:c", { key: "conversation:a", side: "left" });
  assert.equal(before, "conversation:a");
  const moved = moveTab(
    state,
    facts,
    "conversation:c",
    moveIndexBefore(stripKeys, "conversation:c", before ?? null),
  );
  assert.deepEqual(
    Object.values(moved.state.rows)
      .sort((left, right) => left.position - right.position)
      .map((item) => item.key),
    ["conversation:c", "conversation:a", "conversation:b"],
  );
  assert.equal(moved.ops.length, 1);
  assert.equal(moved.ops[0].type, "setPositions");
});

test("overflow: every tab fits at its full width, so nothing hides", () => {
  const tabs = [
    { key: "a", natural: 140 },
    { key: "b", natural: 90 },
    { key: "c", natural: 300 },
  ];
  // 140 + 132 (floor) + 240 (cap) + 2 gaps of 4 = 520.
  assert.deepEqual(
    fitWorkspaceTabs({ tabs, activeKey: "a", available: 520, gap: 4, moreWidth: 70 }),
    NO_TAB_FIT,
  );
  assert.deepEqual(
    fitWorkspaceTabs({ tabs: [], activeKey: null, available: 0, gap: 4, moreWidth: 70 }),
    NO_TAB_FIT,
  );
});

test("overflow: tabs shrink to their comfortable width before one hides", () => {
  // The three tabs of the 1280 px strip: 143 + 153 + 177 + 2 gaps = 481 do
  // not fit in 473, but 143 + 153 + 160 + 2 gaps = 464 do.
  const tabs = [
    { key: "parked", natural: 143 },
    { key: "audit", natural: 153 },
    { key: "new", natural: 177 },
  ];
  assert.deepEqual(
    fitWorkspaceTabs({ tabs, activeKey: "new", available: 473, gap: 4, moreWidth: 64 }),
    {
      hidden: [],
      compactMore: false,
      basis: { parked: 143, audit: 153, new: 160 },
      max: { parked: 143, audit: 153, new: 177 },
    },
  );
});

test("overflow: tabs shrink to a readable width, then the rest go to the more menu", () => {
  const tabs = [
    { key: "a", natural: 140 },
    { key: "b", natural: 220 },
    { key: "c", natural: 220 },
    { key: "d", natural: 220 },
  ];
  // Room for the tabs: 400 - 70 - 4 = 326. 140 + 4 + 160 = 304 fits.
  const fit = fitWorkspaceTabs({ tabs, activeKey: "a", available: 400, gap: 4, moreWidth: 70 });
  assert.deepEqual(fit.hidden, ["c", "d"]);
  assert.deepEqual(fit.basis, { a: 140, b: 160 });
  assert.deepEqual(fit.max, { a: 140, b: 220 });
  assert.equal(
    sameTabFit(fit, { hidden: ["c", "d"], compactMore: false, basis: { b: 160, a: 140 }, max: { a: 140, b: 220 } }),
    true,
  );
  assert.equal(sameTabFit(fit, NO_TAB_FIT), false);
});

test("overflow: the active tab never hides, and no tab that fits is narrower than 132 px", () => {
  const tabs = ["a", "b", "c", "d"].map((key) => ({ key, natural: 200 }));
  const fit = fitWorkspaceTabs({ tabs, activeKey: "d", available: 400, gap: 4, moreWidth: 70 });
  // Two comfortable tabs (160 + 4 + 160) fit in 326: the active tab takes
  // the place of the second one.
  assert.deepEqual(fit.hidden, ["b", "c"]);
  assert.deepEqual(Object.keys(fit.basis ?? {}).sort(), ["a", "d"]);
  // A strip too narrow for even one tab still shows the active tab, at
  // the squeezed floor.
  const narrow = fitWorkspaceTabs({ tabs, activeKey: "c", available: 120, gap: 4, moreWidth: 70 });
  assert.deepEqual(narrow.hidden, ["a", "b", "d"]);
  assert.deepEqual(narrow.basis, { c: 48 });
  for (const width of Object.values(fit.basis ?? {})) assert.ok(width >= TAB_MIN_WIDTH_PX);
});

test("overflow: a shell tab keeps its own width; the draft tab counts as a tab", () => {
  const tabs = [
    { key: "a", natural: 200 },
    { key: "shell", natural: 80, shell: true },
    { key: "draft", natural: 120 },
  ];
  const fit = fitWorkspaceTabs({ tabs, activeKey: "draft", available: 370, gap: 4, moreWidth: 70 });
  // At their comfortable widths the three need 160 + 80 + 132 + 8 = 380.
  // Room 296: a (160) + shell (80) = 244; the draft (132) does not fit, so
  // the shell tab gives way to it: 160 + 4 + 132 = 296.
  assert.deepEqual(fit.hidden, ["shell"]);
  assert.deepEqual(fit.basis, { a: 160, draft: 132 });
});

test("overflow: in a window too narrow for one tab, the active tab takes the room", () => {
  const tabs = [
    { key: "a", natural: 200 },
    { key: "b", natural: 180 },
  ];
  // Room 100 - 70 - 4 = 26 is under the squeezed floor of 48.
  const tiny = fitWorkspaceTabs({ tabs, activeKey: "b", available: 100, gap: 4, moreWidth: 70 });
  assert.deepEqual(tiny.hidden, ["a"]);
  assert.deepEqual(tiny.basis, { b: 48 });
  // Room 200 - 70 - 4 = 126 is under the floor of 132.
  const narrow = fitWorkspaceTabs({ tabs, activeKey: "b", available: 200, gap: 4, moreWidth: 70 });
  assert.deepEqual(narrow.basis, { b: 126 });
  assert.deepEqual(narrow.max, { b: 180 });
});

test("overflow: the compact label stays selected when only it leaves 72 px for the active tab", () => {
  const tabs = ["a", "b", "c"].map((key) => ({ key, natural: 200 }));
  const input = { tabs, activeKey: "b", gap: 4, moreWidth: 70, compactMoreWidth: 30 };
  // Full leaves 61 px, compact leaves 101 px. Rechecking the fit after
  // rendering compact must not change the decision to use compact.
  const compact = fitWorkspaceTabs({ ...input, available: 135 });
  assert.equal(compact.compactMore, true);
  assert.deepEqual(compact.hidden, ["a", "c"]);
  assert.deepEqual(compact.basis, { b: 101 });

  const full = fitWorkspaceTabs({ ...input, available: 146 });
  assert.equal(full.compactMore, false);
  assert.deepEqual(full.basis, { b: 72 });
  assert.equal(sameTabFit(compact, { ...compact, compactMore: false }), false);
});

test("the natural tab width swaps the clipped title for the whole title", () => {
  assert.equal(naturalTabWidth({ tabWidth: 132, titleClientWidth: 70, titleScrollWidth: 150 }), 212);
});

test("the hover card waits 500 ms, and opens at once while the strip is warm", () => {
  assert.equal(hoverCardDelay(null, 1000), TAB_HOVER_DELAY_MS);
  assert.equal(hoverCardDelay(900, 1000), 0);
  assert.equal(hoverCardDelay(600, 1000), TAB_HOVER_DELAY_MS);
});

test("the hover card sits below the tab, left aligned, inside the window", () => {
  assert.deepEqual(hoverCardPosition({ left: 40, bottom: 50 }, { width: 256 }, 1280), { left: 40, top: 50 });
  assert.deepEqual(hoverCardPosition({ left: 1200, bottom: 50 }, { width: 256 }, 1280), {
    left: 1016,
    top: 50,
  });
  assert.deepEqual(hoverCardPosition({ left: -20, bottom: 50 }, { width: 256 }, 1280), { left: 8, top: 50 });
});
