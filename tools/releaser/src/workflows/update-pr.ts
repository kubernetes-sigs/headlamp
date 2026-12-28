// Copyright 2026 The Kubernetes Authors
// SPDX-License-Identifier: Apache-2.0

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { env, read, run } from './common.js';

/**
 * Stage the update and, unless unchanged or already open, commit as `GITHUB_ACTOR`,
 * push the branch and request a PR to main. If Actions cannot open PRs, write a
 * `GITHUB_REPOSITORY` comparison link to `GITHUB_STEP_SUMMARY` for manual review.
 *
 * @param component - Selects the branch naming, PR title and assignment policy.
 * @param tag - Target Headlamp release tag, including `v`.
 * @param paths - Repository paths to stage and check for changes.
 */
export function openUpdatePR(
  component: 'chart' | 'docker-extension',
  tag: string,
  paths: string[]
): void {
  const chart = component === 'chart';
  const branch = `hl-ci-update_${chart ? 'chart' : 'docker_extension'}_headlamp_${tag}`;
  const title = `Bump Headlamp version to ${tag}`;
  run('git', 'add', '--', ...paths);
  if (!read('git', 'diff', '--cached', '--name-only', '--', ...paths)) return;
  if (
    read(
      'gh',
      'pr',
      'list',
      '--head',
      branch,
      '--base',
      'main',
      '--json',
      'number',
      '--jq',
      '.[].number'
    )
  ) {
    console.log(`The ${component} update PR for ${tag} is already open.`);
    return;
  }
  const actor = env('GITHUB_ACTOR');
  run('git', 'checkout', '-b', branch);
  run(
    'git',
    '-c',
    `user.name=${actor}`,
    '-c',
    `user.email=${actor}@users.noreply.github.com`,
    'commit',
    '--signoff',
    '-m',
    `${chart ? 'charts' : 'docker-ext'}: ${title}`
  );
  run('git', 'push', '--force-with-lease', 'origin', branch);
  const result = spawnSync(
    'gh',
    [
      'pr',
      'create',
      '--title',
      `${chart ? 'chart' : 'docker-ext'}: ${title}`,
      '--base',
      'main',
      '--head',
      branch,
      ...(chart ? ['--assignee', 'joaquimrocha'] : []),
      '--body',
      'Automatically opened by CI.',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'inherit', 'pipe'] }
  );
  if (result.error) throw result.error;
  if (result.status === 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    return;
  }
  if (
    !result.stderr.includes('GitHub Actions is not permitted to create or approve pull requests')
  ) {
    const reason = result.stderr.trim() || result.signal || `exit code ${result.status}`;
    throw new Error(`Could not create ${component} PR for ${tag}: ${reason}`);
  }
  const compare = `https://github.com/${env('GITHUB_REPOSITORY')}/compare/main...${branch}`;
  const message = `GitHub Actions cannot open pull requests. Open the ${component} update PR for ${tag} from ${compare}`;
  console.log(`::warning::${message}`);
  appendFileSync(env('GITHUB_STEP_SUMMARY'), `${message}\n`);
}
