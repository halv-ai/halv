export function createChatDispatch() {
  let phase: "preparing" | "stopped" | "running" | "settled" = "preparing";
  let release!: () => void;
  const stopped = new Promise<void>((resolve) => { release = resolve; });

  return {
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
