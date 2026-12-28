# Releasing Halv

Halv uses Tauri v2 updater artifacts hosted on GitHub Releases. From 1.0.2,
each release publishes to the Releases of `halv-ai/halv`. CI builds it from
the public code of this repository. The updater reads one endpoint:

```text
https://github.com/halv-ai/halv/releases/latest/download/latest.json
```

Halv 1.0.0 and older read `latest.json` from a legacy repository that is now
private, so they cannot find updates. Users of those versions must
download the current release from `halv-ai/halv` once.

## 1. Generate updater signing keys

Run this once on an operator machine:

```sh
pnpm tauri signer generate -w ~/.tauri/halv-updater.key
```

Create a GitHub Actions environment named `release` and store the private key there as `TAURI_SIGNING_PRIVATE_KEY`. If you set a password, store it as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

`src-tauri/tauri.conf.json` contains the public key of the official Halv releases in `plugins.updater.pubkey`.
Do not change that key for official releases.

A fork that publishes its own releases must do these steps:

1. Generate its own key pair with the command above.
2. Put the new public key in `plugins.updater.pubkey`.
3. Point `plugins.updater.endpoints` to the `latest.json` file of its own releases repository.
4. In `.github/workflows/build.yml`, change the `github.repository` and
   `github.actor_id` checks of the release jobs.

If the key and the endpoint do not match signed release assets, the app cannot install updates.

## 2. Protected release environment and secrets

Allow the `release` environment to deploy only from `main`. Move all release-signing secrets into that environment, then delete any repository- or organization-level copies. Public repositories support required reviewers on all plans: require a release operator. Prevent self-review only when a second release operator exists, because the operator who sends the dispatch cannot approve it then. The workflow's stable `github.actor_id` allowlist is a second, in-repository authorization check. Update that ID if the release operator account changes. Keep the workflow's third-party actions pinned to full commit SHAs.

Required for updater releases:

- `TAURI_SIGNING_PRIVATE_KEY`
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if the private key is encrypted

Required for the website refresh:

- `WEBSITE_REPO_TOKEN`, a fine-grained token with contents:write scoped only to
  the website repository. CI uses it only to send the `halv-release-published`
  dispatch.

Optional variable:

- `WEBSITE_REPOSITORY`, the repository that gets the website dispatch. The
  default is `pedr0v/halv-web`.

CI reads the Headroom fork from the public `halv-ai/headroom` repository and
needs no token for it. Delete the old `HEADROOM_REPO_TOKEN` secret.

Required for signed and notarized macOS artifacts:

- `APPLE_CERTIFICATE`
- `APPLE_CERTIFICATE_PASSWORD`
- `APPLE_SIGNING_IDENTITY`
- `APPLE_ID`
- `APPLE_PASSWORD`
- `APPLE_TEAM_ID`

Required secrets for Windows Artifact Signing:

- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TENANT_ID`

Required variables for Windows Artifact Signing:

- `AZURE_ARTIFACT_SIGNING_ENDPOINT`
- `AZURE_ARTIFACT_SIGNING_ACCOUNT`
- `AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE`

Create the account and public trust profile with
[Azure Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/quickstart).
Assign the service principal the `Artifact Signing Certificate Profile Signer`
role for the profile.

GitHub Actions provides `GITHUB_TOKEN`. The release jobs use it to create,
fill, and publish the release in `halv-ai/halv`. Each job gets only the
permissions that it needs:

| Job | `GITHUB_TOKEN` permissions | Secrets |
| --- | --- | --- |
| Validate release | contents: read | none |
| Authorize and prepare draft release | contents: write | none |
| Generate app SBOM | contents: read | none |
| Build | contents: write | Tauri, Apple, and Azure signing |
| Smoke-test signed macOS package | contents: read | none |
| Verify and publish release | contents: write, id-token: write, attestations: write | `WEBSITE_REPO_TOKEN` |

The SBOM tool (syft, through `anchore/sbom-action`) gets no token. The workflow
sets the `github-token` input of the action to an empty value. The tool runs
only in the app SBOM job, which can only read, and at the end of each build
job. A build job runs it after it uploaded its release files and removed the
Apple signing keychain. The jobs give the SBOMs to the publish job as workflow
artifacts.

Only `halv-ai/halv` runs the release jobs. A `release-halv` dispatch to another
repository, for example the private repository, runs only the tests.

## Local preflight before release

Enable the committed pre-push hook once per checkout, then run the fast gate
before pushing:

```sh
node scripts/setup-hooks.mjs
node scripts/preflight.mjs
```

Before dispatching a release, run the heavier macOS arm64 build/sign check and,
when configured, validate the local notarytool keychain credentials:

```sh
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Name (TEAMID1234)" \
HALV_PREFLIGHT_NOTARY_PROFILE=your-profile \
node scripts/preflight.mjs --release
```

On macOS arm64, the build/sign check fails when `APPLE_SIGNING_IDENTITY` is
empty. The release-only environmental checks are skipped when the login
keychain has no matching Developer ID certificate or named notary profile. Run this preflight before the
`release-halv` dispatch to catch local build, lint, signing, and credential
failures without consuming the three release jobs; macOS GitHub-hosted runners
consume credits at 10 times the base rate.

## Public export before release

The maintainer develops Halv in a private repository.
The private repository also holds the account server, the relay, and the phone app.
`scripts/export-public.mjs` copies the public part of one private commit into a
checkout of this repository. `scripts/public-export.json` controls the export:

- `exclude` lists the private paths.
- `overlayDir` holds files that only this repository gets, for example `.github/dependabot.yml`.
- `denyPaths`, `denyContent`, and `denyTokenHashes` stop the export when a private path,
  a secret, or a personal identifier would leak. `allowlist` lists the reviewed safe hits.
  The leak guard also decodes escaped text, for example `%2FUsers%2F<name>`, `\u002F`, or `&#x2F;`.
  It also stops when an exported file holds a value from `denyTokenHashes`.

