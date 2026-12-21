/*
 * Copyright 2025 The Kubernetes Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import {
  getRelease,
  checkArtifactsForRelease,
  dispatchWorkflow,
  expectedReleaseName,
  getOctokit,
  GitHubRelease,
  publishDraftRelease,
  requirePublisher,
  getTagVerification,
  evaluateReleaseTag,
  ReleaseTagCheck,
  TagVerification,
  waitForWorkflows,
} from '../utils/github.js';
import { isReleaseTagSigned, pushTag, releaseTagTarget } from '../utils/git.js';
import { verifyReleaseIntegrity } from '../utils/provenance.js';
import { isPractice, OWNER, REPO, repository } from '../utils/repository.js';
import { sanitizeVersion, isValidVersion, isPrereleaseVersion } from '../utils/version.js';

/** Controls the tag push and publication checks for an existing draft. */
interface PublishOptions {
  /** Git remote for the tag push; defaults to `origin` and must match the selected repository. */
  remote?: string;
  /** Skip the irreversible publication prompt without skipping verification. */
  force?: boolean;
  /** Accept tag signature errors, never a missing or changed remote tag. */
  allowUnsigned?: boolean;
}

// GitHub runs the tag's workflow before the queued publisher can decide Latest.
// Pin the reviewed workflow, build inputs and distribution.ts import graph in
// the CLI itself: neither HEAD nor the checkout running an npm link is trusted.
const containerInputs = {
  '.github/actions/setup-releaser/action.yml': 'a23c89e5e9a54c98df1c8643cb864c6fc0540d3f',
  '.github/workflows/container-publish.yml': 'fc0afcac0435b646b3c61880ebce6d21f3e39470',
  'tools/releaser/package-lock.json': 'a4d353e5817d575ccaeeaab0b719a720794df077',
  'tools/releaser/package.json': 'df162f2977fcef72e5ef8dacff80a059ade4837f',
  'tools/releaser/src/utils/github.ts': '3385d6d2d359d22260769b9970060e5a10ff9026',
  'tools/releaser/src/utils/repository.ts': 'f24bb4f82e24cf32f5ed1c7cb986f36cd31d4006',
  'tools/releaser/src/utils/version.ts': '383e3b2a8e28117f278fda32cc9daf6211d72a94',
  'tools/releaser/src/workflows/checks.ts': '10d288a89a38c0ce40966993a72063cbeb6ce5c6',
  'tools/releaser/src/workflows/common.ts': 'a5baa5f143c7cc9e052de0ed5b346332ff1aa94f',
  'tools/releaser/src/workflows/distribution.ts': 'ead6a21435b0b0d4d5c6d7754e81d992e2f534e4',
  'tools/releaser/tsconfig.json': '9c01c6b349cbb73bd9aa4337704e395315130d86',
};

/**
 * Reject an upstream tag push unless the reviewed container automation is present unchanged.
 *
 * @param commit Commit resolved from the release tag, independent of the current checkout.
 */
function requireVersionedContainerBuild(commit: string): void {
  const tree = execFileSync(
    'git',
    [
      '--no-replace-objects',
      'ls-tree',
      '--full-tree',
      commit,
      '--',
      ...Object.keys(containerInputs),
    ],
    { encoding: 'utf8' }
  );
  const files = new Set(tree.split('\n'));
  for (const [path, blob] of Object.entries(containerInputs)) {
    if (!files.has(`100644 blob ${blob}\t${path}`)) {
      throw new Error(
        `Refusing to push: ${commit} has missing or unsupported container automation (${path}). ` +
          'Backport the version-only container workflow, setup action and releaser before rebuilding and tagging.'
      );
    }
  }
}

/**
 * Pin the verified uploads across the delay between local confirmation and the queued job.
 *
 * @param release Release snapshot with GitHub's metadata for every attached asset.
 * @returns Hex SHA-256 of the asset metadata sorted by ID, independent of listing order.
 */
export function releaseAssetFingerprint(release: GitHubRelease): string {
  const assets = [...release.assets]
    .sort((a, b) => a.id - b.id)
    .map(({ id, name, digest, size, state }) => [id, name, digest, size, state]);
  return createHash('sha256').update(JSON.stringify(assets)).digest('hex');
}

/**
 * Check draft metadata and file completeness before signature and provenance verification.
 *
 * @param version Expected version without the `v` prefix.
 * @param release GitHub metadata for the candidate draft.
 * @param artifactsComplete Whether the attachment checks passed for this release.
 * @returns The first reason to stop, or null if verification can proceed.
 */
