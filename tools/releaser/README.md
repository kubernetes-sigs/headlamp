# Headlamp Releaser

A CLI tool for managing Headlamp releases. It automates version bumping, tagging, publishing, and CI build management.

## Prerequisites

- **Node.js** >= 20.11.1
- **npm** >= 10.0.0
- **Git** with push access and a GPG or SSH [signing key registered on GitHub](https://docs.github.com/en/authentication/managing-commit-signature-verification)
- **Cosign v3** on `PATH` for `releaser publish` and checking published releases (see [Verifying Releases](../../docs/installation/verify-releases.md))
- **GitHub access**: sign in once with `gh auth login --hostname github.com`.
  The CLI uses `GITHUB_TOKEN` or `GH_TOKEN` when set (in that order),
  otherwise it uses the active GitHub CLI account. GitHub Actions jobs
  require an explicit token. Git pushes use your configured Git credentials.

## Setup

```bash
cd tools/releaser
npm install
npm run build
```

This compiles the TypeScript source into the `dist/` directory. To make the `releaser` command available, link the package:

```bash
npm link
```

You can then run the tool as:

```bash
releaser [--repo owner/name] <command>
```

The default is `kubernetes-sigs/headlamp`. For a [practice release on a
fork](#practice-release-on-a-fork), select the fork explicitly. With
`--repo owner/name`, `prepare` and `publish` automatically use the one
Git remote whose fetch and push URLs all point to that repository. If
several match, choose one with `--remote <name>`. If none match, the
command stops. `--force` never bypasses these checks.

`--remote` alone does **not** change the GitHub repository. If
`GITHUB_REPOSITORY` is set, the releaser uses it and rejects a conflicting
`--repo`. Actions set it to the repository running the workflow.

## Typical Release Workflow

Before rollout, check [existing non-app release titles](../../docs/development/release-guide.md#2-set-up-the-releaser)
for legacy desktop compatibility. The selected repository must have an active,
dispatchable `publish-release.yml` on `main`, including for upstream releases.

From a clean checkout of the intended base commit, use `prepare` to
create the release branch, commit the version bump, push it and build
the desktop apps. It creates the draft and uploads successful builds as
they finish. It checks the complete set of files after the last upload
and **leaves the release as a draft**.

```bash
# 1. Create hl-rc-0.42.0, commit the app and chart versions and push the branch.
#    Create the draft, build Windows, macOS and Linux, and upload each
#    platform as it finishes, signing the updated checksums each time.
releaser prepare 0.42.0 --repo kubernetes-sigs/headlamp

# 2. Review the draft notes, download and test its apps, and check the files.
releaser check 0.42.0

# 3. From hl-rc-0.42.0, sign the tested commit's tag, verify it on GitHub and publish.
releaser publish 0.42.0 --repo kubernetes-sigs/headlamp

# 4. Wait for "Publish container" to succeed, then verify the published release.
releaser check 0.42.0

# 5. For a stable feature release, open a PR to merge hl-rc-0.42.0 into main.
gh pr create --repo kubernetes-sigs/headlamp --base main --head hl-rc-0.42.0
```

The stable PR brings the version bump into `main`: `app/package.json`,
`app/package-lock.json`, both `version` and `appVersion` in `charts/headlamp/Chart.yaml`,
and the regenerated Helm test templates. The frontend reads the app version;
do not bump `frontend/package.json`. A chart-only automation PR does not
replace the stable app version PR. Keep the published tag on the tested
commit, not on the later merge commit.

For a maintenance release on an older line, do not downgrade `main`.
Before `prepare`, backport `.github/workflows/container-publish.yml`,
`.github/actions/setup-releaser/` and `tools/releaser/` together from the
same reviewed `main` revision as the CLI, including the build configuration,
lockfile and TypeScript workflow helpers. Updating only `main` or the local
CLI is not enough: GitHub runs the tagged commit's workflow immediately on
push, and older versions also push GHCR `latest` before publication.

Maintenance branches also need the [desktop provenance changes](https://github.com/kubernetes-sigs/headlamp/commit/97e0d819c86afdbc26a55c6b487ea3871bc2604b)
in `.github/workflows/app-artifacts-linux.yml`, `app-artifacts-mac.yml`
and `app-artifacts-win.yml`. Before the first build, `prepare` checks all
three definitions at the exact release commit for attestation generation
and `.intoto.jsonl` artifact upload. `ci app --build` checks the selected
platforms. This does not replace signature verification during upload.

**Build and publish docker extension** runs after the signed image build
and after stable publication. Both triggers share a queue. The workflow
builds from the verified commit, signs the Docker Hub digest with the app
tag, commit and image digest, and only then assigns a version and `latest`.
If both events arrive after publication, the second verifies the existing
version instead of rebuilding it. Rerun from `main` to repair a missing
`latest` or update PR. An existing version without the matching signature
is a conflict: inspect it rather than overwriting or re-signing it.

**Release Charts** waits for both the signed image and a published stable
GitHub release matching the chart's `appVersion`. The queued publisher and
the image build each trigger a recheck, whichever finishes last.
The workflow packages the chart with Helm, verifies its GPG signature,
signs it with Cosign and requests a GitHub build attestation. The uploader
checks both Sigstore bundles and all four GitHub asset digests before
publishing the draft without changing GitHub Latest.

If interrupted, rerun **Release Charts** on the same commit. The uploader
can restage its own incomplete draft, but refuses an unrelated draft.
After publication the workflow reuses the public archive and `.prov`
instead of rebuilding them. It checks the downloaded signatures before
delivering the package to Pages and GHCR. A missing public archive or
`.prov` requires recovering the original signed files.

If GitHub policy prevents **PR to update Charts** from opening a pull
request, the workflow keeps the pushed branch. Follow the compare link
in the job summary to open the PR manually.

## Prerelease Workflow

Use `MAJOR.MINOR.PATCH-stage.number` for prereleases, with `alpha`,
`beta` or `rc` as the stage:

- `0.47.0-alpha.1`
- `0.47.0-beta.1`
- `0.47.0-rc.1`

Pass the version directly to `releaser`. For example, the first release
candidate for `0.47.0` is `0.47.0-rc.1`. The tool adds the `v` prefix
when creating the Git tag `v0.47.0-rc.1`.

```bash
# Create and push hl-rc-0.47.0-rc.1, build the apps and populate the prerelease draft.
releaser prepare 0.47.0-rc.1 --repo kubernetes-sigs/headlamp

# Review the notes and test the draft downloads before tagging.
releaser check 0.47.0-rc.1

# Publish from the tested release branch. Do not merge it into main.
releaser publish 0.47.0-rc.1 --repo kubernetes-sigs/headlamp

# Wait for the "Publish container" workflow triggered by the tag to succeed.
releaser check 0.47.0-rc.1
```

The same process works for `0.47.0-alpha.1` and `0.47.0-beta.1`. After the
image build succeeds, use the versioned `docker pull` command in the
release notes. The [package page](https://github.com/orgs/headlamp-k8s/packages/container/package/headlamp)
can show a signature artifact instead of the release image. Prerelease
drafts omit Flathub because that channel provides the stable version.
Before building a release image, **Publish container** checks that the
tagged commit's `app/package.json` version matches the tag without its `v`
prefix. If they differ, the job stops before pushing or signing an image.
`releaser check` verifies that image after publication, but it skips
stable-only Homebrew, winget, Chocolatey, Flatpak, Helm chart, Docker extension,
and Minikube updates. A prerelease does not advance the container's `latest`
tag or overwrite another versioned image, even on manual dispatch.
Stable builds also push the versioned image first. The Docker extension
workflow promotes its signed digest to GHCR `latest` only when the same
version is GitHub's published Latest release. Both publication and build
completion recheck those conditions. Unpublished tags do not select or
block a stable release.
Manual container builds do not push by default. A manual stable build may
push non-release aliases only. To rebuild a signed canonical image, rerun
the original tag-triggered workflow rather than dispatching a manual build.
MSI installers are not uploaded for prereleases because Windows Installer
uses a numeric-only `ProductVersion` and cannot represent their ordering;
Windows NSIS installers remain available. The final stable release uses the
normal version `0.47.0` and follows the standard workflow.

**After an alpha, beta or RC:** do not open a PR to merge the prerelease
branch into `main`, either before or after publication. Keep the tag. If you
fixed a bug on `hl-rc-0.47.0-rc.1`, open a separate PR for just that fix,
without the prerelease version bump. Leave the RC versions of the app
manifest, lockfile, chart and test templates on the RC branch.

**For the final 0.47.0 release:** once those fixes have merged, follow the
[typical release workflow](#typical-release-workflow) from up-to-date `main`.
`prepare` creates the new `hl-rc-0.47.0` branch. That is the branch to
merge by PR after publishing.

## Practice release on a fork

Use a separate clone of your public fork. Install this revision on the
fork's `main` and build the CLI from it **before creating the release
branch**. A PR branch alone is not enough: draft creation, upload and
publication run on `main`, while the desktop workflows run on the release
branch. Enable Actions on the fork. The CLI checks for an active
`publish-release.yml` before requesting a practice build or release.

For fork-only access, set `GITHUB_TOKEN` to a token restricted to the fork
with read/write access to Actions and Contents. The active `gh` account
may have broader access. Check that one Git remote fetches and pushes only to the fork. Use a
fresh practice version and the repository's exact spelling for Cosign.
Replace `example-org/headlamp` below with your fork's `owner/name`. From
the clone's `main`:

```bash
releaser prepare 0.47.0-rc.99 --repo example-org/headlamp
releaser check 0.47.0-rc.99 --repo example-org/headlamp
```

Stop here for a draft-only exercise. This is **not a dry run**: the
branch, builds and draft are real. To publish a real, public prerelease
on the fork, review the draft and run:

```bash
releaser publish 0.47.0-rc.99 --repo example-org/headlamp
releaser check 0.47.0-rc.99 --repo example-org/headlamp
```

Do not merge the practice branch or push its tag upstream. Fork builds
skip Apple notarization and Windows signing, but still require the fork's
own signed checksums, build provenance and matching source commit.
Production image publishing, Helm, Docker extension, Chocolatey and
Flatpak workflows are disabled on forks, and `check` skips distribution
checks there. No upstream publishing or signing credentials are needed.

## Usage

### `check` — Verify a release

Check that the desktop artifacts, signed checksums and build provenance are
present. A draft can have no Git tag yet. Once pushed, the tag must be an
annotated tag that GitHub reports as **Verified**. A verified commit alone
is not a verified tag. Run this check before and after publishing.

```bash
releaser check <release-version>
```

**Example:**

```bash
releaser check 0.42.0
```

For published releases, this verifies the image at `v<version>` with Cosign
against the tag's workflow identity and commit. Wait for the container build
to finish first. For stable releases it checks other distribution channels as well.

### `start` — Prepare only the local version commit

This standalone command is optional. `prepare --repo` performs this step
automatically when the local release branch is missing. For upstream
releases, standalone `start` signs with Git's configured signer. Use
`prepare` for automatic SSH agent selection.

Update `app/package.json` and `charts/headlamp/Chart.yaml` with the new version, run `npm install --package-lock=true --lockfile-version=3` in the app directory, regenerate Helm expected templates via `make helm-update-template-version` (requires `make`, `bash`, and `helm` on PATH), and commit the changes. Before creating a branch or editing files, `releaser start` requires an empty git index (no staged changes) and no existing modifications or untracked files under release-managed paths (`app/package.json`, `app/package-lock.json`, `charts/headlamp/Chart.yaml`, and `charts/headlamp/tests/expected_templates`). By default, a release branch named `hl-rc-<version>` is created. If that branch already exists, preparation continues only when it is checked out; otherwise the command stops before editing files. Check out the existing release branch to resume, or explicitly use `--no-branch` to prepare the release on your current branch.

Helm rendering inputs must also be clean, including values, templates, test-case values, dependencies, and rendering configuration. These inputs are checked separately and are not added to the release commit. Untracked chart files excluded by Helm’s default template-dotfile rule or simple `.helmignore` globs are allowed; complex ignore rules remain conservatively blocked. Release outputs and directly read test-case values are always protected. The explicit npm flag overrides local `package-lock=false` settings.

If preparation fails after editing or staging files, checking out the release branch alone does not resume it. Save any changes you need, resolve staged work, and restore the release-managed paths and Helm inputs to a clean starting state before retrying. Review and remove only generated untracked files that block preparation. Alternatively, finish preparation manually.

```bash
releaser start <release-version> [options]
```

**Options:**

| Option | Description |
|---|---|
| `--no-branch` | Stay on the current branch instead of creating a release branch |

**Example:**

```bash
# Create a release branch and bump version
releaser start 0.42.0

# Create an alpha, beta, or release-candidate branch
releaser start 0.47.0-alpha.1
releaser start 0.47.0-beta.1
releaser start 0.47.0-rc.1

# Bump version on the current branch
releaser start 0.42.0 --no-branch
```

### `prepare` — Build and populate a new draft

```bash
releaser prepare <release-version> [--repo <owner/name>] [--remote <name>] [--force]
```

With `--repo` or `--remote`, run `prepare` from a clean checkout of the
commit you want to release. If `hl-rc-<version>` is missing locally and
on the selected remote, `prepare` creates it, updates the app and chart
versions, regenerates Helm templates and commits the changes. This
requires `npm`, `make`, `bash` and `helm` on `PATH`.

For upstream releases, `prepare` creates the version commit with both
`git commit -S` (a signature) and `--signoff` (a `Signed-off-by` line).
It selects the signer after checkout so branch-specific Git settings apply.
Otherwise it uses the same key selection as `publish`. Use a committer email
verified on GitHub. `prepare` rejects an unsigned commit before pushing.
Before dispatching builds, even on resume or with
`--force`, `prepare` requires GitHub to verify the exact release commit.
If verification fails, the branch may already be pushed. Check the
reported SHA, email and signing key before retrying. Fork rehearsals
retain Git's normal commit signing behavior and skip this check.

If signing fails after staging, stay on the release branch. Configure Git
to use the intended signing key; automatic SSH selection does not persist.
Review `git diff --cached` and unstage unrelated files. Only when the index
contains exactly the intended bump, run the signed `git commit` command
printed by the CLI, then repeat your original `prepare` command. If key
selection failed before any edits, configure the signer and run
`releaser start <release-version>` on the clean release branch first.

If the branch already exists, run `prepare` in its checkout. It reuses
the branch without repeating the version bump. For a remote-only branch,
fetch it and check it out first. The CLI pushes the pinned commit and
checks the remote branch before dispatching builds. Each build must use
the same SHA. If the branch moves, inspect the change before retrying.

To build an already-pushed branch without pushing again, omit both flags.
For a fork, set `GITHUB_REPOSITORY=owner/name` in the command environment
to select the repository without requesting a push.
The desktop workflows run on that branch; draft creation and upload run
from `main`. `--force` skips the confirmation, not the success checks.
When **Create Release Draft** succeeds, the CLI prints the Actions run URL
followed by a direct link to the draft. The final ready-for-testing
message repeats the link after all uploads have been verified. You can
edit the release notes while the desktop builds finish.
The command polls every 30 seconds and
allows up to six hours per workflow run. The first `Waiting for` line
estimates the wait using up to five recent successful first attempts per
workflow in the selected repository. It includes queue time, accounts
for parallel builds and serialized uploads, and does not change the timeout.

`prepare` uploads ready platforms together, using only their exact build
run IDs. While one upload updates the shared checksums, signature and
provenance, the CLI keeps watching the other builds. The next upload
includes only newly completed platforms. Wait for the corresponding
upload to succeed before testing a platform's downloads.
The releaser retries transient GitHub reads up to three times with
exponential backoff. It respects rate-limit delays of up to one minute
and stops rather than retrying sooner if GitHub requires a longer wait.
Workflow dispatches are never automatically resubmitted. If GitHub
explicitly reports that it could not acquire a hosted runner for a desktop
build job, `prepare` requests up to **two reruns** (three attempts total)
under the same run ID and commit. Every failed job must have run zero
steps and have the matching failure annotation. The token needs read
access to Checks for this diagnosis. If another attempt has started
while the CLI was checking annotations, it monitors that attempt instead
of requesting a second rerun. Queue delays, cancelled workflows,
build or signing failures, and unavailable diagnostics do not qualify.
Draft creation, uploads and publication are never rerun automatically.
If monitoring stops, check the printed run URLs before starting another build.
It never creates a tag or publishes a release.

If a platform build fails or is cancelled, the other platforms still
upload. The command then exits with an error instead of declaring the
draft ready. Draft creation or upload failures stop further uploads.
Inspect the reported runs in Actions before retrying. Stopping the CLI
does not cancel already dispatched workflows.
`prepare` refuses an existing release. If only an upload failed, use
`releaser upload` with the original build IDs for that batch while their
artifacts are available. This starts a new upload from the current `main`;
rerunning the failed Actions job would use its original workflow commit.
Rebuild only failed or expired platforms with `releaser ci app`. If no
draft was created, use `releaser draft` first.

If `prepare` finds a legacy draft with an `untagged-…` tag, edit that
same draft. Keep its ID and notes, choose `vX.Y.Z` in the tag field and
select **Save draft**. Do not publish or push a Git tag. With the release
branch on the remote, continue with `releaser ci app --build hl-rc-X.Y.Z`
and `releaser upload X.Y.Z --run-ids 101,202,303`, substituting the tested
run IDs. Keep using `--repo owner/name` for a fork.

### `draft` and `upload` — Run individual steps

```bash
releaser draft <release-version> [--force]
releaser upload <release-version> --run-ids <id[,id,id]> [--force]
```

Both commands run the existing GitHub Actions workflows from `main` and
print a run URL. Dispatch is asynchronous: wait for completion at that URL.
`draft` uses the workflow's protected `headlamp-` name for prereleases so
older clients ignore them. `upload` takes one tested run ID per platform
and can also replace a subset of a draft's assets. Each run can supply
only its own platform's installers and archives. Neither command publishes
the release. `--force` skips confirmation only; it does not enable the
workflow's force-upload option for published releases.

The uploader and verification steps accept both LF and CRLF in `checksums.txt`.
Malformed rows and duplicate filenames stop replacement before any asset
or signature is removed. A replacement writes one entry per filename.

### `tag` — Create a release tag

Optional: create a local signed, annotated tag (`v<version>`) at HEAD using
the version in `app/package.json`. This command does not push the tag or
verify it on GitHub. Normally `publish` handles all three steps.

```bash
releaser tag
```

**Options:**

| Option | Description |
|---|---|
| `--no-sign` | Create an unsigned annotated tag for a practice fork only. |

To check the signature of a tag:

- **Locally**: `git tag -v v<version>`. For GPG-signed tags this works once the signer's public key is in your keyring, which your own key already is. For SSH-signed tags, git first needs an allowed signers file listing the signer's key; see [Verifying Releases](../../docs/installation/verify-releases.md#source-code) for the commands.
- **On GitHub**, after pushing it: open the tag on the [tags page](https://github.com/kubernetes-sigs/headlamp/tags) and look for the **Verified** label. `releaser check` and `releaser publish` check this too.

### `publish` — Publish a release

**Do not click Publish release in GitHub.** If the tag does not exist,
GitHub can create an unsigned lightweight tag from `main`, not the commit
that produced the downloads. Use `releaser publish` from `hl-rc-<version>`
after testing the draft.

When the tag is missing, the CLI pins the release branch commit and checks
its committed app version. After the artifact checks and your confirmation
it signs a tag pointing to that exact commit with `git tag -s`. An existing local annotated
tag is reused, never overwritten. If the tag exists only on the remote,
fetch and inspect it before retrying.

`prepare` and `publish` respect explicit Git signing settings. Otherwise,
they prefer a key in `ssh-agent` registered as a **signing** key on the
authenticated GitHub account, even if GPG keys exist. Authentication-only
keys do not count. If none match, Git uses its default GPG signer. A failed
signature is never retried with a different key. If several match, configure
`gpg.format=ssh` and `user.signingkey` in Git to choose one. The automatic
selection applies only to this Git command and never changes Git settings.

Before an upstream push, `publish` checks the tagged commit's container
workflow and its build dependencies against the reviewed Git blobs pinned
in the CLI. Missing, unreadable or different inputs stop the push even with
`--force --allow-unsigned`. Do not push manually. Backport the matching
automation, rebuild and retest all platforms, and tag the corrected commit.
Practice forks skip this check because production image publishing is disabled.

Before signing or pushing, `publish` uses Cosign to verify the checksum signature from
the `main` upload workflow. It compares each payload's GitHub SHA-256 digest
with the signed manifest and verifies that each payload has signed build
provenance for the selected commit. `--force` and
`--allow-unsigned` do not bypass these checks. If the release commit changes,
rebuild and upload all platforms together. Once the tag exists, repairs must
use that tagged commit, even if the release branch has moved or been deleted.

After pushing, the CLI requires GitHub to verify the same tag object,
name and commit before starting **Publish Headlamp release** on `main`.
If this initial check fails, the tag may already be on GitHub but the release
stays a draft. Check the signing key and tagger email on GitHub, or retry
after a temporary verification failure. Do not move a published tag.
The CLI waits for the run and prints the public release URL on success.
This workflow must be installed on `main` before using the command.
Draft creation, uploads and publication
share one queue per version. Publication is also serialized across versions.
The publisher rechecks the draft and signed assets, decides whether the
release should become GitHub's latest, then verifies the pinned tag immediately
before the release update. GitHub cannot make a release update conditional
on a tag object ID, so the publisher verifies the tag again after the write,
including after a lost response is reconciled. If that check fails, the
release may already be public. The publisher stops without dispatching
distribution updates. Inspect the tag and release before retrying.

Stopping the CLI does not cancel a queued publication. Inspect the printed
Actions URL before retrying. If only a distribution workflow dispatch fails,
the app is already published; retry that distribution workflow separately.

If the response to a write is lost, the uploader and publisher read back
the pinned release instead of replaying the write. Uploads must match the
expected size and SHA-256. Publication must match the verified assets,
release status and intended Latest promotion. If the result cannot be
confirmed, inspect the release and Actions run before retrying manually.

```bash
releaser publish <release-version> [options]
```

**Options:**

| Option | Description |
|---|---|
| `--force` | Skip the confirmation prompt |
| `--allow-unsigned` | Practice forks only: allow an existing unverified annotated tag. Never bypasses upstream verification or permits lightweight tags. |
| `--repo <owner/name>` | Select the GitHub repository and its matching Git remote |
| `--remote <name>` | Choose a verified remote explicitly (default without `--repo`: `origin`) |

**Example:**

```bash
releaser publish 0.42.0 --repo kubernetes-sigs/headlamp
releaser publish 0.42.0 --repo kubernetes-sigs/headlamp --force
```

### `ci app` — Manage CI app build workflows

Trigger or list app build workflow runs on GitHub Actions.

The build workflows run from the given git ref itself, so the build provenance
that they generate records it as the source. Release assets can't be uploaded
without that provenance, so trigger release builds with `releaser ci app` rather
than running the workflows from `main` with a different build branch.

```bash
# Trigger builds
releaser ci app --build <git-ref> [options]

# List recent runs
releaser ci app --list [options]
```

**Options:**

| Option | Description |
|---|---|
| `--build <git-ref>` | Trigger build workflows for the specified git ref (branch or tag) |
| `--list` | List the latest app build workflow runs |
| `-p, --platform <platform>` | Platform filter: `all`, `windows`, `mac`, or `linux` (default: `all`) |
| `--latest <number>` | Number of recent runs to fetch when listing (default: `1`) |
| `-o, --output <format>` | Output format when listing: `simple` or `json` (default: detailed) |
| `--force` | Skip the confirmation prompt when building |

**Examples:**

```bash
# Trigger builds for all platforms on a tag
releaser ci app --build v0.42.0

# Trigger a Linux-only build
releaser ci app --build main --platform linux --force

# List the latest run for each platform
releaser ci app --list

# List the 3 most recent Mac runs in JSON format
releaser ci app --list --platform mac --latest 3 --output json
```

### `ci verify-assets` — Check files attached to a release

Check that each file is attached to the release under the same name, and that the attached copy matches the local file. Exits non-zero if any file is missing or different. The Upload Release Assets workflow passes `--release-id` to verify the signature and provenance on the same GitHub release selected before upload. Its tag must still match the requested version.

```bash
releaser ci verify-assets [--release-id <id>] <release-version> <files...>
```

**Example:**

```bash
releaser ci verify-assets 0.42.0 ./checksums.txt.sigstore.json ./headlamp-0.42.0.intoto.jsonl
```

### `security-check` — Scan the backend and Dockerfiles for security issues

Runs [`govulncheck`](https://pkg.go.dev/golang.org/x/vuln/cmd/govulncheck) against the Go backend module to catch known vulnerabilities, and [`hadolint`](https://github.com/hadolint/hadolint) against `Dockerfile`, `Dockerfile.plugins`, and `docker-extension/Dockerfile` to catch Dockerfile security issues (e.g. unpinned packages, missing pipefail on piped `RUN` commands). Exits non-zero if any check reports a real problem.

Requires the Go toolchain (for `govulncheck`) and Docker (used to run `hadolint` without a local install) to be available on `PATH`; a check is skipped with a warning if its tool isn't found.

```bash
releaser security-check
```

## Development

From `tools/releaser`, run `npm ci` to install the locked tools.
Run `npm run format-check` to check source and tests with the repository's
Prettier configuration, or `npm run format` to apply fixes. CI runs the
same check before testing. Generated files in `dist/` are excluded.

Source code is in `src/` and is organized as follows:

- `src/index.ts` — CLI entry point and command definitions
- `src/commands/` — Individual command implementations (`check`, `start`, `tag`, `publish`, `build`, `get-app-runs`, `security-check`, `verify-assets`)
- `src/utils/` — Shared utilities (`git`, `github`, `version`, `security`)
- `src/workflows/` — Release workflow entry points and their TypeScript checks and tests

When changing the container workflow or its dependencies, review the
tag-push path to confirm it still pushes only the versioned image. Update
`containerInputs` in `src/commands/publish.ts` for the reviewed files
(including any new imports) using `git hash-object <path>` from the
repository root. The publish tests check the pins against the committed tree.

To rebuild after making changes:

```bash
npm run build
```

To run the unit tests (`src/**/*.test.ts`, using Node's built-in test runner):

```bash
npm test
```

`npm test` includes the workflow unit tests for macOS notarization, Windows
installer selection and Helm OCI delivery. To rerun just these tests after
building, run `node --test "dist/workflows/*.test.js"` from `tools/releaser`.

### Workflow integration tests

Run these from `tools/releaser` using Node.js 22 (as in CI),
Bash, Git, Make, Ruby with `YAML.safe_load_file` support, GnuPG, Helm 3 and
Cosign 3.1.7 (the CI version). Install both the
releaser and the upload script's locked dependencies first:

```bash
npm ci
npm --prefix ../../app/scripts/push-release-assets ci --ignore-scripts
npm run test:integration
```

The command compiles the TypeScript suites in `test/` separately from the
CLI. Node's test runner executes the YAML steps against temporary workspaces,
local Git remotes and simulated external services. The upload scenarios
exercise staging, checksum generation, the uploader and `ci verify-assets`,
including a Windows-only upload followed by macOS and Linux on a clean
runner, without publishing anything. Docker fixtures exercise duplicate
triggers, failed lookups, signature conflicts and partial promotion.

The chart integration test uses temporary Git repositories, a real
GPG-signed Helm package and offline Cosign signatures and attestations.
It sends binary uploads to a loopback HTTP server and interrupts the
second file, then checks digest mismatches, a moved tag and recovery.
The test uses ephemeral keys instead of GitHub OIDC. It does not need
production credentials, a Docker daemon or a live release.

Node measures the compiled workflow helpers separately from unit tests.
CI requires at least 95% line and function coverage and 90% branch
coverage in this suite. These thresholds do not include CLI or test code.

| Integration suite | Behavior exercised |
| --- | --- |
| [assets](test/assets.integration.ts) | `assets.ts`, source runs, platform staging, the real uploader, retained checksums, provenance and `ci verify-assets` |
| [channels](test/channels.integration.ts) | `distribution.ts`, container tag selection, checkout, image promotion and chart readiness |
| [cli](test/cli.integration.ts) | Command parsing, authentication, Git remote selection, release checks, branch filters, signing policy, queues and dispatches |
| [extension](test/extension.integration.ts) | `extension.ts`, duplicate events, digest reuse, the `docker-ext` Make target and update PRs |
| [chart publication](test/chart-publication.integration.ts) | `chart-release.ts`, signed tag handling, interrupted uploads, integrity checks and retry |
| [charts](test/charts.integration.ts) | `charts.ts`, Pages and OCI repair, chart signatures and the shared `update-pr.ts` helper |

To rerun just the asset scenarios after compiling, use
`node --test dist/integration/assets.integration.js`. Use `npm run test:integration`
for the combined coverage gate.