`scripts/public-export.json` holds only the generic rules.
The private repository also has `scripts/public-export.private.json`.
That file holds the rules that name a private file or a person, for example the hashes for `denyTokenHashes`.
The script adds the lists of the private file to the lists of `scripts/public-export.json`.
The script never copies `scripts/public-export.private.json`.
`"requirePrivateConfig": true` stops the export when the private file is missing.
It also stops the export when the private file has an empty `exclude` or `denyTokenHashes` list.

The script reads only committed content through git. Uncommitted work never leaks.
It never pushes.

Do these steps in the private repository before each release:

0. Run `git -C ../oss pull --ff-only`.
1. Commit the release change.
2. Run `node scripts/export-public.mjs --dry-run`. Read the added, changed, and deleted paths.
   Read the commit message.
3. Make sure that each added path is public. The script refuses to add paths without `--accept-new`.
4. Run `node scripts/export-public.mjs --accept-new --commit`.
   The script commits in `../oss` with a `Source-Commit: <sha>` trailer.
   The commit message lists the subjects of the private commits since the last export.
   It lists only the commits that change an exported path.
   The script stops when the message names an `exclude` or `denyPaths` entry, for example `server/`.
   Then run again with `--omit-subjects` and `--message "<subject>"`.
5. Review the commit in `../oss`, then push it to `main` of `halv-ai/halv`.

The script runs `git fetch` in `../oss`. It stops when `../oss` is behind its upstream branch or has no upstream branch.
It also stops when the fetch does not finish in 60 seconds.
When `../oss` is behind, a dry run shows a warning and continues. `--offline` skips the fetch and the check.
The script reads the last exported commit from the newest `Source-Commit` trailer.
The first export after a manual sync needs `--since <private sha>`.
The script stops when this repository has commits after the last export, for example a merged pull request.
Apply those commits to the private repository first, then run again with `--allow-public-commits`.
`node scripts/export-public.mjs --check` exits with status 1 when this repository differs from the export.

## 3. Release flow

### Before the dispatch

Do these checks before each release:

1. Make sure that `halv-ai/headroom` has the Headroom commit of
   `scripts/headroom-runtime.lock.json`. Release CI cannot build a commit that
   is not there. This command must print the full commit SHA:

   ```sh
   gh api repos/halv-ai/headroom/commits/"$(jq -r .commit scripts/headroom-runtime.lock.json)" --jq .sha
   ```

2. Make sure that `halv-ai/halv` has the active tag ruleset for `v*`. See the
   end of this section. `gh api repos/halv-ai/halv/rulesets` must list a
   ruleset with `"target": "tag"`.
3. Make sure that the `release` environment of `halv-ai/halv` has the secrets
   of section 2 and no `HEADROOM_REPO_TOKEN`. To list them, run
   `gh secret list --env release -R halv-ai/halv`.
4. Make sure that the deployed website reads its release metadata from
   `halv-ai/halv` only.

### Steps

1. In the private repository, update the version in `package.json`,
   `src-tauri/tauri.conf.json`, and `src-tauri/Cargo.toml`. Commit the change.
2. Export the commit to `../oss` and push it to `main` of `halv-ai/halv`. See
   "Public export before release". Wait for the Test check of that commit in
   `halv-ai/halv` to pass.
3. As the release operator, create the protected tag in `../oss` at the
   exported `main` commit and push it to `halv-ai/halv`. The tag in the private
   repository has no effect, because the exported commit has a different SHA.
   A tag push does not run the signing workflow.

   ```sh
   git -C ../oss fetch origin
   git -C ../oss tag v1.0.2 origin/main
   git -C ../oss push origin v1.0.2
   ```

