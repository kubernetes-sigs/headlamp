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
import {
  getRelease,
  checkArtifactsForRelease,
  checkContainerImage,
  checkExtendedAssets,
  expectedReleaseName,
  getTagVerification,
  evaluateReleaseTag,
} from '../utils/github.js';
import { sanitizeVersion, isValidVersion, isPrereleaseVersion } from '../utils/version.js';
import { isPractice, repository } from '../utils/repository.js';

/**
 * Check release metadata, required files and tag signing status. Drafts may
 * precede their tag push. Published upstream prereleases require their versioned
 * image but skip the distribution checks that apply only to stable releases.
 * Exits nonzero if a required check fails.
 *
 * @param releaseVersion Release version to check, with or without the tag's `v` prefix.
 */
export async function checkRelease(releaseVersion: string): Promise<void> {
  const version = sanitizeVersion(releaseVersion);
  if (!isValidVersion(version)) {
    console.error(chalk.red(`Error: Invalid semantic version format "${version}".`));
    process.exit(1);
  }
  console.log(chalk.blue(`Checking release for version ${version}...`));

  try {
    const release = await getRelease(version);

    if (!release) {
      console.error(chalk.red(`Error: No release found for version ${version}`));
      process.exit(1);
    }

    const expectedPrerelease = isPrereleaseVersion(version);
    if (release.prerelease !== expectedPrerelease) {
      console.error(
        chalk.red(
          `Error: Release v${version} has prerelease=${release.prerelease}; ` +
            `expected prerelease=${expectedPrerelease}.`
        )
      );
      process.exit(1);
    }
    if (release.tag_name !== `v${version}`) {
      console.error(
        chalk.red(`Error: Release is tagged ${release.tag_name || '(none)'}; expected v${version}.`)
      );
      process.exit(1);
    }
    const expectedName = expectedReleaseName(version);
    if (release.name !== expectedName) {
      console.error(
        chalk.red(`Error: Release is named "${release.name}"; expected "${expectedName}".`)
      );
      process.exit(1);
    }

    // Check if it's a draft or published release
    if (release.draft) {
      console.log(chalk.yellow(`📝 Release draft found for v${version}`));
      console.log(chalk.blue(`   Status: Draft (not yet published)`));
    } else {
      console.log(chalk.green(`✅ Published release found for v${version}`));
      console.log(chalk.blue(`   Status: Published`));
      if (release.published_at) {
        console.log(
          chalk.blue(`   Published at: ${new Date(release.published_at).toLocaleString()}`)
        );
      }
    }

    // Check tag information
    if (release.tag_name) {
      console.log(chalk.blue(`   Tag: ${release.tag_name}`));
    }

    const artifactsComplete = await checkArtifactsForRelease(release);

    if (artifactsComplete) {
      console.log(
        chalk.green(
          '✅ All required artifacts (Mac, Linux, Windows, the checksums signature, and provenance) are present'
        )
      );
    } else {
      console.error(chalk.red('❌ Some required artifacts are missing from the release'));
    }

    const tagCheck = evaluateReleaseTag(version, await getTagVerification(version), release.draft);
    const tagColors = { ok: chalk.green, info: chalk.blue, error: chalk.red };
    const tagIcons = { ok: '✅', info: 'ℹ️ ', error: '❌' };
    console.log(tagColors[tagCheck.level](`${tagIcons[tagCheck.level]} ${tagCheck.message}`));

    if (!artifactsComplete || tagCheck.level === 'error') {
      process.exit(1);
    }

    if (release.draft) {
      console.log(
        chalk.green(
          `\nDraft v${version} has all required files. After testing, use 'releaser publish ${version} --repo ${repository()}' to verify the files and sign the tag. Do not publish in the GitHub UI.`
        )
      );
    } else if (isPractice()) {
      console.log(
        chalk.blue('Practice release: skipping production container and distribution checks.')
      );
    } else if (release.prerelease) {
      const containerImageAvailable = await checkPrereleaseContainerImage(version);
      if (containerImageAvailable) {
        console.log(chalk.green(`\nPrerelease v${version} is published and complete!`));
      } else {
        console.error(
          chalk.red(
            `\nPrerelease v${version} is published, but its container image could not be verified.`
          )
        );
        process.exit(1);
      }
      console.log(chalk.blue('Stable-only distribution updates were intentionally not checked.'));
    } else {
      // For published stable releases, also check extended assets.
      const extendedAssetsStatus = await checkExtendedAssets(version);
      if (!extendedAssetsStatus.containerImage.available) {
        console.error(chalk.red(`Container image v${version} could not be verified.`));
        process.exit(1);
      }

      console.log(chalk.green(`\nRelease v${version} is published and complete!`));

      if (extendedAssetsStatus) {
        // Get core and additional assets based on the new configuration
        const coreAssets = [
          'containerImage',
          'homebrew',
          'winget',
          'chocolatey',
          'flatpak',
          'dockerExtension',
        ];
        const additionalAssets = ['helm', 'minikube'];

        const coreExtendedComplete = coreAssets.every(
          key => extendedAssetsStatus[key as keyof typeof extendedAssetsStatus]?.available
        );

        const additionalAssetsComplete = additionalAssets.every(
          key => extendedAssetsStatus[key as keyof typeof extendedAssetsStatus]?.available
        );

        if (coreExtendedComplete && additionalAssetsComplete) {
          console.log(chalk.green('✅ All extended assets are available'));
        } else if (coreExtendedComplete) {
          console.log(chalk.green('✅ Core extended assets are available'));
          console.log(
            chalk.yellow('ℹ️  Some additional assets (Helm/Minikube) may still be processing')
          );
        } else {
          console.log(
            chalk.yellow('⚠️  Some extended assets may still be processing or unavailable')
          );
        }
      }
    }
  } catch (error) {
    console.error(chalk.red('Error checking release:'));
    console.error(error);
    process.exit(1);
  }
}

/**
 * Verifies the canonical versioned container image for a published
 * prerelease and reports a warning when it is unavailable.
 *
 * @param version Prerelease version without the `v` prefix.
 * @param checkImage Verifier that takes the unprefixed version and reports whether its image verifies.
 * @returns Whether the image passed verification.
 */
export async function checkPrereleaseContainerImage(
  version: string,
  checkImage: (version: string) => Promise<boolean> = checkContainerImage
): Promise<boolean> {
  console.log(chalk.blue('\nChecking versioned prerelease container image...'));
  const available = await checkImage(version);
  if (available) {
    console.log(chalk.green(`✅ Container image v${version} is available`));
  } else {
    console.warn(
      chalk.yellow(
        `⚠️  Container image v${version} is not available. ` +
          'The prerelease image build may still be running or may have failed.'
      )
    );
  }
  return available;
}
