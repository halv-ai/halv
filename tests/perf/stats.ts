export function median(samples: readonly number[]): number {
  if (!samples.length) throw new Error("No samples for median");
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function p95(samples: readonly number[]): number {
  if (!samples.length) throw new Error("No samples for p95");
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}
