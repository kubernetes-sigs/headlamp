---
title: Release Guide
sidebar_position: 6
---

This document describes how to perform a Headlamp release.

The idea is that we list the steps here as a guide and automate it along the way, so the number of steps is reduced as much as possible in the future.

## Version bumping

We follow the [semantic versioning](https://semver.org/) guide.

**One-time rollout check:** Before the first prerelease, review the public
[release feed](https://github.com/kubernetes-sigs/headlamp/releases) in
display order. Older desktop clients skip titles starting with `headlamp-`
and parse the first other title as an app version. Check **existing** non-app
titles as well as new ones. For example, edit the display title of
[pluginctl 0.2.0](https://github.com/kubernetes-sigs/headlamp/releases/tag/pluginctl-0.2.0)
to `headlamp-pluginctl 0.2.0` if it still lacks the prefix. Leave the Git
tag, attachments and release status unchanged. Confirm that the first
unprefixed title is a stable app version.

## Steps to perform a Headlamp release

When ready to perform a release (changes worth releasing since last time is done, QA is done), then:

### 1. Create a new branch

Create a new branch called "rc-X.Y.Z" where X.Y.Z is the new release version.

### 2. Bump the app “version”

If using the automated **Headlamp Releaser** tool (recommended), run the `start` command to automate version bumping, dependency installations, Helm template regeneration, and committing:

```shell
# Navigate to the releaser directory, install deps, build/link it, and start the release
cd tools/releaser
npm install
npm run build && npm link
releaser start X.Y.Z
```

This will automatically commit the changes with the message:
`releaser: bump version to X.Y.Z`

If performing the version bump manually instead:
On the release branch, bump the “version” field in `app/package.json`, run `npm install` inside `app/` (and update Helm Chart version/templates if applicable), then stage and commit the changes with:

```shell
git add app/package.json app/package-lock.json charts/headlamp/Chart.yaml charts/headlamp/tests/expected_templates
git commit --signoff -m "releaser: bump version to X.Y.Z"
```

Bug fix: make a branch off the tag, and cherry pick everything in. Or make a branch off main and remove merge commits compared to previous tag (On the branch to remove merge commits, do: "`git rebase main`").

```shell
git log v0.25.0.. --oneline
```

### 3. Start a release draft

Start a release draft by manually running the "Create release draft" action (it's important to give it the right release name as it creates links with that number in the draft):

![Release Version](release-version.png)

### 4. Check the list of changes since the last release

Check the list of changes since the last release:

```
git log \`git describe \--abbrev=0\`..
```

Then go to the release draft created in the previous step and fill it accordingly.

Look at previous releases. Write for humans: no context part, like "frontend:". Put github user name in "(thanks @XXX )" at end of line for external contributors.

### 5. App signing

The build scripts handle app signing.

### 6. Generate Apps

For a maintenance release, backport the [desktop provenance changes](https://github.com/kubernetes-sigs/headlamp/commit/97e0d819c86afdbc26a55c6b487ea3871bc2604b)
to `.github/workflows/app-artifacts-linux.yml`, `app-artifacts-mac.yml`
and `app-artifacts-win.yml`. Desktop builds run from the release branch,
not `main`. Before dispatching any builds, `releaser ci app --build` checks all three
workflows at the pinned commit for attestation generation and upload of
the `.intoto.jsonl` bundles.

Generate the apps for each the Linux, Windows, and Mac platforms by running the "Build and upload PLATFORM artifact" actions against the "rc-X.Y.Z".
Use `releaser ci app --build rc-X.Y.Z`, or select `rc-X.Y.Z` both under **Use
workflow from** and as the build branch. The workflows only generate the build
provenance for the apps when they run from the branch they build, and the
assets can't be uploaded to the release without it (see step 8).

### 7. Download and test Artifacts

Download and test the artifacts from step 6. Once verified, proceed to step 8 to upload, checksum, and sign them through the release assets workflow (do not upload them manually in the GitHub UI).

### 8. Push Assets

Upload the assets to the release by running the **Upload Release Assets**
workflow (`.github/workflows/push-release-assets.yml`) from the GitHub Actions
UI. Run it from the `main` branch, not the release branch: users verify the
signature against the workflow on `main`, so the workflow refuses to run from
any other branch. Give it the release name (e.g. `0.42.0`) and the comma-separated run IDs of
the "Build and upload PLATFORM artifact" workflows from step 6. You can list
those runs with `releaser ci app --list`.

The workflow uploads the assets, updates `checksums.txt`, and **signs it** with
cosign keyless signing. It uploads the signature as `checksums.txt.sigstore.json`.
It also combines the build provenance from the app build runs into
`headlamp-X.Y.Z.intoto.jsonl` and uploads it. Uploads to the same release are
serialized so partial uploads preserve each other's provenance. Before uploading,
the workflow checks retained assets against their actual bytes and fails if any
are missing from `checksums.txt` or have a different digest. To repair an
incomplete manifest after a failed upload, rerun with the build run IDs for all
affected assets so they are replaced and their checksums restored.
Release API or retained-asset download failures stop the workflow before uploading.
The workflow also fails if an asset in `checksums.txt` has no verified build
provenance, or if the signature or provenance is not attached to the release. Users rely on these to
verify downloads (see [Verifying Releases](../installation/verify-releases.md)),
so always use the workflow, and make sure it succeeded before publishing the
release. `releaser check X.Y.Z` also reports a missing signature or provenance
(see step 9).

Do not upload assets manually with `app/scripts/push-release-assets/push-release-assets.js`,
because that skips signing. If you need to add or replace an asset, re-run the
workflow with the run ID of the build that produced it (set `force` if the
release is no longer a draft), so that `checksums.txt` is signed again.

The workflow uses GitHub's short-lived automatic token with `contents: write`
permission to update the release. It does not require a long-lived personal
access token or repository secret. A branch run can test a real upload to the
requested draft release by enabling **Allow non-main**; force uploads remain
blocked outside `main`. Always rerun the workflow from `main` before publishing
so `checksums.txt` receives the trusted Sigstore identity.

### 9. Push the new tag

Install and enable **Publish Headlamp release** on the selected repository's
`main` branch. The CLI checks that the workflow is active and supports
manual dispatch before pushing a release branch or tag.

**Before preparing a maintenance release**, backport the reviewed
`.github/workflows/container-publish.yml`, `.github/actions/setup-releaser/`
and `tools/releaser/` (including the lockfile and workflow helpers) together
from the same `main` revision as the CLI. A tag push runs the workflow from
the **tagged commit**, not `main`. Older workflows push GHCR `latest` even
for maintenance releases and prereleases, before the draft is published.

**Release Charts** waits for a successful tag-triggered container build for
the chart's `appVersion`. If `main` arrives first, the matching successful
container workflow triggers another check. Before creating any chart tag,
the workflow verifies the image signature against the app tag and commit.
New charts stay in a GitHub draft until the archive, GPG `.prov`, Cosign
bundle and build attestation have all been verified. If uploading stops,
rerun **Release Charts** on the same commit. Do not publish the draft
manually. The rerun can replace incomplete files in its own draft.

After publication, rerun the same workflow on the same commit to repair
missing signatures, the Pages index or OCI delivery. It uses the original
archive and GPG provenance and refuses to overwrite conflicting digests.
If a selected tag moves or a download differs from the archive verified
by Cosign, delivery stops before updating Pages or GHCR.
If a legacy public release lacks the archive or `.prov`, recover the original
signed pair before retrying. Repackaging can change the digest.

Go to the main branch and merge the rc-X.Y.Z in, then create a **signed** tag
(notice the **v** before the version number). Use `releaser tag`, which signs
the tag by default, or:

```shell
git tag -s vX.Y.Z -m "Release X.Y.Z"
```

Make sure your GPG or SSH signing key is
[added to your GitHub account](https://docs.github.com/en/authentication/managing-commit-signature-verification)
as a signing key, so that the tag shows as **Verified**. `releaser publish`
refuses to push an unsigned tag, and doesn't publish the release if GitHub
reports the pushed tag's signature as invalid. It only warns if GitHub can't
match the signing key to your GitHub account. You can also check the tag
yourself: look for the **Verified** label on the
[tags page](https://github.com/kubernetes-sigs/headlamp/tags), or run
`git tag -v vX.Y.Z` (see [Verifying Releases](../installation/verify-releases.md#source-code)).

:::warning
Push the signed tag **before** publishing the release draft, either with
`releaser publish` or with the commands below. If the draft is published while
the tag doesn't exist yet, GitHub creates an unsigned, lightweight tag from the
latest commit on `main`. That commit may not be the release commit (this
happened with v0.44.0).
:::

Push the new release commit and tags:

Note: DO NOT RUN THIS BELOW EXCEPT ON NEW FEATURE RELEASES.

```shell
git checkout main

git merge rc-X.Y.X \# (this should NOT create a merge commit since the bump commit is the only difference)

git push origin main

git push \--tags
```

Then publish the release with `releaser publish X.Y.Z`, which checks that the
tag is signed, attaches it to the draft, and publishes the draft. If you publish
the draft from the GitHub UI instead, select the existing `vX.Y.Z` tag.

However you uploaded the assets, created the tag, or published the release, run
`releaser check X.Y.Z` before publishing and again afterwards. It fails if the
`checksums.txt` signature or the provenance is missing, or if the tag is not
signed or its signature is invalid, e.g. because it was made with an expired
key. It warns if GitHub can't match the signing key to the tagger's GitHub
account, or couldn't check the signature at the moment.

### 10. Container images and distribution channels (flathub, homebrew)

Container images are built automatically on every tag creation, pushed to the GitHub Container Registry (ghcr.io), and signed with cosign.

Other distribution channels like flathub, homebrew, minikube, will be done by automatically opened PRs.

### 11. Announce on social media

Ask someone in the social team (Joaquim or Chris) to toot/tweet/post about it from the social media accounts.

## Releasing `@kinvolk/headlamp-plugin`

When releasing a new version (`X.Y.Z`) of `@kinvolk/headlamp-plugin` from `plugins/headlamp-plugin`:

1. Bump `plugins/headlamp-plugin/package.json` and `plugins/headlamp-plugin/package-lock.json`, regenerate `plugins/headlamp-plugin/template/package-lock.json` with `npm run copy-package-lock`, and merge the release commit to `main`.

2. Start the signed release locally with the launcher script (using a GPG or SSH signing key added to your GitHub account):

   ```shell
   node .github/scripts/start-package-release.js headlamp-plugin [remote]
   ```

   `remote` defaults to `origin` (pass `upstream` if your `origin` is a fork). The launcher fetches `main`, creates and pushes the signed `headlamp-plugin-X.Y.Z` annotated tag, confirms GitHub marks it **Verified**, pre-creates the draft GitHub Release, and dispatches **Prepare signed package release** (`.github/workflows/prepare-package-release.yml`) on `main` pinned with `expected_source`.

   To run those steps manually instead, create and push the **signed** annotated Git tag pointing to the merged `main` commit and dispatch **Prepare signed package release** from `main` with `package: headlamp-plugin`:

   ```shell
   git fetch origin main
   git tag -s headlamp-plugin-X.Y.Z origin/main -m "headlamp-plugin X.Y.Z"
   git tag -v headlamp-plugin-X.Y.Z
   git push origin refs/tags/headlamp-plugin-X.Y.Z
   ```

   The workflow checks out the exact `main` commit, tests and packs `kinvolk-headlamp-plugin-X.Y.Z.tgz`, attests it with SLSA build provenance (`.tgz.intoto.jsonl`), verifies the signed Git tag, signs the tarball keyless with Cosign (`.tgz.sigstore.json`), attaches all three assets to a **draft** GitHub Release, and verifies the uploaded copies. Do not manually upload locally packed unsigned `.tgz` files to GitHub Releases.

3. Publish to npm using the **Publish plugin SDK** workflow (`.github/workflows/publish-headlamp-plugin.yml`, once npm trusted publishing is configured as described in [`plugins/headlamp-plugin/README.md`](https://github.com/kubernetes-sigs/headlamp/blob/main/plugins/headlamp-plugin/README.md#preparing-trusted-sdk-publication)).

4. Review the release notes on the staged GitHub Release draft, publish it, and verify the published attachments using [Verifying Releases](../installation/verify-releases.md#plugin-sdk-and-pluginctl).

## Releasing `@headlamp-k8s/pluginctl`

When releasing a new version (`X.Y.Z`) of `@headlamp-k8s/pluginctl` from `plugins/pluginctl`:

1. Bump `plugins/pluginctl/package.json` and `plugins/pluginctl/package-lock.json`, run the `pluginctl` test suite, and merge the release commit to `main`.

2. Start the signed release locally with the launcher script (using a GPG or SSH signing key added to your GitHub account):

   ```shell
   node .github/scripts/start-package-release.js pluginctl [remote]
   ```

   `remote` defaults to `origin` (pass `upstream` if your `origin` is a fork). The launcher fetches `main`, creates and pushes the signed `pluginctl-X.Y.Z` annotated tag, confirms GitHub marks it **Verified**, pre-creates the draft GitHub Release, and dispatches **Prepare signed package release** (`.github/workflows/prepare-package-release.yml`) on `main` pinned with `expected_source`.

   To run those steps manually instead, create and push the **signed** annotated Git tag pointing to the merged `main` commit and dispatch **Prepare signed package release** from `main` with `package: pluginctl`:

   ```shell
   git fetch origin main
   git tag -s pluginctl-X.Y.Z origin/main -m "pluginctl X.Y.Z"
   git tag -v pluginctl-X.Y.Z
   git push origin refs/tags/pluginctl-X.Y.Z
   ```

   The workflow checks out the exact `main` commit, runs `pluginctl` tests, packs `headlamp-k8s-pluginctl-X.Y.Z.tgz`, generates SLSA build provenance (`.tgz.intoto.jsonl`), verifies the signed Git tag, signs the tarball keyless with Cosign (`.tgz.sigstore.json`), stages all three attachments on a **draft** GitHub Release, and verifies the uploaded copies. Do not manually upload locally packed unsigned `.tgz` files to GitHub Releases.

3. Publish `@headlamp-k8s/pluginctl` to npm, review and publish the staged GitHub Release draft, and verify the published attachments using [Verifying Releases](../installation/verify-releases.md#plugin-sdk-and-pluginctl).
