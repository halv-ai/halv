// Checks feature-flags.json before the workflow
// .github/workflows/feature-flags.yml publishes it. The app reads it with
// the same rules (src/remoteFeatureFlags.ts). This check is stricter: each
// flag name must be in the registry, so a misspelled name cannot go out and
// turn nothing off.
//
// node --experimental-strip-types scripts/feature-flag-manifest.ts \
//   feature-flags.json [published.json]

import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { isFeatureFlagName } from "../src/featureFlags.ts";
import { parseRemoteManifest } from "../src/remoteFeatureFlags.ts";

export type ManifestCheck =
  | { readonly ok: true; readonly publish: boolean; readonly summary: string }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * `published` is the manifest that the release holds now, or null when the
 * release confirmed that there is none. The new manifest must have a higher
 * revision, because the app keeps the highest revision it saw. A published
 * file without a valid revision stops the publish. The same file again needs
 * no upload.
 */
export function checkManifest(text: string, published: string | null): ManifestCheck {
  const manifest = parseRemoteManifest(text);
  if (!manifest.ok) return { ok: false, problems: [manifest.reason] };

  const problems: string[] = [];
  const flags = (JSON.parse(text) as { flags: Record<string, boolean> }).flags;
  for (const name of Object.keys(flags)) {
    if (!isFeatureFlagName(name)) {
      problems.push(`${name} is not in FEATURE_FLAG_REGISTRY (src/featureFlags.ts)`);
    }
  }

  let publish = true;
  if (published !== null) {
    const current = parseRemoteManifest(published);
    if (!current.ok) {
      // Without the published revision, a lower one could replace it.
      problems.push(
        `the published manifest is not valid (${current.reason}), so its revision is unknown. ` +
          "Delete the asset from the feature-flags release by hand to publish again",
      );
    } else if (published.trim() === text.trim()) {
      publish = false;
    } else if (manifest.revision <= current.revision) {
      problems.push(
        `revision ${manifest.revision} must be higher than the published revision ${current.revision}`,
      );
    }
  }
  if (problems.length > 0) return { ok: false, problems };

  const off = manifest.off.length > 0 ? manifest.off.join(", ") : "no flag";
  return {
    ok: true,
    publish,
    summary: `revision ${manifest.revision} turns off ${off}`,
  };
}

function main(argv: readonly string[]) {
  const [file, publishedFile] = argv;
  if (!file) {
    console.error("usage: feature-flag-manifest.ts <feature-flags.json> [published.json]");
    return 2;
  }
  const published = publishedFile ? readFileSync(publishedFile, "utf8") : null;
  const result = checkManifest(readFileSync(file, "utf8"), published);
  if (!result.ok) {
    for (const problem of result.problems) console.error(`${file}: ${problem}`);
    return 1;
  }
  console.log(`${file}: ${result.summary}${result.publish ? "" : " (already published)"}`);
  if (process.env.GITHUB_OUTPUT) {
    // The workflow skips the upload when the release already holds this file.
    appendFileSync(process.env.GITHUB_OUTPUT, `publish=${String(result.publish)}\n`);
  }
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