4. Make sure that the cache has the four frozen Headroom runtimes. Without one,
   the release still works, but it freezes the runtime again and is slower. Run
   the `Release caches` workflow after the last `main` commit of the release.
   GitHub needs a few seconds to list the new run. Until then, the list still
   shows the run before it, which can be green. So these commands wait for a
   new run id. If the first lookup or the dispatch fails, they stop there. Then
   run them again:

   ```sh
   last_run() {
     gh run list -R halv-ai/halv -w release-caches.yml -e workflow_dispatch \
       -L 1 --json databaseId --jq '.[0].databaseId'
   }
   before="$(last_run)" &&
     gh workflow run release-caches.yml -R halv-ai/halv --ref main &&
     until run="$(last_run)" && [ -n "$run" ] && [ "$run" != "$before" ]; do sleep 2; done &&
     gh run watch "$run" -R halv-ai/halv --exit-status
   ```

   A green run means that the cache has all four. The summary of the run gives
   each exact key and tells whether the run found or froze the runtime. When
   the Intel runtime is missing, the run takes about 30 minutes, plus the wait
   for a runner. If a runtime needs a fix that is not in its key, force a new
   freeze first. See "Force a new freeze" below.

   Then dispatch the trusted default-branch workflow with the matching tag:

   ```sh
   gh api --method POST repos/halv-ai/halv/dispatches --input - <<'JSON'
   {"event_type":"release-halv","client_payload":{"tag":"v1.0.2"}}
   JSON
   ```

5. Approve the pending `release` environment deployments. Each run asks three
   times: for the draft, for the builds, and for the publication. When the
   cache has no Intel runtime, it asks one more time, for `build-intel-macos`.
   This request comes after `freeze-intel-runtime`, 20 to 30 minutes after the
   request for the other builds. The macOS x64 build waits until you approve
   it. CI checks the stable release-operator account ID and tests the captured
   `main` commit. It verifies that all three source versions and the protected
   tag point to that exact SHA. Then it creates or safely reuses one draft
   release in `halv-ai/halv`. The draft, the builds, and the smoke test start
   without waiting for the Test job of the run, which runs at the same time.
   The publish job needs Test: when it fails, the release stays a draft.
6. GitHub Actions checks out the exact Headroom fork commit from the public
   `halv-ai/headroom` repository, as `scripts/headroom-runtime.lock.json`
   records it. It freezes the fork natively. Then it builds macOS arm64, macOS
   x64, Linux x64, and Windows x64 artifacts from the tagged Halv SHA.
   The `build-intel-macos` job builds the macOS x64 package on an arm64 runner.
   When the cache has no Intel runtime, `freeze-intel-runtime` freezes it on
   `macos-15-intel` first. Only the macOS x64 build waits for that job.
   The Linux build creates DEB, RPM, and AppImage packages.
7. Tauri signs updater artifacts with `TAURI_SIGNING_PRIVATE_KEY`. Do not pass
   Tauri's `--no-sign` flag to a release target: it disables updater signatures
   as well as platform signing.
8. Each build job uploads its installers, updater archives, and `.sig` files to
   the draft. It also uploads the two runtime file manifests of its target:
   `runtime-files-<target>.sha256.json` and
   `runtime-files-<target>.signed.sha256.json`. Then it makes
   `sbom-headroom-runtime-<target>.cdx.json` and keeps it as a workflow
   artifact. A macOS build job also keeps its signed DMG, updater archive,
   and `.sig` file as a workflow artifact for the smoke test.
9. The app SBOM job makes `sbom-halv-app.cdx.json`, the SBOM of the Rust
   crates and npm packages of the app. It keeps the file as a workflow
   artifact.
10. The smoke test job (`smoke-signed-macos`) tests the signed macOS packages
    of the run. See "Smoke test of the signed macOS package" below. The
    publish job needs each leg of this job. When a leg fails or GitHub skips
    it, GitHub skips the publish job: the release stays a draft, without
    `latest.json`, and CI does not change the website.
11. The publish job revalidates the protected tag. Then it does these steps on
    the draft:
    1. It makes `latest.json` from the release assets and the `.sig` files.
       Publication fails closed unless the manifest contains macOS arm64 and
       x64, Linux AppImage, DEB, RPM, and Windows x64 MSI updater targets.
    2. It downloads the five SBOMs, checks that each one is a CycloneDX file,
       and uploads them to the draft.
    3. It checks that each target uploaded its runtime manifests and that both
       DMG installers are present.
    4. It downloads each asset of the draft and writes `SHA256SUMS`.
    5. It checks that each macOS DMG and updater archive in `SHA256SUMS` has
       the sha256 that the smoke test recorded after a pass
       (`.github/scripts/check-smoke-tested.sh`). It stops when a file is
       different or a smoke leg has no record.
    6. It makes one build provenance attestation for the installers, the
       updater archives, the runtime manifests, the SBOMs, and `SHA256SUMS`.
    7. It publishes the release. It stops when an asset changed after it wrote
       `SHA256SUMS`.
    8. It makes sure that GitHub marks the release as the latest one. The
       updater reads `/releases/latest`. CI does not take the mark from a newer
       release.
    9. It downloads the published `latest.json` and checks that each URL in
       it names an asset of the published release.
12. Older releases stay public. CI does not change them.
13. CI dispatches `halv-release-published` to `WEBSITE_REPOSITORY`. The website
    refreshes its checked-in fallback metadata and Cloudflare redeploys it,
    while the live page also reads the newest complete release directly from
    GitHub for immediate version, size, filename, and direct-installer links.
14. Clients check the GitHub Releases `latest.json`, download the matching signed artifact, install it, and relaunch.

### Smoke test of the signed macOS package

