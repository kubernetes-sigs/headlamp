// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { expectedReleaseName, imageVerificationArgs } from '../utils/github.js';
import { upstream } from '../utils/repository.js';
import { isPrereleaseVersion, isValidVersion } from '../utils/version.js';
import { windowsInstallerHash } from './checks.js';
import { env, githubText, output, read, releaseVersion, run, step } from './common.js';

/**
 * Recognize app tags, including prereleases, separately from container aliases.
 *
 * @param tag - Candidate release ref name.
 * @returns Whether the name is `v` followed by a valid Headlamp version.
 */
function releaseTag(tag: string): boolean {
  return tag.startsWith('v') && isValidVersion(tag.slice(1));
}

/**
 * Use `TRIGGER` to select `GITHUB_REF_NAME` or the manual `INPUT_BUILD_TAG`.
 * Export `BUILD_TAG` and comma-separated `CONTAINER_TAGS` qualified with `REGISTRY`
 * and `IMAGE_NAME`. Manual builds default to no push; `INPUT_CONTAINER_TAGS`
 * cannot claim release tags or `latest`.
 */
function containerTags(): void {
  const manual = env('TRIGGER') === 'workflow_dispatch';
  const tag = env(manual ? 'INPUT_BUILD_TAG' : 'GITHUB_REF_NAME');
  if (!releaseTag(tag)) throw new Error(`Invalid release tag: ${tag}`);
  const input = manual ? process.env.INPUT_CONTAINER_TAGS : tag;
  if (manual && input && isPrereleaseVersion(tag.slice(1))) {
    throw new Error('Manual prerelease builds cannot push images.');
  }
  const aliases = input ? input.split(',').map(alias => alias.trim()) : [];
  const tags = aliases.map(alias => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(alias)) {
      throw new Error(`Invalid container tag: ${alias}`);
    }
    if (manual && (alias === 'latest' || releaseTag(alias))) {
      throw new Error(`Container tag ${alias} is reserved for signed release builds.`);
    }
    return `${env('REGISTRY')}/${env('IMAGE_NAME')}:${alias}`;
  });
  output('BUILD_TAG', tag, 'GITHUB_ENV');
  output('CONTAINER_TAGS', tags.join(','), 'GITHUB_ENV');
}

/**
 * Fetch tags, detach at `BUILD_TAG` and export `HEADLAMP_SOURCE_COMMIT`.
 * For tag pushes, require both the event SHA and the app version embedded
 * by the frontend build to match the release.
 */
function checkoutBuild(): void {
  const tag = env('BUILD_TAG');
  run('git', 'fetch', '--tags', '--force', 'origin');
  run('git', 'checkout', '--detach', `refs/tags/${tag}`);
  const commit = read('git', 'rev-parse', 'HEAD');
  if (env('GITHUB_EVENT_NAME') === 'push') {
    if (commit !== env('GITHUB_SHA')) throw new Error('The release tag moved after the push.');
    const version: unknown = JSON.parse(readFileSync('app/package.json', 'utf8')).version;
    if (version !== tag.slice(1)) {
      throw new Error(
        `Refusing to publish ${tag}: app/package.json at ${commit} has version ${version}.`
      );
    }
  }
  output('HEADLAMP_SOURCE_COMMIT', commit, 'GITHUB_ENV');
}

/**
 * Consult GitHub Latest for `GITHUB_REPOSITORY` rather than unpublished Git tags.
 *
 * @returns The stable, `v`-prefixed app tag; prereleases and non-app tags are rejected.
 */
function latestTag(): string {
  const tag = githubText(`repos/${env('GITHUB_REPOSITORY')}/releases/latest`, '--jq', '.tag_name');
  if (!releaseTag(tag) || isPrereleaseVersion(tag.slice(1))) {
    throw new Error(`GitHub Latest is not a stable Headlamp tag: ${tag}`);
  }
  return tag;
}

