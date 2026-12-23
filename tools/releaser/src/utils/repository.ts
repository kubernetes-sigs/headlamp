// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

/** The only repository treated as a production release target. */
export const upstream = 'kubernetes-sigs/headlamp';
/** Live owner and repository name used in GitHub API requests after selection. */
export let [OWNER, REPO] = upstream.split('/');

/**
 * Identify the target for release links and workflow identities.
 *
 * @returns The selected repository in `owner/name` form.
 */
export function repository(): string {
  return `${OWNER}/${REPO}`;
}

/**
 * Distinguish practice releases from production regardless of repository name casing.
 *
 * @returns True for every target other than the upstream repository.
 */
export function isPractice(): boolean {
  return repository().toLowerCase() !== upstream;
}

/**
 * Set the release target once at the CLI or workflow boundary. Actions requires
 * `GITHUB_REPOSITORY`; outside Actions the default is upstream if neither input is set.
 *
 * @param requested Optional `owner/name` from `--repo`; must agree with `GITHUB_REPOSITORY` when set.
 */
export function selectRepository(requested?: string): void {
  const context = process.env.GITHUB_REPOSITORY;
  if (process.env.GITHUB_ACTIONS === 'true' && !context) {
    throw new Error('Missing GITHUB_REPOSITORY in GitHub Actions.');
  }
  const target = context ?? requested ?? upstream;
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i.test(target) ||
    /\/\.{1,2}$|\.git$/i.test(target)
  ) {
    throw new Error(`Invalid release repository "${target}". Expected owner/name.`);
  }
  if (requested !== undefined && requested.toLowerCase() !== target.toLowerCase()) {
    throw new Error(`--repo ${requested} conflicts with GITHUB_REPOSITORY=${target}.`);
  }
  [OWNER, REPO] = (target.toLowerCase() === upstream ? upstream : target).split('/');
}
