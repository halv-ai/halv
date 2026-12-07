import assert from "node:assert/strict";
import test from "node:test";

import { measuredTurnDollars, replySavings } from "../src/messageSavings.ts";
import type { TokenUsage, UiMessage } from "../src/types.ts";

const usage: TokenUsage = {
  inputTokens: 120,
  outputTokens: 30,
  totalTokens: 150,
  cachedTokens: 45,
  reasoningTokens: 0,
};

function assistant(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: "assistant-1",
    conversationId: "conversation-1",
    role: "assistant",
    content: "Done",
    createdAt: "2026-08-17T00:00:00Z",
    error: false,
    ...overrides,
  };
}

test("a saving with a dollar method leads with dollars", () => {
  assert.deepEqual(
    replySavings(
      assistant({
        inputTokens: 120,
        tokensSaved: 80,
        savingsUsd: 0.04,
        savingsSource: "measured",
        pricingSource: "model_table",
        usdMethod: "effective_rate",
      }),
      usage,
      true,
    ),
    { kind: "dollars", amountUsd: 0.04, tokens: 80 },
  );
});

test("an older saving shows the compression in tokens", () => {
  assert.deepEqual(
    replySavings(
      assistant({
        inputTokens: 120,
        tokensSaved: 80,
        savingsUsd: 0.04,
        savingsSource: "measured",
        pricingSource: "headroom",
      }),
      usage,
      true,
    ),
    {
      kind: "compressed",
      originalInputTokens: 200,
      compressedInputTokens: 120,
      percent: 40,
    },
  );
});

test("maps measure-only session usage to an always-visible reply line", () => {
  assert.deepEqual(
    replySavings(assistant({ savingsSource: "usage" }), usage, true),
    { kind: "usage", input: 120, output: 30, cached: 45 },
  );
  assert.equal(replySavings(assistant(), usage, false), null);
});

test("keeps a measured zero distinct from a measure-only reply", () => {
  assert.deepEqual(
    replySavings(
      assistant({
        savingsSource: "measured",
        tokensSaved: 0,
        savingsUsd: 0,
      }),
      usage,
      true,
    ),
    { kind: "tokens", label: "saved", tokens: 0 },
  );
});

test("uses RTK and Crux labels when compression is absent", () => {
  assert.deepEqual(
    replySavings(
      assistant({
        tokensSaved: 50,
        savingsUsd: 0.01,
        pricingSource: "model_table",
        rtkTokensSaved: 50,
        rtkIncludedInTotal: true,
      }),
      usage,
      true,
    ),
    { kind: "tokens", label: "RTK", tokens: 50 },
  );
  assert.deepEqual(
    replySavings(
      assistant({
        tokensSaved: 30,
        savingsUsd: 0.01,
        pricingSource: "model_table",
        cruxTokensSaved: 30,
        cruxIncludedInTotal: true,
      }),
      usage,
      true,
    ),
    { kind: "tokens", label: "crux (est.)", tokens: 30 },
  );
});


test("only a measured dollar amount enters the dense chat receipt and total", () => {
  const measured = assistant({ tokensSaved: 1_500, savingsUsd: 0.08, savingsSource: "measured", usdMethod: "effective_rate" });
  assert.equal(measuredTurnDollars(measured), 0.08);
  assert.equal(measuredTurnDollars({ ...measured, usdMethod: "mixed", cruxTokensSaved: 420 }), null);
  assert.equal(measuredTurnDollars({ ...measured, savingsSource: "usage" }), null);
  assert.equal(measuredTurnDollars({ ...measured, streaming: true }), null);
});

for (const usdMethod of ["mixed", "input_once"]) {
  test(`${usdMethod} preserves the stored amount only without Crux`, () => {
    const row = assistant({
      tokensSaved: 2_870,
      savingsUsd: 0.08327,
      savingsSource: null,
      pricingSource: "model_table",
      cruxTokensSaved: 0,
      cruxIncludedInTotal: true,
      usdMethod,
    });
    assert.equal(measuredTurnDollars(row), 0.08327);
    assert.equal(measuredTurnDollars({ ...row, savingsSource: "measured" }), 0.08327);
    assert.equal(measuredTurnDollars({ ...row, savingsSource: "usage" }), null);
    assert.equal(measuredTurnDollars({ ...row, cruxTokensSaved: null }), null);
    assert.equal(measuredTurnDollars({ ...row, cruxTokensSaved: 420 }), null);
    assert.equal(measuredTurnDollars({ ...row, cruxTokensSaved: 420, savingsSource: "measured" }), null);
  });
}