The `smoke-signed-macos` job runs `scripts/smoke-signed-macos.mjs` (through
`.github/scripts/smoke-signed-macos-leg.sh`) on a GitHub macOS runner of each
architecture: `macos-15` for arm64 and `macos-15-intel` for x64. It has five
legs: two new profiles and one update on arm64, and one new profile and one
update on x64. It gets no secrets and no environment, and its token can only
read.

A new-profile leg does what a user does with the DMG of this run:

1. It gives the DMG the quarantine attribute, mounts it, and copies the app to
   `/Applications` with Finder. Gatekeeper stays on.
2. It checks the app with `codesign --verify --deep --strict`,
   `spctl -a -vv -t exec` (must accept a Notarized Developer ID app), and
   `xcrun stapler validate`. The signature must be a Developer ID
   Application of team `5M27ARB5C9`.
3. It opens the app with `open` and a new `HOME` in `$RUNNER_TEMP`, answers
   the Gatekeeper prompt, declines the usage events, chooses the first task,
   and makes the first agent Send. A test CLI
   (`scripts/smoke-signed-macos/fake-claude.sh`, no network) takes the place
   of Claude Code: it runs the SessionStart hook that Halv configures and
   records the hook and the prompt.

The leg passes only when all of these are true:

- The hook ran and the prompt arrived at the test CLI.
- The same app process is alive 20 s or more after the hook.
- There is no new crash report (`.ips`) of Halv or its helpers.
- `log show` has no `revoked access` line of the kernel or syspolicyd about
  the profile files.
- The window does not show "Halv could not open this window".
- The app version in `Info.plist` is the version of the tag.

An update leg makes a profile with the DMG of the latest published release
(sha256 checked against its `SHA256SUMS`), with one first Send. Then it
replaces the app with the bundle of the updater archive of this run (the file
that the updater installs, its `.sig` checked with the public key of
`tauri.conf.json`), opens it on the same profile, and checks the new version,
the earlier conversation, and one Send under the same rules. The leg fails
when the stable release cannot be downloaded, its tag is not `vX.Y.Z`, or its
DMG does not match its `SHA256SUMS`. What the stable version does on the
runner is recorded and never fails the leg, so a broken stable release cannot
block the release that fixes it:

- When the stable version did not give its prompt to an agent session (it
  crashed, or the prompt did not arrive), the earlier conversation is not
  checked. The report has `historyPresent: null` and the note "history not
  checked: the stable version did not create an agent session". When the
  stable version made the session, the updated app must reopen it, or the leg
  fails with `history-missing`.
- A crash report that names the stable version is recorded and does not
  count for the updated app.
- On the updater bundle, `xcrun stapler validate` is recorded and does not
  fail the leg: the updater installs the bundle without quarantine, so it
  needs no stapled ticket. `codesign`, the team, and `spctl` still fail it.

During the test, `/etc/hosts` points the production hosts of Halv and the
GitHub release download hosts to `0.0.0.0`, and the usage events are
declined. The app gets no test flag: only `HOME`, `TMPDIR`, and `PATH`
change. On a failure, the job fails with the reason and keeps the report
(crash reports, the `log show` excerpt, the test CLI log, and screen
captures) as a workflow artifact.

The job does not cover these:

- The first-Send crash of 1.0.4 (SIGBUS in SQLite after Gatekeeper revoked
  access to the profile files). The official 1.0.4 DMG passed this test in 7
  tries on the GitHub images (macOS 15.8.2, 26.7.2, and 27.0.1): 5 in the
  pilot, and 2 more with the app out of App Translocation. The crash occurred
  on a Mac with macOS 27.2. So this job does not replace the test of the
  signed draft on a real Mac before the publication.
- Windows and Linux packages.
- The real updater: the app cannot download `latest.json` of a release that
  is not published. The update legs install the updater archive directly.

The `Package smoke` workflow (`.github/workflows/package-smoke.yml`) tests
published packages. On pull requests that change the smoke test, it checks
that a dependent job runs after a passing smoke and is skipped after a
skipped smoke. The negative control gives the real smoke a wrong expected
version. The job passes only when the smoke fails and its report names
`version-mismatch` as the only failure.

A manual run (`workflow_dispatch`) also checks that a dependent job is
skipped after a failed smoke. The negative job stays red in this mode.
Dispatch from a separate branch with a different commit SHA, not the head
of a pull request. `tests/smokeSignedMacos.test.ts` covers the PR check with
test reports.

