# Headlamp Releaser

A CLI tool for managing Headlamp releases. It automates version bumping, tagging, publishing, and CI build management.

## Prerequisites

- **Node.js** >= 20.11.1
- **npm** >= 10.0.0
- **Git** (with push access to the repository)
- **Cosign v3** on `PATH` for `releaser publish` and checking published releases (see [Verifying Releases](../../docs/installation/verify-releases.md))
- **GitHub Personal Access Token** with `repo`, `workflow`, and `read:packages` scopes, set as the `GITHUB_TOKEN` environment variable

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

Use `releaser prepare <version> --repo kubernetes-sigs/headlamp` to push
the release branch and prepare the draft. It starts Windows, macOS and Linux
builds and creates the draft. Once the draft exists, each successful build
can be uploaded and tested without waiting for the other platforms.
The command checks the complete set of files after the last upload and
**leaves the release as a draft**.

```bash
export GITHUB_TOKEN=your-token-here

# 1. Create hl-rc-0.42.0 and commit the app and chart version updates.
releaser start 0.42.0

# 2. Push hl-rc-0.42.0 to upstream, build the Windows, macOS and Linux
#    apps from that branch and create the GitHub draft. Upload builds
#    as they finish, sign each updated checksum manifest and verify
#    the completed draft.
releaser prepare 0.42.0 --repo kubernetes-sigs/headlamp

# 3. Review the draft notes, download and test its apps, and check the files.
releaser check 0.42.0

# 4. Tag the exact commit you tested on hl-rc-0.42.0 and publish the draft.
releaser tag
releaser publish 0.42.0 --repo kubernetes-sigs/headlamp

# 5. Wait for "Publish container" to succeed, then verify the published release.
releaser check 0.42.0

# 6. For a stable feature release, open a PR to merge hl-rc-0.42.0 into main.
gh pr create --repo kubernetes-sigs/headlamp --base main --head hl-rc-0.42.0
```

The stable PR brings the `releaser start` commit into `main`: `app/package.json`,
`app/package-lock.json`, both `version` and `appVersion` in `charts/headlamp/Chart.yaml`,
and the regenerated Helm test templates. The frontend reads the app version;
do not bump `frontend/package.json`. A chart-only automation PR does not
replace the stable app version PR. Keep the published tag on the tested
commit, not on the later merge commit.
For a maintenance release on an older line, do not downgrade `main`.

**Release Charts** waits for both the signed image and a published stable
GitHub release matching the chart's `appVersion`. The queued publisher and
the image build each trigger a recheck, whichever finishes last.
If GitHub policy prevents **PR to update Charts** from opening a pull
request, the workflow keeps the pushed branch. Follow the compare link
in the job summary to open the PR manually.

## Prerelease Workflow

Use strict semantic versions for prereleases. Pass the version to `releaser`
without the leading `v`; the tool adds the prefix to the git tag automatically.
Recommended forms are:

- `0.47.0-alpha.1`
- `0.47.0-beta.1`
- `0.47.0-rc.1`

Do not use `0.47.0rc1` (it has no prerelease separator) or
`0.47.0+rc.1` (build metadata is not supported). `0.47.0-rc1` is valid
SemVer, but the dotted form `0.47.0-rc.1` is preferred so numbered
prereleases sort consistently.

For example, to create the first 0.47 release candidate:

```bash
export GITHUB_TOKEN=your-token-here

# Creates and commits on hl-rc-0.47.0-rc.1.
releaser start 0.47.0-rc.1

# Push the branch, build the apps and upload to the draft headlamp-0.47.0-rc.1.
releaser prepare 0.47.0-rc.1 --repo kubernetes-sigs/headlamp

# Review the notes and test the draft downloads before tagging.
releaser check 0.47.0-rc.1

# Tag the tested release branch directly. Do not merge it into main.
releaser tag
releaser publish 0.47.0-rc.1 --repo kubernetes-sigs/headlamp

# Wait for the "Publish container" workflow triggered by the tag to succeed.
releaser check 0.47.0-rc.1
```

