// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { expectedReleaseName, imageVerificationArgs } from '../utils/github.js';
import { upstream } from '../utils/repository.js';
import { isPrereleaseVersion, isValidVersion } from '../utils/version.js';
import { windowsInstallerHash } from './checks.js';
import { env, githubText, output, read, releaseVersion, run, step } from './common.js';

function releaseTag(tag: string): boolean {
  return tag.startsWith('v') && isValidVersion(tag.slice(1));
}

/** Only the tag-push workflow can write a release tag. Manual builds default to no push. */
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

/** Pin the build to the requested tag and reject a moved tag on push. */
function checkoutBuild(): void {
  run('git', 'fetch', '--tags', '--force', 'origin');
  run('git', 'checkout', '--detach', `refs/tags/${env('BUILD_TAG')}`);
  const commit = read('git', 'rev-parse', 'HEAD');
  if (env('GITHUB_EVENT_NAME') === 'push' && commit !== env('GITHUB_SHA')) {
    throw new Error('The release tag moved after the push.');
  }
  output('HEADLAMP_SOURCE_COMMIT', commit, 'GITHUB_ENV');
}

/** Git tags can precede publication or survive a failed release; only GitHub Latest is eligible. */
function latestTag(): string {
  const tag = githubText(`repos/${env('GITHUB_REPOSITORY')}/releases/latest`, '--jq', '.tag_name');
  if (!releaseTag(tag) || isPrereleaseVersion(tag.slice(1))) {
    throw new Error(`GitHub Latest is not a stable Headlamp tag: ${tag}`);
  }
  return tag;
}

/** Require a completed tag build for this commit and return the verified multi-arch digest. */
function signedImage(tag: string): { digest: string; commit: string } | undefined {
  const commit = read('git', 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`);
  const count = githubText(
    `repos/${env('GITHUB_REPOSITORY')}/actions/workflows/container-publish.yml/runs`,
    '-f', 'event=push', '-f', `branch=${tag}`, '-f', `head_sha=${commit}`, '-f', 'status=success', '--jq', '.total_count');
  if (count === '0') {
    console.log(`Waiting for a successful build of ${tag} at ${commit}.`);
    return;
  }
  if (!/^[1-9]\d*$/.test(count)) throw new Error(`Invalid workflow run count for ${tag}`);
  const signatures = JSON.parse(read('cosign', ...imageVerificationArgs(tag, commit), '--output=json'));
  const digest: unknown = signatures[0]?.critical?.image?.['docker-manifest-digest'];
  if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`No verified image digest for ${tag}.`);
  }
  const current = githubText(`repos/${env('GITHUB_REPOSITORY')}/commits/refs/tags/${tag}`, '--jq', '.sha');
  if (current !== commit) throw new Error(`Tag ${tag} moved during image verification.`);
  return { digest, commit };
}

/** Both build completion and publication re-enter this gate; either may finish first. */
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

/** Attempt every downstream dispatch, even if an earlier channel failed. */
function dispatchUpdates(): void {
  if (env('GITHUB_REPOSITORY') !== upstream) {
    throw new Error('Distribution updates are disabled for practice releases.');
  }
  const tag = env('RELEASE_TAG');
  if (!releaseTag(tag) || isPrereleaseVersion(tag.slice(1))) throw new Error(`Not a stable app release: ${tag}`);
  const workflows = ['helm-chart-release'];
  if (env('LATEST') === 'true') {
    workflows.push('pr-to-update-choco', 'trigger-flatpak-update', 'docker-extension-release', 'pr-to-update-chart');
  }
  const failed: string[] = [];
  for (const name of workflows) {
    try {
      run('gh', 'workflow', 'run', `${name}.yml`, '--repo', upstream, '--ref', 'main', '-f', `release_tag=${tag}`);
    } catch (error) {
      console.error(error);
      failed.push(name);
    }
  }
  if (failed.length) throw new Error(`${tag} was published. Retry these workflows separately: ${failed.join(', ')}`);
}

/** Check both protected display names and canonical tags across all pages, including drafts. */
function checkDraft(): void {
  const ids = githubText(`repos/${env('GITHUB_REPOSITORY')}/releases`, '--paginate',
    '--jq', '.[] | select(.tag_name == env.RELEASE_TAG or .name == env.RELEASE_DISPLAY_NAME) | .id');
  if (ids) throw new Error(`A release for ${env('RELEASE_TAG')} already exists. Refusing to overwrite its notes.`);
}

/** Supply the selected installer hash to the Chocolatey package update. */
function chocolateyChecksum(): void {
  const version = env('TAG').slice(1);
  const checksums = read('curl', '-fsSL', '--max-time', '30',
    `https://github.com/kubernetes-sigs/headlamp/releases/download/v${version}/checksums.txt`);
  const hash = windowsInstallerHash(version, checksums);
  output('LATEST_HEADLAMP_TAG', version, 'GITHUB_ENV');
  output('WIN_FILE_HASH', hash, 'GITHUB_ENV');
}

/** Dispatches from the publication workflow run as a bot, not an assignable maintainer. */
function chocolateyPR(): void {
  const actor = env('GITHUB_ACTOR');
  const version = env('LATEST_HEADLAMP_TAG');
  const branch = `hl-ci-choco-update-${version}`;
  const title = `chocolatey: Bump Headlamp version to ${version}`;
  run('git', 'checkout', '-b', branch);
  run('git', 'add', 'app/windows/chocolatey');
  run('git', 'commit', '-s', '-m', title);
  run('git', 'push', 'origin', branch);
  run('gh', 'pr', 'create', '--title', title, '--base', 'main',
    ...(actor.endsWith('[bot]') ? [] : ['--assignee', actor]),
    '--body', 'This PR updates the chocolatey package to the latest version of Headlamp');
}

await step({
  'container-tags': containerTags,
  checkout: checkoutBuild,
  'draft-name': () => output('name', expectedReleaseName(releaseVersion())),
  'check-draft': checkDraft,
  'select-stable': () => selectStable(false),
  'select-image': () => selectStable(true),
  'choco-checksum': chocolateyChecksum,
  'choco-pr': chocolateyPR,
  dispatch: dispatchUpdates
});