export function releaseDraftError(
  version: string,
  release: {
    /** Must remain true until the queued publisher finalizes the release. */
    draft: boolean;
    /** Display name, including the protective `headlamp-` prefix for prereleases. */
    name: string | null;
    /** GitHub tag name, expected to be `v<version>`. */
    tag_name: string;
    /** GitHub's classification, which must agree with the version suffix. */
    prerelease: boolean;
  },
  artifactsComplete: boolean
): string | null {
  if (!release.draft) {
    return `Release v${version} is not a draft.`;
  }
  if (release.tag_name !== `v${version}`) {
    return `Release draft is tagged ${release.tag_name || '(none)'}; expected v${version}.`;
  }
  const expectedPrerelease = isPrereleaseVersion(version);
  if (release.prerelease !== expectedPrerelease) {
    return (
      `Release v${version} has prerelease=${release.prerelease}; ` +
      `expected prerelease=${expectedPrerelease}.`
    );
  }
  const expectedName = expectedReleaseName(version);
  if (release.name !== expectedName) {
    return `Release v${version} is named "${release.name}"; expected "${expectedName}".`;
  }
  if (!artifactsComplete) {
    return `Release v${version} is missing required artifacts.`;
  }
  return null;
}

/**
 * Verify the draft's signed checksums and build provenance against the local
 * tag commit before pushing. After checking the remote tag, queue publication
 * on `main` and wait for the workflow to succeed.
 *
 * @param releaseVersion Draft version to publish, optionally prefixed with `v`.
 * @param options Tag destination, confirmation policy and tag signature requirements.
 */
export async function publishRelease(
  releaseVersion: string,
  options: PublishOptions
): Promise<void> {
  const version = sanitizeVersion(releaseVersion);
  const remote = options.remote ?? 'origin';
  if (!isValidVersion(version)) {
    console.error(chalk.red(`Error: Invalid semantic version format "${version}".`));
    process.exit(1);
  }

  if (!isReleaseTagSigned(version)) {
    if (!options.allowUnsigned) {
      console.error(
        chalk.red(
          `Error: Tag v${version} does not exist locally or is not signed. ` +
            `Create it with 'releaser tag', or pass --allow-unsigned to publish anyway.`
        )
      );
      process.exit(1);
    }
    console.warn(chalk.yellow(`Warning: Publishing with unsigned tag v${version}.`));
  }

  console.log(chalk.blue(`Publishing release v${version}...`));

  try {
    await requirePublisher();
    const tag = releaseTagTarget(version);
    if (!isPractice()) requireVersionedContainerBuild(tag.commit);
    const releaseDraft = await getRelease(version);
    if (!releaseDraft) {
      console.error(chalk.red(`Error: No release draft found for version ${version}`));
      process.exit(1);
    }
    const artifactsComplete = await checkArtifactsForRelease(releaseDraft);
    const readinessError = releaseDraftError(version, releaseDraft, artifactsComplete);
    if (readinessError) {
      console.error(chalk.red(`Error: ${readinessError}`));
      process.exit(1);
    }
    console.log(chalk.blue(`Verifying signed checksums and build provenance for ${tag.commit}...`));
    await verifyReleaseIntegrity(releaseDraft, tag.commit);

    // Confirm unless --force is used
    if (!options.force) {
      const { confirmed } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'confirmed',
          message: chalk.yellow(
            `Push v${version} to ${remote} and publish on ${repository()}? This action cannot be undone.`
          ),
          default: false,
        },
      ]);

      if (!confirmed) {
        console.log(chalk.yellow('Publishing cancelled'));
        return;
      }
    }

    // Push the tag
    console.log(chalk.blue(`Pushing tag v${version} to ${remote}...`));
    pushTag(version, tag.object, remote);
    console.log(chalk.green(`✅ Pushed tag v${version} to ${remote}`));

    if (!(await checkPushedTag(version, tag.object, Boolean(options.allowUnsigned)))) {
      process.exit(1);
    }

    const name = 'Publish Headlamp release';
    const runId = await dispatchWorkflow(
      {
        name,
        workflowId: 'publish-release.yml',
        inputs: {
          release_name: version,
          release_id: String(releaseDraft.id),
          tag_object: tag.object,
          asset_fingerprint: releaseAssetFingerprint(releaseDraft),
          allow_unsigned: String(Boolean(options.allowUnsigned)),
        },
      },
      'main'
    );
    const url = `https://github.com/${repository()}/actions/runs/${runId}`;
    console.log(chalk.blue(`Publication queued: ${url}. Closing this CLI will not cancel it.`));
    await waitForWorkflows([{ name, runId, url }]);

    console.log(chalk.green(`\nRelease v${version} has been successfully published!`));
  } catch (error) {
    console.error(chalk.red('Error publishing release:'));
    console.error(error);
    process.exit(1);
  }
}