If GitHub cancels a smoke leg because no runner took it ("The job was not
acquired by Runner"), re-run only the failed jobs of the run
(`gh run rerun <run-id> --failed`). The release stays a draft until then.

If the Intel macOS build fails with "PyInstaller cannot cross-freeze", its
runtime left the cache after the run found it. Re-run all jobs
(`gh run rerun <run-id>`), not only the failed ones. A re-run of the failed jobs
keeps the old result of `validate-release` and does not freeze the runtime
again, so the build fails again. A re-run of all jobs asks for each approval
again.

If the publish job fails after publication, for example because GitHub did not
mark the release as the latest one, fix the cause and re-run the failed job.
For a published release, the job checks the latest mark and the published
`latest.json`, and sends the website dispatch again. If the job
fails before publication, a re-run replaces `latest.json`, the SBOMs, and
`SHA256SUMS` on the draft. The SBOM workflow artifacts stay for 30 days. After
that time, a re-run of only the publish job fails. Then re-run all jobs.

Create an active tag ruleset for `v*` that lets only release operators create tags and prevents everyone from updating or deleting them; do not grant the generic GitHub Actions app a bypass. The workflow never creates tags and no longer runs from tag-push content; `repository_dispatch` always uses the workflow on the default branch.
Because the ruleset blocks a move of the tag, a fix that needs a new `main`
commit after you pushed the tag needs a new patch version.

If updater signing secrets are missing, the build fails, the release stays a draft, and CI does not publish `latest.json`.

## Verify a release

Each release in `halv-ai/halv` has these verification assets:

- `SHA256SUMS`: the SHA-256 of each other asset, in `sha256sum` format. CI
  writes it from the assets that it downloads from the draft after all
  uploads.
- `runtime-files-<target>.sha256.json` and
  `runtime-files-<target>.signed.sha256.json` for each of the four targets.
  `REPRODUCING.md` tells how to compare a rebuild with them.
- `sbom-halv-app.cdx.json`: a CycloneDX SBOM of the Rust crates and npm
  packages of the app.
- `sbom-headroom-runtime-<target>.cdx.json`: a CycloneDX SBOM of the staged
  Headroom runtime of each target.
- A GitHub build provenance attestation for the installers, the updater
  archives, the runtime manifests, the SBOMs, and `SHA256SUMS`.

To check a release, do these steps:

1. Download the assets. To get only some files, add `-p <pattern>` for each
   file and `-p SHA256SUMS`:

   ```sh
   gh release download v1.0.2 -R halv-ai/halv -D halv-v1.0.2
   cd halv-v1.0.2
   ```

2. Check each file against `SHA256SUMS`. On macOS, use `shasum -a 256` instead
   of `sha256sum`. `--ignore-missing` skips the files that you did not
   download:

   ```sh
   sha256sum --ignore-missing -c SHA256SUMS
   ```

3. Check the attestation of `SHA256SUMS` and of each file that you use:

   ```sh
   gh attestation verify SHA256SUMS -R halv-ai/halv \
     --signer-workflow halv-ai/halv/.github/workflows/build.yml
   gh attestation verify Halv_1.0.2_aarch64.dmg -R halv-ai/halv \
     --signer-workflow halv-ai/halv/.github/workflows/build.yml
   ```

The `.sig` files and `latest.json` have no attestation of their own.
`SHA256SUMS` lists them, and `SHA256SUMS` has an attestation.

### What the runtime manifests describe

The runtime manifests describe the Headroom runtime folder of the build job:

- `runtime-files-<target>.sha256.json` describes the runtime before code
  signing.
- `runtime-files-<target>.signed.sha256.json` describes the runtime after
  code signing. `scripts/sign-headroom-runtime.mjs` writes it before Tauri
  bundles the runtime. On macOS with the signing secrets, this script signs
  each Mach-O file. On Linux, on Windows, and in an unsigned macOS build, it
  signs nothing and writes `"signing": "none"`.

On macOS, Tauri signs the app bundle, and the runtime files keep their bytes.
On Linux, Tauri does not sign the runtime files.

On Windows with Windows Artifact Signing on, Tauri signs each unsigned `.exe`
and `.dll` file of the runtime folder in place while it builds the MSI. Then
the build step "Write the signed Windows runtime manifest after Tauri signing"
writes `runtime-files-x86_64-pc-windows-msvc.signed.sha256.json` again from
the runtime folder, with `"signing": "authenticode"`. The step shows a warning
when Tauri changed other files. The copy of `runtime-files.signed.sha256.json`
inside the MSI is from before the build and keeps `"signing": "none"`. Without
Windows Artifact Signing, Tauri does not sign the runtime files.

Known Linux packaging differences:

- DEB and RPM: Tauri copies the files that runtime symbolic links point to.
  The copy has the target's bytes, but the manifest records the link text.
  In v1.0.5 and v1.0.6 this affected three NumPy library links in `_internal`.
- AppImage: the same three links become files. The AppImage tool also rewrites
  ELF library search paths under `usr/lib`. In both releases this affected 230
  runtime entries, including the three copies.

The build step "Compare bundled Headroom runtimes with the release manifest"
extracts each bundle and compares its runtime with the signed manifest. It
reports these transformations as content differences. It does not normalize
these Linux changes. Read the log to check for missing files, unexpected
files, or other changes. This step writes a report and does not stop the
release. It is separate from the release asset checksum and attestation checks.

## 4. macOS signing and notarization

Both macOS release builds stop if any required Apple secret is missing.
Export a Developer ID Application certificate as a password-protected `.p12`.
Set `APPLE_CERTIFICATE` to the base64-encoded file.
Set its password and the matching signing identity.
Use the Apple ID, app-specific password, and team ID for notarization.
Local development builds do not use this release gate.

### Order for each macOS release build

1. Sign the nested Headroom code. Tauri then signs the `.app` with Developer ID,
   notarizes it, and staples its ticket. The app also ships in the updater archive.
2. Tauri puts the stapled app in the DMG and signs the DMG with Developer ID.
3. The macOS `tauriScript` in `build.yml` submits that signed DMG with
   `notarytool`. It requires `Accepted` before it staples the DMG ticket.
   The app ticket alone does not cover the outer container. If the connection
   to Apple drops, the script sends the upload again, or waits again for the
   same submission ID, up to three times each, 30 seconds apart. One 30-minute
   limit starts before the first upload and bounds every upload, wait and
   pause. An upload that exits nonzero fails even if it printed an ID, and the
   ID must be a UUID. The script staples only after a wait that exits zero with
   `Accepted` for that same ID. A finished `Invalid` or `Rejected` submission
   is not retried. The log gets only the submission ID, its status and a fixed
   description of an error, never notarytool's own output. Without the
   retries, `tauri-action` would rebuild and renotarize the whole app.
4. The script checks the finished DMG and the app inside it separately. It
   mounts the image read-only and does not start the app. Each check must pass.
   If the detach fails, the script retries twice, then forces detach on its own
   mount point. If that fails, the build fails.

   | Check | Finished DMG | `Halv.app` in the DMG |
   | --- | --- | --- |
   | Integrity and signature | `hdiutil verify`, `codesign --verify --strict` | `codesign --verify --deep --strict` |
   | Ticket | `xcrun stapler validate` | `xcrun stapler validate` |
   | Gatekeeper | `spctl -a -t open` and `spctl -a -t install`, both with `--context context:primary-signature` | `spctl -a -t execute` |
   | Distribution | Not applicable; use the disk image checks above | `syspolicy_check distribution` |

   `syspolicy_check distribution` is an app check. On macOS 15 it can report
   an internal XProtect error on a valid stapled DMG. The DMG must still pass
   its signature, ticket, and Gatekeeper checks.

5. After the script succeeds, `tauri-action` collects and uploads the final
   files to the draft. Do not sign or rebuild the DMG after stapling. The
   release checksums describe the uploaded bytes. The updater archive and its
   Tauri signature do not change in the DMG step.

If `notarytool` returns a JSON object, the build logs only its submission ID and
status, even if the command fails. If there is an ID, use it to retrieve the
Apple `notarytool log`. A successful mount is not a check for a DMG ticket.
These checks do not replace the functional smoke test or signed-draft QA.
For signed-draft QA, record the asset ID, size, and SHA-256 of each DMG before
checking the container and its app. Check first launch from a quarantined copy
as a separate test.

## 5. Windows signing

The Windows release uses Azure Artifact Signing through Tauri's custom sign command.
The workflow verifies the pinned signing client before it runs.
CI rejects the release unless both `halv.exe` and the MSI have valid signatures.
CI also requires a trusted RFC 3161 timestamp on each signature.

This Azure flow avoids the legacy PFX setup.
Tauri limits that setup to OV certificates issued before June 1, 2023.
See the [Tauri Windows signing guide](https://v2.tauri.app/distribute/sign/windows/)
for the certificate limitation and SmartScreen behavior.

## 6. Frozen Headroom fork

Halv does not install `headroom-ai` from PyPI on customer devices. Each release
checks out the public fork `halv-ai/headroom` at the full Git SHA in
`scripts/headroom-runtime.lock.json`, verifies its `pyproject.toml` version and
`uv.lock` SHA-256, and creates a PyInstaller onedir runtime on the native target.
The complete directory is bundled as a Tauri resource, including Python,
compiled extensions, models shipped by dependencies, licenses, and immutable
build metadata. The runtime reports both the fork version and short Git SHA via
`--version` and `/stats`.

Release CI caches the verified unsigned runtime separately for each native
platform and target. The exact cache key covers the immutable runtime lock and
the builder, staging helper, entry point, and PyInstaller spec; there is no
partial-key fallback. A restored runtime is still smoke-tested and verified
before packaging, then signed and notarized fresh so signing material is never
stored in the cache. Changing any frozen-runtime input creates a new cache.
The key of the Intel macOS runtime names `macos-15-intel`, the runner that
freezes it. The arm64 build runner restores that entry and smoke-tests it with
Rosetta. Before the DMG goes to Apple and the files go to the draft,
`.github/scripts/check-macos-architecture.sh` checks the architecture of each
binary in both macOS packages.

The `Release caches` workflow (`.github/workflows/release-caches.yml`) keeps the
four runtimes in the cache of `main`. GitHub removes an entry after 7 days
without access, and removes the least recently used entries when the repository
has more than 10 GB. The workflow runs each day, when a runtime input changes
on `main`, and when you start it. It looks up each runtime, which counts as an
access, and freezes, smoke-tests, and saves only the missing ones with
`.github/workflows/freeze-runtime.yml`. It has no secrets and signs nothing.
It runs only on `main`, because a release restores what it saves. Before that,
and after each Build run on `main`, it deletes the old entries of the Rust
caches in `.github/ci/prune-caches.mjs` and shows the space in use. Only that
job can delete caches, and it keeps the newest entry of each one.

The same daily run renews the Rust dependencies that the last release compiled.
It only looks them up: it never compiles, and it uses no macOS runner. When
there is no entry to renew, the job is green and its summary says so.

### Force a new freeze

The daily run renews each runtime, so a runtime whose key does not change never
expires. The key has only the files listed above. It does not have the Rust
`stable` toolchain, the system packages of the runner, or the runner image.
Force a new freeze when a runtime must get a fix from one of them, such as a
security fix in the Rust standard library or in a system library. A change of
the fork, of Python, of uv, or of the builder already changes the key.

Do not do this during a release: its Intel build needs the entry that the run
found at the start.

1. Find the exact keys, then delete the entry of each runtime that needs the
   fix:

   ```sh
   gh cache list -R halv-ai/halv --ref refs/heads/main --key headroom-runtime-v1-
   gh cache delete <key> -R halv-ai/halv --ref refs/heads/main
   ```

2. Run the `Release caches` workflow and wait for it, with the commands of
   step 4 of the release. The summary must say "Missing, so this run freezes it"
   for each deleted key. "In the cache" means that the entry was not deleted.

Release builds also keep compiled Rust dependencies per target, for the app and
the supervisor. Only release runs save these entries, on the default branch, so
pull requests cannot write what a signed build restores. The last step of each
build job, `.github/scripts/prune-release-rust-cache.sh`, leaves only the
`build`, `.fingerprint` and `deps` outputs of other crates in both target trees.
It fails the job if a bundle, a Halv binary or an updater file is still there,
and rust-cache saves only after a successful job. So the Halv crates and the
supervisor are compiled again in every release, and the bundles are signed and
notarized fresh.

To update the fork coupled to Halv:

1. Push the intended Headroom commit to `halv-ai/headroom`; release CI cannot
   build a local-only commit.
2. Update the commit, versions, and `uv.lock` digest in
   `scripts/headroom-runtime.lock.json`.
3. Update the matching immutable checkout `ref` in `.github/workflows/build.yml`
   and `.github/workflows/freeze-runtime.yml`.
4. Run `pnpm test:headroom-runtime`. For a local native freeze, run:

   ```sh
   pnpm build:headroom-runtime -- --source /path/to/headroom
   pnpm verify:headroom-runtime
   ```

For signed macOS releases, Halv signs every Mach-O file in the frozen onedir
tree before Tauri seals the app bundle, then CI verifies the finished `.app`
recursively with `codesign --deep --strict`.

## 7. Release QA checklist

Do these manual checks on the release installers before you publish them.

### Download link (`halv://`)

The site opens `halv://welcome?d=<download_id>` after a download starts
(ADR 0021). Test the link on macOS, Windows (in the VM), and Linux.

Halv has no screen that shows the download id. Use these two checks:

- The file `attribution.json` in the app data directory holds the id that
  Halv accepted. Halv deletes this file after the server accepts `first_open`.
- The `download_id` column of the newest `first_open` row in the
  `journey_events` table on the server holds the id that Halv sent.

The app data directory is:

- macOS: `~/Library/Application Support/ai.halv.app`
- Windows: `%APPDATA%\ai.halv.app`
- Linux: `~/.local/share/ai.halv.app`

To open a link, use the command for the system:

- macOS: `open "<link>"`
- Windows: `start "" "<link>"`
- Linux: `xdg-open "<link>"`

#### Prepare the machine

1. Use a machine where no Halv dev build ran. A dev build on Windows or Linux
   registers `halv://` only when `HALV_REGISTER_LINK=1` is set. An older dev
   build always registered it, and its entry wins over the installed release app.
   To remove such an entry:
   - Windows: delete the registry key `HKCU\Software\Classes\halv`.
   - Linux: delete `~/.local/share/applications/halv-handler.desktop`. Delete
     the `x-scheme-handler/halv` line in `~/.config/mimeapps.list`.
2. Install Halv from the release installer. On Linux, test the AppImage and
   one of the DEB or RPM packages.
3. On Linux DEB and RPM, run
   `grep -E '^(Exec|MimeType)=' /usr/share/applications/Halv.desktop`.
   Make sure that `Exec` ends with `%u` and that `MimeType` has
   `x-scheme-handler/halv`. Without `%u`, the launcher starts Halv without
   the link.

#### Test A: link before the first open

Do this test on macOS, Windows, and the Linux DEB and RPM packages. An
AppImage registers the scheme only when it starts, so skip this test for it.

1. Quit Halv. Delete the app data directory.
2. Open `halv://welcome?d=bad.id`. Make sure that Halv shows no error and
   that `attribution.json` does not exist. Quit Halv.
3. Open `halv://welcome?d=test_123`. Make sure that Halv starts and that
   `attribution.json` holds `test_123`.
4. Set usage events to on. Make sure that the newest `first_open` row on the
   server has `download_id` with the value `test_123`.

#### Test B: link while Halv runs

Do this test on all systems. For the Linux AppImage, start the file once and
quit it first, so that it registers the scheme.

1. Quit Halv. Delete the app data directory. Start Halv. Do not set usage
   events to on.
2. Close the main window, so that Halv runs only in the tray.
3. Open `halv://welcome?d=bad.id`. Make sure that Halv shows no error and
   that `attribution.json` does not exist.
4. Open `halv://welcome?d=test_123`. Make sure that `attribution.json` holds
   `test_123`. On Windows and Linux, also make sure that the main window comes
   back and that no second Halv process starts.
5. Set usage events to on. Make sure that the newest `first_open` row on the
   server has `download_id` with the value `test_123`.

### Analytics v2 (ADR 0022)

Check that Halv sends the data in the "What is sent" list and no other
data. Do these checks on the release installer. Use a machine that has no
Halv dev build.

Test A runs across a UTC midnight. Do Tests B, C, and D on a second
machine, or after Test A.

#### Prepare traffic capture

Halv trusts only its own list of root certificates. A proxy certificate in
the system store has no effect, so `mitmproxy` cannot read the traffic of
Halv. The server log holds only the method and the path of a request. Use a
reverse proxy on loopback instead:

1. Quit Halv. Delete the app data directory.
2. Start the recorder:
   `mitmdump --mode reverse:https://api.halv.ai -p 8787 -w capture.flows`
3. Start Halv from a terminal with `HALV_API_URL=http://127.0.0.1:8787`.
   A release build reads this variable and accepts HTTP on loopback. On
   Windows, run `set HALV_API_URL=http://127.0.0.1:8787` in `cmd` first.
   Start Halv this way each time in this section, and before you sign in.
   A saved session keeps its own server URL, and Halv then skips the
   recorder.
4. Read the capture with `mitmdump -nr capture.flows --flow-detail 4`. Look
   only at the requests to `/v1/analytics/`. The recorder also sees the
   other requests to the account service.

The `journey_events` table on the server gives a second view of the same
data. Its `props` column holds the version 2 fields, `locale`, and
`consent_version` of each event.

#### Test A: list and traffic

The savings meter counts local days. The summary counts UTC days. Set the
time zone of the machine to UTC, so that both use the same day.

1. Start Halv as in step 3 of the capture preparation. Answer "Yes" to the
   usage events question.
2. Use Halv on this UTC day. Call it day D. Use at least one agent session,
   so that the savings meter shows a value for day D.
3. Compare the traffic with the "What is sent" list in Settings, Privacy.
   Make sure each event, field, and value in the traffic is in the list.
4. Keep the recorder running past UTC midnight. Then restart Halv, or wait
   up to 6 h. Halv can summarize day D only after day D ends.
5. Make sure the traffic has `usage_summarized` with `day` D. Make sure
   `tokens_saved` and `usd_saved` have at most 2 significant digits.
6. Compare `usd_saved` with the savings meter for day D only. Use the daily
   chart in the savings panel. Do not use the all-time value, because it
   also counts later days. A rounding difference of 5 percent is normal.
7. Make sure no connection from Halv goes to a PostHog host. Use a
   network monitor that lists host names, for example Little Snitch. In
   this test, Halv sends analytics to the recorder on loopback. The
   recorder sends them on to `api.halv.ai`.

#### Test B: version 1 install

1. Quit Halv. Delete the app data directory. Do this before you install
   the previous release.
2. Install the previous release. Answer "Yes" to the usage events question.
   Quit Halv.
3. Start the release candidate over the previous release. Do not answer
   the notice.
4. Use Halv. Make sure the traffic has no version 2 event:
   `usage_summarized`, `crash_detected`, `proxy_failed`, `app_updated`,
   `update_failed`.
5. Make sure the traffic has no `locale`, no `consent_version` 2, no
   `agent_kind`, no `auth_method`, and no `surface`.
6. Answer "No" to the notice. Make sure the traffic stays the same as in
   steps 4 and 5.

#### Test C: notice shows until you answer

1. Repeat steps 1 to 3 of Test B.
2. Make sure the banner "Halv now also sends a daily usage summary" shows.
   Make sure it does not block work. The banner does not show on the
   welcome screen, in the first-run card, or in the prepared first task.
   Finish these first.
3. Quit Halv without an answer. Start Halv. Make sure the banner shows
   again.
4. Answer "Yes". Quit Halv. Start Halv. Make sure the banner does not show
   again.
5. Trigger an event that this install did not send yet. A batch goes out
   only when Halv has a new event. Look at the capture for the events that
   Halv already sent. The Halv Cloud pitch card waits for the banner. If it
   did not show before, it shows right after "Yes", and Halv sends
   `trial_prompted` with `surface` `pitch`. Or keep the capture running to
   the next UTC day, and look at the `active_day` batch.
6. Make sure the new batch has `consent_version` 2 and `locale`.

#### Test D: no consent, no traffic

1. Quit Halv. Delete the app data directory.
2. Start Halv. Do not answer the usage events question.
3. Connect an agent account. Run one task. Quit Halv. Start Halv.
4. Make sure the capture has no request to `/v1/analytics/`.
5. In Settings, Privacy, set usage events to off. Do step 3 again. Make
   sure the capture still has no request to `/v1/analytics/`.