/**
 * Verify the image signature for a successful tag-push build in `GITHUB_REPOSITORY`
 * and recheck the remote tag after verification.
 *
 * @param tag - Stable app tag present in the local checkout.
 * @returns The verified image and source revision, or `undefined` while awaiting a build.
 */
function signedImage(tag: string):
  | {
      /** Multi-architecture manifest digest from the verified signature. */
      digest: string;
      /** Commit shared by the local tag, successful build and remote tag. */
      commit: string;
    }
  | undefined {
  const commit = read('git', 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  const count = githubText(
    `repos/${env('GITHUB_REPOSITORY')}/actions/workflows/container-publish.yml/runs`,
    '-f',
    'event=push',
    '-f',
    `branch=${tag}`,
    '-f',
    `head_sha=${commit}`,
    '-f',
    'status=success',
    '--jq',
    '.total_count'
  );
  if (count === '0') {
    console.log(`Waiting for a successful build of ${tag} at ${commit}.`);
    return;
  }
  if (!/^[1-9]\d*$/.test(count)) throw new Error(`Invalid workflow run count for ${tag}`);
  const signatures = JSON.parse(
    read('cosign', ...imageVerificationArgs(tag, commit), '--output=json')
  );
  const digest: unknown = signatures[0]?.critical?.image?.['docker-manifest-digest'];
  if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`No verified image digest for ${tag}.`);
  }
  const current = githubText(
    `repos/${env('GITHUB_REPOSITORY')}/commits/refs/tags/${tag}`,
    '--jq',
    '.sha'
  );
  if (current !== commit) throw new Error(`Tag ${tag} moved during image verification.`);
  return { digest, commit };
}

/**
 * Emit `tag` when `TRIGGERED_TAG` matches GitHub Latest. Only manual dispatches
 * may omit the tag. Stale triggers and pending image builds produce no outputs.
 *
 * @param image - Require a signed image and also emit its `commit` and `digest`.
 */
function selectStable(image: boolean): void {
  const requested = process.env.TRIGGERED_TAG;
  if (requested && (!releaseTag(requested) || isPrereleaseVersion(requested.slice(1)))) {
    throw new Error(`Not a stable app release: ${requested}`);
  }
  if (!requested && env('GITHUB_EVENT_NAME') !== 'workflow_dispatch') {
    throw new Error('Missing triggering release tag.');
  }
  const tag = latestTag();
  if (requested && requested !== tag) {
    console.log(`Skipping ${requested}; GitHub Latest is ${tag}.`);
    return;
  }
  if (image) {
    const verified = signedImage(tag);
    if (!verified) return;
    if (latestTag() !== tag) {
      console.log(`Skipping ${tag}; Latest changed during verification.`);
      return;
    }
    output('commit', verified.commit);
    output('digest', verified.digest);
  }
  output('tag', tag);
}

/**
 * Dispatch the upstream Helm workflow for stable `RELEASE_TAG` and the other
 * distribution updates when `LATEST` is true. Report failures after all attempts.
 */
function dispatchUpdates(): void {
  if (env('GITHUB_REPOSITORY') !== upstream) {
    throw new Error('Distribution updates are disabled for practice releases.');
  }
  const tag = env('RELEASE_TAG');
  if (!releaseTag(tag) || isPrereleaseVersion(tag.slice(1)))
    throw new Error(`Not a stable app release: ${tag}`);
  const workflows = ['helm-chart-release'];
  if (env('LATEST') === 'true') {
    workflows.push(
      'pr-to-update-choco',
      'trigger-flatpak-update',
      'docker-extension-release',
      'pr-to-update-chart'
    );
  }
  const failed: string[] = [];
  for (const name of workflows) {
    try {
      run(
        'gh',
        'workflow',
        'run',
        `${name}.yml`,
        '--repo',
        upstream,
        '--ref',
        'main',
        '-f',
        `release_tag=${tag}`
      );
    } catch (error) {
      console.error(error);
      failed.push(name);
    }
  }
  if (failed.length)
    throw new Error(`${tag} was published. Retry these workflows separately: ${failed.join(', ')}`);
}

