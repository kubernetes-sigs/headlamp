// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { expectedReleaseName } from '../utils/github.js';
import { upstream } from '../utils/repository.js';
import { isPrereleaseVersion } from '../utils/version.js';
import { env, githubText, output, releaseVersion, step } from './common.js';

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

await step({
  /** Flathub tracks stable upstream builds, not a candidate or a practice release. */
  'draft-name': () => {
    const version = releaseVersion();
    output('name', expectedReleaseName(version));
    output(
      'flatpak',
      env('GITHUB_REPOSITORY') === upstream && !isPrereleaseVersion(version)
        ? ':penguin:  [Flatpak / Linux (AMD64)](https://flathub.org/apps/details/io.kinvolk.Headlamp)'
        : ''
    );
  },
  'check-draft': checkDraft,
});
