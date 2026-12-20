# ADR 0025: First slice of the ACP provider

Status: Accepted.

## Context

[Outside agents](https://github.com/halv-ai/halv/issues/128) calls for a way to use agents that speak the [Agent Client Protocol](https://agentclientprotocol.com/protocol/v1/initialization) without maintaining an adapter for each vendor.

## Decision

The Labs flag `acpProvider` is off by default. It adds **ACP agent (experimental)** to chat choices and an **ACP agent command** field under **Settings → AI connections**. Halv saves the command in local preferences and starts the program directly in the thread’s worktree.

Halv negotiates ACP version 1 over stdio, creates a session and sends text prompts. It streams text into the chat, supports cancellation and reports errors. Halv declines every permission request and shows the reason in the thread.

## Consequences

The user chooses a trusted program and signs in separately. Declining ACP requests does not sandbox the process. A restart creates a new session.

Later work covers a permissions UI, client filesystem and terminal capabilities, modes and models including `session/set_mode`, `session/load` and import, tool-call rendering, MCP server passthrough and Halv savings proxy routing.