/**
 * Finalize only in the main-branch workflow holding both Actions queues.
 * Do not trust dispatch inputs as proof of the tag, signature or payloads.
 */
export async function publishQueuedDraft(): Promise<void> {
  const {
    GITHUB_WORKFLOW_REF,
    GITHUB_OUTPUT,
    RELEASE_NAME: version,
    RELEASE_ID: id,
    TAG_OBJECT: object,
    ASSET_FINGERPRINT: fingerprint,
    ALLOW_UNSIGNED,
  } = process.env;
  if (
    GITHUB_WORKFLOW_REF !==
      `${repository()}/.github/workflows/publish-release.yml@refs/heads/main` ||
    !GITHUB_OUTPUT ||
    !version ||
    !isValidVersion(version) ||
    !id ||
    !object ||
    !fingerprint
  ) {
    throw new Error('Expected a pinned publication request from the main release workflow.');
  }

  const release = await getRelease(version, id);
  if (!release || releaseAssetFingerprint(release) !== fingerprint) {
    throw new Error(
      `Release v${version} or its verified assets changed while waiting for publication.`
    );
  }
  const error = releaseDraftError(version, release, await checkArtifactsForRelease(release));
  if (error) throw new Error(error);
  const { data: commit } = await getOctokit().repos.getCommit({
    owner: OWNER,
    repo: REPO,
    ref: `refs/tags/v${version}`,
  });
  await verifyReleaseIntegrity(release, commit.sha);
  if (!(await checkPushedTag(version, object, ALLOW_UNSIGNED === 'true'))) {
    throw new Error(`Remote tag v${version} failed verification.`);
  }
  const latest = await publishDraftRelease(release, version);
  appendFileSync(GITHUB_OUTPUT, `latest=${latest}\n`);
}

/**
 * Decides whether to stop publishing after pushing the release tag, so that the
 * draft is not published with a tag GitHub rejects. Tags missing on GitHub
 * always stop publishing, because publishing the draft would make GitHub create
 * an unsigned, lightweight tag. Otherwise only `error` results stop publishing,
 * unless `--allow-unsigned` was passed.
 *
 * @param verification The pushed tag's verification status, or null if it is not on GitHub
 * @param check The result of evaluating the tag's verification status
 * @param allowUnsigned Whether `--allow-unsigned` was passed
 */
export function shouldStopPublishing(
  verification: TagVerification | null,
  check: ReleaseTagCheck,
  allowUnsigned: boolean
): boolean {
  if (!verification) {
    return true;
  }
  return check.level === 'error' && !allowUnsigned;
}

/**
 * Retry a missing GitHub ref briefly, then apply the tag signing policy.
 * A lookup failure or a different tag object aborts publication even when
 * unsigned tags are allowed.
 *
 * @param version Version without the tag's `v` prefix.
 * @param object Exact object ID pushed to the remote tag ref.
 * @param allowUnsigned Whether to tolerate signature errors on a matching tag.
 * @returns False if the tag stays missing or fails the selected signing policy.
 */
async function checkPushedTag(
  version: string,
  object: string,
  allowUnsigned: boolean
): Promise<boolean> {
  const tag = `v${version}`;
  // Retry briefly in case GitHub's API doesn't show the just-pushed tag yet.
  let verification = await getTagVerification(version, object);
  for (let attempt = 1; !verification && attempt < 3; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    verification = await getTagVerification(version, object);
  }

  const result = evaluateReleaseTag(version, verification, false);
  if (shouldStopPublishing(verification, result, allowUnsigned)) {
    console.error(chalk.red(`Error: ${result.message}`));
    console.error(chalk.red(`The release for ${tag} was NOT published.`));
    if (!verification) {
      console.error(
        chalk.red(`Check that ${tag} is visible on ${repository()} before retrying publication.`)
      );
    } else {
      console.error(
        chalk.red(
          `Resolve the signature problem on ${tag} before retrying with the same release remote.`
        )
      );
    }
    return false;
  }

  if (result.level === 'ok') {
    console.log(chalk.green(`✅ ${result.message}`));
  } else {
    console.warn(chalk.yellow(`Warning: ${result.message}`));
  }
  return true;
}
