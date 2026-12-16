import { isSubagentActivityToolCall } from "./subagents.ts";
import type { ToolCallUi, TurnToolCall } from "./types.ts";

// Groups the saved calls by the user message that their turn answers.
export function groupTurnToolCalls(
  calls: readonly TurnToolCall[],
): ReadonlyMap<string, TurnToolCall[]> {
  const groups = new Map<string, TurnToolCall[]>();
  for (const call of calls) {
    const group = groups.get(call.anchorMessageId);
    if (group) {
      group.push(call);
    } else {
      groups.set(call.anchorMessageId, [call]);
    }
  }
  return groups;
}

// A retry replaces the reply, so the calls of the old reply go away.
export function withoutToolCallsOfMessage(
  calls: readonly TurnToolCall[],
  userMessageId: string | null,
) {
  return calls.filter((call) => call.anchorMessageId !== userMessageId);
}

export function isOpenToolCallStatus(status: string) {
  const value = status.toLowerCase();
  return (
    value === "running" || value === "pending" || value.includes("awaiting")
  );
}

// The calls that the transcript shows for one turn. A live call wins over
// its saved row, because the row keeps less output.
export function toolCallsForTurn(
  saved: readonly TurnToolCall[],
  live: readonly ToolCallUi[],
  turnIsRunning: boolean,
): ToolCallUi[] {
  const liveById = new Map(live.map((call) => [call.callId, call]));
  const calls: ToolCallUi[] = saved.map((call) => {
    const liveCall = liveById.get(call.callId);
    liveById.delete(call.callId);
    return liveCall ?? call;
  });
  return [...calls, ...liveById.values()]
    .filter((call) => !isSubagentActivityToolCall(call))
    .map((call) =>
      // The turn stopped before this call ended, so no result came.
      !turnIsRunning && isOpenToolCallStatus(call.status)
        ? { ...call, status: "interrupted" }
        : call,
    );
}
