// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

export const upstream = 'kubernetes-sigs/headlamp';
export let [OWNER, REPO] = upstream.split('/');

export function repository(): string {
  return `${OWNER}/${REPO}`;
}

export function isPractice(): boolean {
  return repository().toLowerCase() !== upstream;
}

/** Resolve once at the CLI or workflow boundary. An Actions job cannot target a different repo. */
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
