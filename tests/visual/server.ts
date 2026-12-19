import { createHash } from "node:crypto";

export function visualPort(root: string, env: NodeJS.ProcessEnv) {
  if (env.HALV_VISUAL_PORT !== undefined) return Number(env.HALV_VISUAL_PORT);
  if (env.CI) return 1420;
  return 20000 + (createHash("sha256").update(root).digest().readUInt32BE() % 28000);
}

/**
 * What answers on the visual port: nothing, this worktree's Vite, a Halv Vite
 * whose root is another path, or some other server.
 */
export type VisualServer = "free" | "ours" | "other-root" | "foreign";

export async function probeVisualServer(url: string, root: string): Promise<VisualServer> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    return "free";
  }
  const marker = response.headers.get("X-Halv-Worktree");
  if (marker === null || !response.ok) return "foreign";
  return marker === createHash("sha256").update(root).digest("hex") ? "ours" : "other-root";
}

/** Why the visual tests cannot use the port, and what to do; null when they can. */
export function visualServerHint(server: VisualServer, port: number, root: string): string | null {
  switch (server) {
    case "free":
    case "ours":
      return null;
    case "other-root":
      return (
        `Port ${port} has a Halv Vite server whose root is not ${root}: another worktree's, ` +
        `or one started with another --root or through a symlinked path. The visual tests reuse ` +
        `a server only when Vite runs from this worktree's root. Stop it, start Vite from ${root}, ` +
        `or pick another port with HALV_VISUAL_PORT=<port>.`
      );
    case "foreign":
      return (
        `Port ${port} is taken by a server that is not this worktree's Vite, so the visual tests ` +
        `cannot start theirs. Stop it, or pick another port with HALV_VISUAL_PORT=<port>.`
      );
  }
}