/**
 * Block draft creation if any release in `GITHUB_REPOSITORY`, including drafts,
 * already uses `RELEASE_TAG` or `RELEASE_DISPLAY_NAME`.
 */
function checkDraft(): void {
  const ids = githubText(
    `repos/${env('GITHUB_REPOSITORY')}/releases`,
    '--paginate',
    '--jq',
    '.[] | select(.tag_name == env.RELEASE_TAG or .name == env.RELEASE_DISPLAY_NAME) | .id'
  );
  if (ids)
    throw new Error(
      `A release for ${env('RELEASE_TAG')} already exists. Refusing to overwrite its notes.`
    );
}

/**
 * Download the upstream checksums for `TAG` and export the unprefixed
 * `LATEST_HEADLAMP_TAG` and installer SHA-256 `WIN_FILE_HASH` for Chocolatey.
 */
function chocolateyChecksum(): void {
  const version = env('TAG').slice(1);
  const checksums = read(
    'curl',
    '-fsSL',
    '--max-time',
    '30',
    `https://github.com/kubernetes-sigs/headlamp/releases/download/v${version}/checksums.txt`
  );
  const hash = windowsInstallerHash(version, checksums);
  output('LATEST_HEADLAMP_TAG', version, 'GITHUB_ENV');
  output('WIN_FILE_HASH', hash, 'GITHUB_ENV');
}

/**
 * Commit and push the Chocolatey update for `LATEST_HEADLAMP_TAG`, then open a PR
 * against main. Assign `GITHUB_ACTOR` only when the actor is not a bot.
 */
function chocolateyPR(): void {
  const actor = env('GITHUB_ACTOR');
  const version = env('LATEST_HEADLAMP_TAG');
  const branch = `hl-ci-choco-update-${version}`;
  const title = `chocolatey: Bump Headlamp version to ${version}`;
  run('git', 'checkout', '-b', branch);
  run('git', 'add', 'app/windows/chocolatey');
  run('git', 'commit', '-s', '-m', title);
  run('git', 'push', 'origin', branch);
  run(
    'gh',
    'pr',
    'create',
    '--title',
    title,
    '--base',
    'main',
    ...(actor.endsWith('[bot]') ? [] : ['--assignee', actor]),
    '--body',
    'This PR updates the chocolatey package to the latest version of Headlamp'
  );
}

await step({
  'container-tags': containerTags,
  checkout: checkoutBuild,
  /** Upstream drafts use the exact image tag. Only stable releases also offer Flathub. */
  'draft-name': () => {
    const version = releaseVersion();
    const official = env('GITHUB_REPOSITORY') === upstream;
    output('name', expectedReleaseName(version));
    output(
      'container',
      official
        ? `**Container image:** :whale: \`docker pull ghcr.io/headlamp-k8s/headlamp:v${version}\` ` +
            '([GitHub Packages](https://github.com/orgs/headlamp-k8s/packages/container/package/headlamp))'
        : '**Practice release only. Not an official Headlamp build. macOS apps are not notarized.**'
    );
    output(
      'flatpak',
      official && !isPrereleaseVersion(version)
        ? ':penguin:  [Flatpak / Linux (AMD64)](https://flathub.org/apps/details/io.kinvolk.Headlamp)'
        : ''
    );
  },
  'check-draft': checkDraft,
  /** Select a published release without waiting for a container build. */
  'select-stable': () => selectStable(false),
  /** Require the signed image before passing the release to downstream jobs. */
  'select-image': () => selectStable(true),
  'choco-checksum': chocolateyChecksum,
  'choco-pr': chocolateyPR,
  dispatch: dispatchUpdates,
});
