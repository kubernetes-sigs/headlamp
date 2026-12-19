---
title: Release Guide
sidebar_position: 6
---

This document describes how to perform a Headlamp release.

The idea is that we list the steps here as a guide and automate it along the way, so the number of steps is reduced as much as possible in the future.

## Version bumping

We follow the [semantic versioning](https://semver.org/) guide.

## Steps to perform a Headlamp release

When ready to perform a release (changes worth releasing since last time is done, QA is done), then:

### 1. Create a new branch

The releaser creates `hl-rc-X.Y.Z` in step 2. If preparing the release
manually, create that branch yourself. The upload workflow also accepts
the older `rc-X.Y.Z` convention. Use the same branch for all platforms.

### 2. Bump the app “version”

If using the automated **Headlamp Releaser** tool (recommended), run the `start` command to automate version bumping, dependency installations, Helm template regeneration, and committing:

```shell
# Navigate to the releaser directory, install deps, build/link it, and start the release
cd tools/releaser
npm install
npm run build && npm link
releaser start X.Y.Z
```

`releaser start` updates `app/package.json`, `app/package-lock.json`, the
chart's `version` and `appVersion`, and the expected Helm templates. The
frontend reads the app version; leave `frontend/package.json` unchanged.
The command commits these files together with the message:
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

For a new release, push the branch from step 2 and prepare the draft.
`--repo` selects the GitHub repository and the Git remote whose fetch and
push URLs all match. If multiple remotes match, add `--remote <name>`.

```shell
releaser prepare X.Y.Z --repo kubernetes-sigs/headlamp
```

This also runs steps 6 and 8. Once the draft exists, `prepare` uploads
successful builds as they finish. You can complete the notes in step 4
and test each platform in step 7 as soon as its upload succeeds. If a
hosted runner could not be allocated and GitHub confirms no job steps
ran, `prepare` retries the affected build jobs up to twice. If a build
still fails, the other platforms upload, but the draft is incomplete.
Repair missing builds and verify the complete draft before step 9.

To run the steps separately, use `releaser draft X.Y.Z` and follow the printed workflow URL until it
succeeds. Alternatively, run **Create Release Draft** from `main` in
GitHub Actions with `releaseName` set to the version without a leading `v`:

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

For separate builds, push the release branch to `kubernetes-sigs/headlamp` and generate the Linux, Windows, and Mac apps from it.
Use `releaser ci app --build hl-rc-X.Y.Z`, or select `hl-rc-X.Y.Z` both under **Use
workflow from** and as the build branch. The workflows only generate the build
provenance for the apps when they run from the branch they build, and the
assets can't be uploaded to the release without it (see step 8).

### 7. Download and test Artifacts

If you used `releaser prepare`, test the files it uploaded to the draft.
Skip step 8 unless you need to repair an upload. For standalone builds,
download and test the artifacts from step 6 before running step 8.
Do not upload files manually in the GitHub UI.

### 8. Push Assets

Run `releaser upload X.Y.Z --run-ids 101,202,303`, substituting the IDs of
the tested builds, and wait for the linked workflow to succeed. Alternatively,
run **Upload Release Assets** from the GitHub Actions UI.
The workflow selects exactly one release by its `vX.Y.Z` tag, not its
display name, and uses that release ID through final verification.
Run it from the `main` branch, not the release branch: users verify the
signature against the workflow on `main`, so the workflow refuses to run from
any other branch. Give it the release name (e.g. `0.42.0`) and the comma-separated run IDs of
the "Build and upload PLATFORM artifact" workflows from step 6. You can list
those runs with `releaser ci app --list`. Use the exact IDs returned by the
dispatch and tested in step 7. Supply at most one run per platform. The
workflow rejects duplicate filenames, payloads for another platform or
version, and prerelease drafts with attached MSIs. Remove any retained
MSI and its stale checksum before retrying a prerelease upload.

The workflow uploads the assets, updates `checksums.txt`, and **signs it** with
cosign keyless signing. It uploads the signature as `checksums.txt.sigstore.json`.
It also combines the build provenance from the app build runs into
`headlamp-X.Y.Z.intoto.jsonl` and uploads it. Uploads to the same release are
serialized so partial uploads preserve each other's provenance. Before uploading,
the workflow checks retained assets against their actual bytes and fails if any
are missing from `checksums.txt` or have a different digest. Every file listed
in the manifest must still be attached or included in the new upload, even
when a previous build already provided its provenance. To repair an
incomplete manifest after a failed upload, rerun with the build run IDs for all
affected assets so they are replaced and their checksums restored.
Release API or retained-asset download failures stop the workflow before uploading.
The workflow also fails if an asset in `checksums.txt` has no verified build
provenance, or if the signature or provenance is not attached to the release. Users rely on these to
verify downloads (see [Verifying Releases](../installation/verify-releases.md)),
so always use the workflow, and make sure it succeeded before publishing the
release. `releaser check X.Y.Z` also reports a missing signature or provenance
(see step 9).

Replacing payloads invalidates the previous checksum signature until the
upload finishes. If a run fails, repair the affected assets and wait for a
successful upload before publishing. Once the tag exists, the build runs
for a repair must match its commit, not a newer release branch tip.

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

Tag the exact commit tested on the release branch. For alpha, beta, and RC
releases, **never merge the prerelease branch into `main`**, even after
publication. Submit fixes separately without the prerelease version bump.
Start the final stable branch from updated `main` after those fixes merge.
See the
[prerelease workflow](https://github.com/kubernetes-sigs/headlamp/tree/main/tools/releaser#prerelease-workflow).

GHCR `latest`, the Docker extension and the chart update PR require both
GitHub's published Latest release and a successful, signed image build for
that tag and commit. Whichever finishes last triggers another check. The chart
update also skips a downgrade of either version already on `main`.
**Release Charts** waits for a successful tag-triggered container build for
the chart's `appVersion`. If `main` arrives first, the matching successful
container workflow triggers another check. Before creating any chart tag,
the workflow verifies the image signature against the app tag and commit.
If indexing or the OCI push fails after the GitHub chart release is created,
rerun the same workflow on the same commit. It reuses the released archive
and GPG provenance, repairs missing destinations independently, and refuses
to overwrite conflicting digests.
Publishing a maintenance release below an existing stable version does not
make it GitHub's latest release. Chocolatey and Flatpak use the published
Latest release, even if a higher tag exists for an unpublished draft.
Keep non-app display names prefixed with `headlamp-` (including
`headlamp-pluginctl X.Y.Z`); older desktop clients parse other names as app versions.

Create a **signed** tag (notice the **v** before the version number).
Use `releaser tag`, which signs the tag by default, or:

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

Then publish with `releaser publish X.Y.Z --repo kubernetes-sigs/headlamp`. Before pushing the tag, the tool
uses Cosign v3 to verify the signed checksum manifest and signed build
provenance against the tagged commit. It checks the remote tag and queues
**Publish Headlamp release** on `main`. This workflow excludes concurrent
asset uploads for that version, repeats verification, and decides which
stable release is latest while other publications wait. It dispatches
Chocolatey, Flatpak, image promotion and chart updates for a new latest release.
Every stable publication also rechecks **Release Charts** on `main`. A new
chart requires both a verified image and a published, non-prerelease GitHub
release for its exact `appVersion`. Image completion retries the same check.
Wait for it to finish. If the CLI disconnects, inspect the Actions run
before retrying. Publishing in the GitHub UI bypasses these safeguards.

However you uploaded the assets, created the tag, or published the release, run
`releaser check X.Y.Z` before publishing and again afterwards. It fails if the
`checksums.txt` signature or the provenance is missing, or if the tag is not
signed or its signature is invalid, e.g. because it was made with an expired
key. It warns if GitHub can't match the signing key to the tagger's GitHub
account, or couldn't check the signature at the moment.

### 10. Container images and distribution channels (flathub, homebrew)

After publishing and checking a **stable feature release**, open a PR from
`hl-rc-X.Y.Z` to `main` for the stable version bump from step 2. A chart-only
PR does not update the app manifest or lockfile. Merge through normal
review and leave the signed tag on the tested commit. Do not merge a
maintenance branch that would roll back `main` to an older version.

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
