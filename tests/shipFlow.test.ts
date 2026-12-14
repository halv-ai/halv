import assert from "node:assert/strict";
import test from "node:test";

import {
  PULL_REQUEST_POLL_INTERVAL_MS,
  SHIP_REQUIRES_BRANCH,
  SHIP_REQUIRES_REMOTE,
  SHIP_NOTHING_TO_SHIP,
  SHIP_REQUIRES_MESSAGE,
  SHIP_UNKNOWN_DEFAULT_BRANCH,
  pullRequestChecksLabel,
  pullRequestReviewLabel,
  pullRequestStateLabel,
  shipFailureMessage,
  shipProgressLabel,
  shipSuccessMessage,
  pullRequestPollDelay,
  PULL_REQUEST_IDLE_POLL_INTERVAL_MS,
} from "../src/shipFlow.ts";
import type { PullRequestStatus, ShipStepResult } from "../src/types.ts";

// The English catalog: the source string with its values.
const t = (source: string, values?: Record<string, string | number>) =>
  source.replace(/\{(\w+)\}/g, (placeholder, key: string) =>
    values && key in values ? String(values[key]) : placeholder);

function pullRequest(overrides: Partial<PullRequestStatus> = {}): PullRequestStatus {
  return {
    number: 42,
    title: "Verify release checksums",
    url: "https://github.com/example/halv/pull/42",
    state: "draft",
    checks: { passed: 2, failed: 0, pending: 1 },
    review: "review_required",
    headRefName: "feature/ship",
    ...overrides,
  };
}

function stepResult(overrides: Partial<ShipStepResult> = {}): ShipStepResult {
  return {
    branch: "feature/ship",
    detail: "",
    skipped: false,
    reused: false,
    needsGithubCli: false,
    pullRequest: null,
    ...overrides,
  };
}

test("the rail polls an open pull request, faster while checks run", () => {
  assert.equal(PULL_REQUEST_POLL_INTERVAL_MS, 30_000);
  assert.equal(PULL_REQUEST_IDLE_POLL_INTERVAL_MS, 120_000);
  assert.equal(pullRequestPollDelay(pullRequest(), true), PULL_REQUEST_POLL_INTERVAL_MS);
  assert.equal(
    pullRequestPollDelay(pullRequest({ state: "open" }), true),
    PULL_REQUEST_POLL_INTERVAL_MS,
  );
  assert.equal(pullRequestPollDelay(pullRequest(), false), null, "rail closed");
  assert.equal(pullRequestPollDelay(null, true), null, "no pull request");
  assert.equal(
    pullRequestPollDelay(pullRequest({ checks: { passed: 3, failed: 1, pending: 0 } }), true),
    PULL_REQUEST_IDLE_POLL_INTERVAL_MS,
    "no pending check: keep reading for reviews",
  );
  for (const state of ["merged", "closed"] as const) {
    assert.equal(pullRequestPollDelay(pullRequest({ state }), true), null, state);
  }
});

test("a Ship failure names the failed step and keeps the earlier steps", () => {
  const none = { committed: false, pushed: false };
  const committed = { committed: true, pushed: false };
  assert.equal(
    shipFailureMessage(t, "commit", none, "hook refused"),
    "Commit failed: hook refused",
  );
  assert.equal(
    shipFailureMessage(t, "push", committed, "rejected"),
    "Committed, but push failed: rejected",
  );
  assert.equal(shipFailureMessage(t, "push", none, "rejected"), "Push failed: rejected");
  assert.equal(
    shipFailureMessage(t, "pull_request", { committed: true, pushed: true }, "timed out"),
    "Committed and pushed, but opening the pull request failed: timed out",
  );
  assert.equal(
    shipFailureMessage(t, "pull_request", { committed: false, pushed: true }, "timed out"),
    "Pushed, but opening the pull request failed: timed out",
  );
  for (const step of ["commit", "push", "pull_request"] as const) {
    assert.match(
      shipFailureMessage(t, step, none, SHIP_REQUIRES_BRANCH),
      /^Ship needs a branch\. Create or select a branch/,
    );
    assert.match(
      shipFailureMessage(t, step, none, SHIP_REQUIRES_REMOTE),
      /^Ship needs a remote named origin\./,
    );
    assert.match(
      shipFailureMessage(t, step, none, SHIP_UNKNOWN_DEFAULT_BRANCH),
      /^Ship could not find the default branch of origin\. Run git remote set-head origin --auto/,
    );
  }
});

test("a Ship refuses staged changes without a message and a branch with nothing to ship", () => {
  const none = { committed: false, pushed: false };
  assert.equal(
    shipFailureMessage(t, "commit", none, SHIP_REQUIRES_MESSAGE),
    "Ship needs a commit message for the staged changes. Type one, then ship again.",
  );
  const nothing = shipFailureMessage(t, "commit", none, SHIP_NOTHING_TO_SHIP);
  assert.match(nothing, /^Nothing to ship\. This branch has no commits ahead of the default branch\./);
  assert.doesNotMatch(nothing, /could not find any commits/);
  assert.equal(
    shipFailureMessage(t, "pull_request", { committed: false, pushed: true }, SHIP_NOTHING_TO_SHIP),
    `Pushed. ${nothing}`,
  );
});

test("a Ship success reports the commit, the push and the pull request", () => {
  assert.equal(
    shipSuccessMessage(t, true, stepResult({ pullRequest: pullRequest() })),
    "Committed and pushed. Opened pull request #42.",
  );
  assert.equal(
    shipSuccessMessage(t, false, stepResult({ reused: true, pullRequest: pullRequest() })),
    "Pushed. Pull request #42 is up to date.",
  );
  assert.equal(
    shipSuccessMessage(t, true, stepResult({ needsGithubCli: true })),
    "Committed and pushed. Opening the pull request needs the GitHub CLI (gh), installed and signed in.",
  );
  assert.equal(shipSuccessMessage(t, false, stepResult()), "Pushed. Opened the pull request.");
});

test("the pull request block summarizes state, checks and review", () => {
  assert.deepEqual(
    (["draft", "open", "merged", "closed"] as const).map((state) => pullRequestStateLabel(t, state)),
    ["In draft", "Ready for review", "Merged", "Closed"],
  );
  assert.equal(
    pullRequestChecksLabel(t, { passed: 2, failed: 1, pending: 3 }),
    "2 passed · 1 failed · 3 pending",
  );
  assert.equal(pullRequestChecksLabel(t, { passed: 0, failed: 0, pending: 1 }), "1 pending");
  assert.equal(pullRequestChecksLabel(t, { passed: 0, failed: 0, pending: 0 }), "No checks");
  assert.deepEqual(
    (["approved", "changes_requested", "review_required", "none"] as const).map((review) =>
      pullRequestReviewLabel(t, review)),
    ["Approved", "Changes requested", "Review required", "No reviews"],
  );
  assert.deepEqual(
    (["commit", "push", "pull_request"] as const).map((step) => shipProgressLabel(t, step)),
    ["Committing…", "Pushing…", "Opening pull request…"],
  );
});
