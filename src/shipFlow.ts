import type { Translate } from "./i18n/runtime";
import type {
  PullRequestStatus,
  ShipStep,
  ShipStepResult,
} from "./types";

/** The Rust error of a Ship step on the default branch or a detached HEAD. */
export const SHIP_REQUIRES_BRANCH = "ship_requires_branch";

/** The Rust error of a Ship step in a repository without an `origin` remote. */
export const SHIP_REQUIRES_REMOTE = "ship_requires_remote";

/** The Rust error of a Ship step when origin does not tell its default branch. */
export const SHIP_UNKNOWN_DEFAULT_BRANCH = "ship_unknown_default_branch";

/** The Rust error of the commit step with staged changes and no message. */
export const SHIP_REQUIRES_MESSAGE = "ship_requires_message";

/** The Rust error of a Ship step on a branch with no commit to open a pull request for. */
export const SHIP_NOTHING_TO_SHIP = "ship_nothing_to_ship";

/** How often the diff rail reads a pull request while its checks run. */
export const PULL_REQUEST_POLL_INTERVAL_MS = 30_000;

/** How often the diff rail reads an open pull request with no running check, for reviews. */
export const PULL_REQUEST_IDLE_POLL_INTERVAL_MS = 120_000;

/** The steps of Ship that already succeeded. */
export type ShipProgress = { committed: boolean; pushed: boolean };

/**
 * The delay before the rail reads the pull request again, or null to stop.
 * The rail reads an open (or draft) pull request while the rail is open:
 * every 30 s while a check runs, and every 2 min otherwise, for reviews.
 */
export function pullRequestPollDelay(
  status: PullRequestStatus | null,
  railOpen: boolean,
): number | null {
  if (!railOpen || status === null) return null;
  if (status.state !== "open" && status.state !== "draft") return null;
  return status.checks.pending > 0
    ? PULL_REQUEST_POLL_INTERVAL_MS
    : PULL_REQUEST_IDLE_POLL_INTERVAL_MS;
}

export function shipProgressLabel(t: Translate, step: ShipStep): string {
  if (step === "commit") return t("Committing…");
  if (step === "push") return t("Pushing…");
  return t("Opening pull request…");
}

/** Names the step that failed and keeps the steps that succeeded. */
export function shipFailureMessage(
  t: Translate,
  step: ShipStep,
  progress: ShipProgress,
  error: string,
): string {
  if (error.trim() === SHIP_REQUIRES_BRANCH) {
    return t(
      "Ship needs a branch. Create or select a branch other than the default branch, then ship again.",
    );
  }
  if (error.trim() === SHIP_REQUIRES_REMOTE) {
    return t(
      "Ship needs a remote named origin. Add one with git remote add origin <url>, then ship again.",
    );
  }
  if (error.trim() === SHIP_UNKNOWN_DEFAULT_BRANCH) {
    return t(
      "Ship could not find the default branch of origin. Run git remote set-head origin --auto, then ship again.",
    );
  }
  if (error.trim() === SHIP_REQUIRES_MESSAGE) {
    return t("Ship needs a commit message for the staged changes. Type one, then ship again.");
  }
  if (error.trim() === SHIP_NOTHING_TO_SHIP) {
    const nothing = t(
      "Nothing to ship. This branch has no commits ahead of the default branch. Stage a change and type a commit message, then ship again.",
    );
    // gh refused after the push: keep what already happened.
    return step === "pull_request" && progress.pushed ? `${t("Pushed.")} ${nothing}` : nothing;
  }
  if (step === "commit") return t("Commit failed: {error}", { error });
  if (step === "push") {
    return progress.committed
      ? t("Committed, but push failed: {error}", { error })
      : t("Push failed: {error}", { error });
  }
  return progress.committed
    ? t("Committed and pushed, but opening the pull request failed: {error}", { error })
    : t("Pushed, but opening the pull request failed: {error}", { error });
}

export function shipSuccessMessage(
  t: Translate,
  committed: boolean,
  result: ShipStepResult,
): string {
  const done = committed ? t("Committed and pushed.") : t("Pushed.");
  if (result.needsGithubCli) {
    return `${done} ${t(
      "Opening the pull request needs the GitHub CLI (gh), installed and signed in.",
    )}`;
  }
  const pullRequest = result.pullRequest;
  const opened = !pullRequest
    ? t("Opened the pull request.")
    : result.reused
      ? t("Pull request #{number} is up to date.", { number: pullRequest.number })
      : t("Opened pull request #{number}.", { number: pullRequest.number });
  return `${done} ${opened}`;
}

export function pullRequestStateLabel(
  t: Translate,
  state: PullRequestStatus["state"],
): string {
  if (state === "draft") return t("In draft");
  if (state === "open") return t("Ready for review");
  if (state === "merged") return t("Merged");
  return t("Closed");
}

/** "2 passed · 1 failed · 1 pending", without the zero counts. */
export function pullRequestChecksLabel(
  t: Translate,
  checks: PullRequestStatus["checks"],
): string {
  const parts = [
    checks.passed > 0 ? t("{count} passed", { count: checks.passed }) : null,
    checks.failed > 0 ? t("{count} failed", { count: checks.failed }) : null,
    checks.pending > 0 ? t("{count} pending", { count: checks.pending }) : null,
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : t("No checks");
}

export function pullRequestReviewLabel(
  t: Translate,
  review: PullRequestStatus["review"],
): string {
  if (review === "approved") return t("Approved");
  if (review === "changes_requested") return t("Changes requested");
  if (review === "review_required") return t("Review required");
  return t("No reviews");
}