The same process works for `0.47.0-alpha.1` and `0.47.0-beta.1`. A
prerelease publishes its versioned container image and release assets. The
`releaser check` command verifies that image after publication, but it skips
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

**For the final 0.47.0 release:** once those fixes have merged, start from
up-to-date `main` and run `releaser start 0.47.0`. Follow the
[typical release workflow](#typical-release-workflow) on the new
`hl-rc-0.47.0` branch. That is the branch to merge by PR after publishing.

## Practice release on a fork

Use a separate clone of your public fork. Install this revision on the
fork's `main` and build the CLI from it **before creating the release
branch**. A PR branch alone is not enough: draft creation, upload and
publication run on `main`, while the desktop workflows run on the release
branch. Enable Actions on the fork. The CLI checks for an active
`publish-release.yml` before requesting a practice build or release.

Use a token restricted to the fork with read/write access to Actions and
Contents. Check that one Git remote fetches and pushes only to the fork. Use a
fresh practice version and the repository's exact spelling for Cosign.
Replace `example-org/headlamp` below with your fork's `owner/name`. From
the clone's `main`, with `GITHUB_TOKEN` set:

```bash
releaser --repo example-org/headlamp ci app --list
releaser start 0.47.0-rc.99
releaser prepare 0.47.0-rc.99 --repo example-org/headlamp
releaser check 0.47.0-rc.99 --repo example-org/headlamp
```

Stop here for a draft-only exercise. This is **not a dry run**: the
branch, builds and draft are real. To publish a real, public prerelease
on the fork, review the draft and run:

```bash
releaser tag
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

Check whether a release exists on GitHub and verify that all required artifacts (Mac, Linux, Windows), the `checksums.txt` cosign signature (`checksums.txt.sigstore.json`), and the release provenance (`headlamp-<version>.intoto.jsonl`) are present. Once the `v<version>` tag is on GitHub, it also checks that the tag is signed (failing for unsigned or lightweight tags and invalid signatures, such as ones made with an expired key) and warns if GitHub can't match the signing key to the tagger's GitHub account or couldn't check the signature at the moment. Run it before and after publishing a release.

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

### `start` — Start a new release

Update `app/package.json` and `charts/headlamp/Chart.yaml` with the new version, run `npm install` in the app directory, regenerate Helm expected templates via `make helm-update-template-version` (requires `make`, `bash`, and `helm` on PATH), and commit the changes. By default, a release branch named `hl-rc-<version>` is created. If that branch already exists, preparation continues only when it is checked out; otherwise the command stops before editing files. Check out the existing release branch to resume, or explicitly use `--no-branch` to prepare the release on your current branch.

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

With `--repo` or `--remote`, check out `hl-rc-<version>` first. The command pins the
local commit, pushes that SHA without force and checks the remote branch
before dispatching any builds. Each build must use the same SHA. If the
branch moves, inspect the change before retrying.
To build an already-pushed branch without pushing again, omit both flags.
For a fork, set `GITHUB_REPOSITORY=owner/name` in the command environment
to select the repository without requesting a push.
The desktop workflows run on that branch; draft creation and upload run
from `main`. `--force` skips the confirmation, not the success checks.
When **Create Release Draft** succeeds, the CLI prints the Actions run URL
followed by a direct link to the draft. You can edit the release notes
while the desktop builds finish. The command polls every 30 seconds and
allows up to six hours per workflow run.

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
`prepare` refuses an existing release. For an existing draft, retry just
the affected builds with `releaser ci app` and use `releaser upload` with
the successful IDs. If no draft was created, use `releaser draft` first.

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

### `tag` — Create a release tag

Create a signed, annotated git tag (`v<version>`) for the current version read from `app/package.json`. The tag is signed with your configured git signing key (`git tag -s`, GPG or SSH). Make sure your signing key is [added to your GitHub account](https://docs.github.com/en/authentication/managing-commit-signature-verification) as a signing key, so the tag shows as **Verified**.

```bash
releaser tag
```

**Options:**

| Option | Description |
|---|---|
| `--no-sign` | Create an unsigned annotated tag instead. `releaser publish` refuses unsigned tags unless `--allow-unsigned` is passed |

To check the signature of a tag:

- **Locally**: `git tag -v v<version>`. For GPG-signed tags this works once the signer's public key is in your keyring, which your own key already is. For SSH-signed tags, git first needs an allowed signers file listing the signer's key; see [Verifying Releases](../../docs/installation/verify-releases.md#source-code) for the commands.
- **On GitHub**, after pushing it: open the tag on the [tags page](https://github.com/kubernetes-sigs/headlamp/tags) and look for the **Verified** label. `releaser check` and `releaser publish` check this too.

### `publish` — Publish a release

Before pushing, `publish` uses Cosign to verify the checksum signature from
the `main` upload workflow. It compares each payload's GitHub SHA-256 digest
with the signed manifest and verifies that each payload has signed build
provenance for the commit the local tag points to. `--force` and
`--allow-unsigned` do not bypass these checks. If the release commit changes,
rebuild and upload all platforms together. Once the tag exists, repairs must
use that tagged commit, even if the release branch has moved or been deleted.

After confirming and pushing the tag, the CLI starts **Publish Headlamp
release** on `main` and waits for the run. This workflow must be installed
on `main` before using the command. Draft creation, uploads and publication
share one queue per version. Publication is also serialized across versions.
The publisher rechecks the draft ID, verified asset metadata, signed contents and tag
before deciding whether the release should become GitHub's latest.

Stopping the CLI does not cancel a queued publication. Inspect the printed
Actions URL before retrying. If only a distribution workflow dispatch fails,
the app is already published; retry that distribution workflow separately.

If the response to a write is lost, the uploader and publisher read back
the pinned release instead of replaying the write. Uploads must match the
expected size and SHA-256. Publication must match the verified assets,
release status and intended Latest promotion. If the result cannot be
confirmed, inspect the release and Actions run before retrying manually.

Push the tag to the remote, associate it with the GitHub release draft, and publish the release. You will be prompted for confirmation unless `--force` is used. The release tag must exist locally and be signed (see `releaser tag`). After pushing the tag, it stops without publishing if GitHub reports the tag as missing, unsigned, or with an invalid signature (for example one made with an expired key), unless `--allow-unsigned` is passed; it only warns if GitHub can't attribute the signature to your account, for example because your signing key is not registered on your GitHub account, or couldn't check it right now.

```bash
releaser publish <release-version> [options]
```

**Options:**

| Option | Description |
|---|---|
| `--force` | Skip the confirmation prompt |
| `--allow-unsigned` | Publish even if the release tag is not signed or GitHub can't verify its signature |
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

Source code is in `src/` and is organized as follows:

- `src/index.ts` — CLI entry point and command definitions
- `src/commands/` — Individual command implementations (`check`, `start`, `tag`, `publish`, `build`, `get-app-runs`, `security-check`, `verify-assets`)
- `src/utils/` — Shared utilities (`git`, `github`, `version`, `security`)
- `src/workflows/` — Release workflow entry points and their TypeScript checks and tests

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

Run these from `tools/releaser` using Node.js 22 (as in CI), Python 3,
Bash, Git and Ruby with `YAML.safe_load_file` support. Install both the
releaser and the upload script's locked dependencies first:

```bash
npm ci
npm --prefix ../../app/scripts/push-release-assets ci --ignore-scripts
npm run test:integration
```

The suite in `test/` runs the YAML steps against temporary workspaces,
local Git remotes and simulated external services. The upload scenarios
exercise staging, checksum generation, the uploader and `ci verify-assets`,
including a Windows-only upload followed by macOS and Linux on a clean
runner, without publishing anything. Node measures the
compiled workflow helpers separately from unit tests. CI requires at
least 95% line and function coverage and 90% branch coverage in this suite.
