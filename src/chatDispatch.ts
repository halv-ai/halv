export function createChatDispatch(conversationId: string | null = null) {
  let phase: "preparing" | "stopped" | "running" | "settled" = "preparing";
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => { release = resolve; });

  return {
    id: crypto.randomUUID(),
    conversationId,
    get stopped() { return phase === "stopped"; },
    stop() {
      if (phase === "preparing") {
        phase = "stopped";
        release();
      }
      return phase === "running";
    },
    async prepare<T>(work: Promise<T>) {
      return Promise.race([work, stopped]);
    },
    dispatch<T>(send: () => Promise<T>) {
      if (phase !== "preparing") return;
      phase = "running";
      return send().finally(() => { phase = "settled"; });
    },
  };
}

export async function recoverStoppedDraft(
  creation: Promise<{ id: string }>,
  submittedText: string,
  actions: {
    restore: (text: string) => void;
    clearDraft: (args: { conversationId: string; draft: string }) => Promise<{ id: string } | null>;
    remove: (id: string) => void;
  },
) {
  actions.restore(submittedText);
  const { id } = await creation;
  // Storage deletes only an empty draft with no messages or goal, in one transaction.
  if (await actions.clearDraft({ conversationId: id, draft: "" }) === null) actions.remove(id);
}
