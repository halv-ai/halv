import { createHash } from "node:crypto";

export function visualPort(root: string, env: NodeJS.ProcessEnv) {
  if (env.HALV_VISUAL_PORT !== undefined) return Number(env.HALV_VISUAL_PORT);
  if (env.CI) return 1420;
  return 20000 + (createHash("sha256").update(root).digest().readUInt32BE() % 28000);
}

export async function ownsVisualServer(url: string, root: string) {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
    const marker = createHash("sha256").update(root).digest("hex");
    return response.ok && response.headers.get("X-Halv-Worktree") === marker;
  } catch {
    return false;
  }
}
