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
  checkPushedTag,
  getRelease,
  checkArtifactsForRelease,
  dispatchWorkflow,
  expectedReleaseName,
  getOctokit,
  GitHubRelease,
  publishDraftRelease,
  requirePublisher,
  getTagVerification,
  waitForWorkflows,
} from '../utils/github.js';
import { createReleaseTag, pushTag, releaseBranchCommit, releaseTagTarget } from '../utils/git.js';
import { verifyReleaseIntegrity } from '../utils/provenance.js';
import { isPractice, OWNER, REPO, repository } from '../utils/repository.js';
import { releaseSigning } from '../utils/signing.js';
import { sanitizeVersion, isValidVersion, isPrereleaseVersion } from '../utils/version.js';

/** Controls the tag push and publication checks for an existing draft. */
interface PublishOptions {
  /** Git remote for the tag push; defaults to `origin` and must match the selected repository. */
  remote?: string;
  /** Skip the irreversible publication prompt without skipping verification. */
  force?: boolean;
  /** Permit an unverified annotated tag only for a practice release. */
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
  'tools/releaser/src/utils/github.ts': '39268ba2fb3303d6d864bc6ae7657e2ba378b5bf',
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
 * @param commit Pinned commit whose workflow GitHub will run on the tag push.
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
 * Verify the draft against the existing tag or the pinned release branch.
 * Sign a missing tag only after verification and confirmation. Queue publication
 * only after checking the exact pushed tag object on GitHub.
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

  console.log(chalk.blue(`Publishing release v${version}...`));

  try {
    await requirePublisher();
    const allowUnsigned = isPractice() && options.allowUnsigned === true;
    const existing = releaseTagTarget(version);
    const commit = existing?.commit ?? releaseBranchCommit(version);
    if (!isPractice()) requireVersionedContainerBuild(commit);
    if (existing && !existing.signed && !allowUnsigned) {
      throw new Error(`Local tag v${version} is unsigned. Refusing to push or replace it.`);
    }
    if (!existing && (await getTagVerification(version))) {
      throw new Error(
        `Tag v${version} already exists on ${repository()}. Fetch and inspect it before retrying.`
      );
    }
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
    console.log(chalk.blue(`Verifying signed checksums and build provenance for ${commit}...`));
    await verifyReleaseIntegrity(releaseDraft, commit);

    // Confirm unless --force is used
    if (!options.force) {
      const { confirmed } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'confirmed',
          message: chalk.yellow(
            `${
              existing ? 'Push' : 'Sign and push'
            } v${version} at ${commit} to ${remote} and publish on ${repository()}? This action cannot be undone.`
          ),
          default: false,
        },
      ]);

      if (!confirmed) {
        console.log(chalk.yellow('Publishing cancelled'));
        return;
      }
    }

    if (!existing) createReleaseTag(version, true, commit, await releaseSigning());
    const tag = existing ?? releaseTagTarget(version);
    if (!tag || tag.commit !== commit || (!tag.signed && !allowUnsigned)) {
      throw new Error(`Could not confirm the signed tag v${version} at ${commit}. Nothing pushed.`);
    }
    console.log(chalk.blue(`Pushing tag v${version} to ${remote}...`));
    pushTag(version, tag.object, remote);
    console.log(chalk.green(`✅ Pushed tag v${version} to ${remote}`));

    await checkPushedTag(version, { object: tag.object, commit, allowUnsigned });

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
          allow_unsigned: String(allowUnsigned),
        },
      },
      'main'
    );
    const url = `https://github.com/${repository()}/actions/runs/${runId}`;
    console.log(chalk.blue(`Publication queued: ${url}. Closing this CLI will not cancel it.`));
    await waitForWorkflows([{ name, runId, url }]);

    console.log(chalk.green(`\nRelease v${version} has been successfully published!`));
    console.log(`https://github.com/${repository()}/releases/tag/v${version}`);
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
  const latest = await publishDraftRelease(release, version, {
    object,
    commit: commit.sha,
    allowUnsigned: ALLOW_UNSIGNED === 'true',
  });
  appendFileSync(GITHUB_OUTPUT, `latest=${latest}\n`);
}
