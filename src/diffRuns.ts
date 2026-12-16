export type DiffRun = {
  kind: "add" | "delete" | "hunk" | "meta" | "context";
  /** Lines of the same kind in a row, with no line break at the end. */
  text: string;
};

export type DiffCounts = { additions: number; deletions: number };

/**
 * The text of one file card as runs of lines with the same color. A long
 * conversation holds tens of thousands of diff lines, so the card gets one
 * element per run and not one per line.
 */
export function diffRuns(diff: string): DiffRun[] {
  const runs: DiffRun[] = [];
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    const kind = lineKind(line, inHunk);
    const last = runs[runs.length - 1];
    if (last?.kind === kind) last.text += `\n${line}`;
    else runs.push({ kind, text: line });
  }
  return runs;
}

// Before the first hunk, "---" and "+++" name the file. In a hunk they are
// changed lines that start with "--" or "++".
function lineKind(line: string, inHunk: boolean): DiffRun["kind"] {
  if (!inHunk) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "delete";
  if (line.startsWith("\\")) return "meta";
  return "context";
}

/**
 * The changed lines of one file card of a turn, or null when the card does not
 * hold them. Until version 1.3.1, Halv wrote a changed file as all its old
 * lines and then all its new lines, with no `diff --git` line. A count of that
 * card would show a small change as the whole file. Halv also omits the lines
 * of a large file.
 */
export function turnDiffCounts(
  diff: string,
  runs: readonly DiffRun[],
): DiffCounts | null {
  if (/^(Halv omitted |@@ -0,0 \+0,0 @@$)/m.test(diff)) return null;
  if (/^--- a\/.*\n\+\+\+ b\//.test(diff)) return null;
  return diffCounts(runs);
}

export function diffCounts(runs: readonly DiffRun[]): DiffCounts {
  const lines = (kind: DiffRun["kind"]) =>
    runs.reduce(
      (sum, run) => (run.kind === kind ? sum + run.text.split("\n").length : sum),
      0,
    );
  return { additions: lines("add"), deletions: lines("delete") };
}
