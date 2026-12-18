// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { expectedReleaseName } from '../utils/github.js';
import { env, githubText, output, releaseVersion, step } from './common.js';

/** Check both protected display names and canonical tags across all pages, including drafts. */
function checkDraft(): void {
  const ids = githubText(`repos/${env('GITHUB_REPOSITORY')}/releases`, '--paginate',
    '--jq', '.[] | select(.tag_name == env.RELEASE_TAG or .name == env.RELEASE_DISPLAY_NAME) | .id');
  if (ids) throw new Error(`A release for ${env('RELEASE_TAG')} already exists. Refusing to overwrite its notes.`);
}

await step({
  'draft-name': () => output('name', expectedReleaseName(releaseVersion())),
  'check-draft': checkDraft,
});
