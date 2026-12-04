# ADR 0024: Automatic continuation in Halv chat

Status: Accepted.

## Context

[Issue #126](https://github.com/halv-ai/halv/issues/126) asks Halv to keep a conversation usable when a coding agent reaches a subscription usage limit.
[PR #130](https://github.com/halv-ai/halv/pull/130) added a manual continue in the same Halv chat.
The user can choose another eligible Claude account or continue with Codex on an eligible ChatGPT subscription.

The [automatic rotation in ADR 0017](0017-automatic-account-rotation.md) acts on the active Claude wallet account near a usage limit.
It is a Halv Cloud feature under [ADR 0021](0021-halv-cloud-and-consent.md).
Continuing a stopped chat turn does not need to rotate the wallet or restart any terminal pane.

## Decision

1. **Open the official CLI by default.** The `agentChat` flag is off by default, so **New Agent Here** opens the official CLI in a terminal. To turn the flag on, run `labs-agent-chat` in the command palette. With the flag on, **New Agent Here** opens a Halv chat in the selected worktree when a matching agent model is available. The stop card and the automatic continuation offer require agent chat. The explicit agent action in the **+** menu still opens the official CLI in a terminal.
2. **Ask before sending automatically.** Automatic continuation is off by default. At an eligible stop, Halv can offer the opt-in once. While agent chat is enabled, the user can turn automatic continuation on or off under **Settings → AI connections → Continue automatically after a usage limit**. Turning off agent chat hides the checkbox without changing the saved preference. The setting is local to this viewer (`halv.agent-auto-continue.v1` in `localStorage`). It does not need a Halv account or Halv Cloud. It is independent of automatic rotation. It does not replace provider sign-in or grant access to a subscription.
3. **Use the typed stop and keep tool activity manual.** A confirmed Claude Code or Codex subscription usage limit can start automatic continuation if Halv recorded no tool activity in that turn. A partial text answer alone does not prevent continuation. A stop after tool activity stays manual because the workspace can already have changed. Other failures do not start automatic continuation.
4. **Use subscription targets only.** Automatic continuation prefers an eligible Claude wallet account, then an eligible Codex subscription. Halv does not retry an account that already stopped at the limit in that chain. It does not buy credits or fall back to paid API billing. When it cannot continue automatically, the stop stays visible for manual recovery. The provider's terms still apply. Automatically switching accounts with the same provider can violate those terms. Enable the setting only where the provider permits it.
5. **Keep the chat, start a new native session.** The next account or provider receives bounded text: the stopped request, a few earlier requests, and any partial answer. These excerpts can contain sensitive text. Halv does not send the native transcript or transfer credentials, approvals, or native session IDs. The continuation stays in the same Halv conversation and worktree. It does not change the active wallet account or affect other running panes.

## Consequences

- Turning on agent chat does not turn on automatic continuation. With the setting off, the manual continue is still available when there is an eligible target.
- The setting does not sync and does not enable Halv Cloud task routing, brief sharing, or analytics.
- The next provider processes the supplied text under its own terms. The bounded excerpt is not a guarantee that the text contains no sensitive data.
