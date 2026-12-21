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

import { execFileSync } from 'child_process';
import path from 'path';
import fs from 'fs';
import { isValidVersion } from './version.js';
import { repository } from './repository.js';

export function getRepoRoot(): string {
  try {
    const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf-8',
    }).trim();
    return gitRoot;
  } catch (error) {
    console.error('Error: Not in a git repository');
    process.exit(1);
  }
}

export function getCurrentVersion(): string {
  const repoRoot = getRepoRoot();
  const packageJsonPath = path.join(repoRoot, 'app', 'package.json');

  try {
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
    return packageJson.version;
  } catch (error) {
    console.error('Error: Could not read package.json');
    process.exit(1);
  }
}

export function commitVersionChange(version: string): void {
  if (!isValidVersion(version)) {
    console.error(`Error: Invalid semantic version format "${version}".`);
    process.exit(1);
  }

  const repoRoot = getRepoRoot();
  const packageJsonPath = path.join(repoRoot, 'app', 'package.json');
  const packageLockJsonPath = path.join(repoRoot, 'app', 'package-lock.json');
  const chartYamlPath = path.join(repoRoot, 'charts', 'headlamp', 'Chart.yaml');
  const expectedTemplatesPath = path.join(
    repoRoot,
    'charts',
    'headlamp',
    'tests',
    'expected_templates'
  );

  try {
    execFileSync(
      'git',
      ['add', packageJsonPath, packageLockJsonPath, chartYamlPath, expectedTemplatesPath],
      { stdio: 'inherit' }
    );
    execFileSync('git', ['commit', '--signoff', '-m', `releaser: bump version to ${version}`], {
      stdio: 'inherit',
    });
  } catch (error) {
    console.error('Error: Failed to commit version change');
    console.error(error);
    process.exit(1);
  }
}

export function createReleaseTag(version: string, sign = true): void {
  if (!isValidVersion(version)) {
    console.error(`Error: Invalid semantic version format "${version}".`);
    process.exit(1);
  }

  try {
    execFileSync('git', ['tag', sign ? '-s' : '-a', `v${version}`, '-m', `Release ${version}`], {
      stdio: 'inherit',
    });
  } catch (error) {
    console.error(`Error: Failed to create tag v${version}`);
    if (sign) {
      console.error(
        'Signing requires a GPG or SSH signing key configured for git (user.signingkey, ' +
          'and gpg.format=ssh for SSH keys). See ' +
          'https://docs.github.com/en/authentication/managing-commit-signature-verification/telling-git-about-your-signing-key'
      );
    }
    process.exit(1);
  }
}

/**
 * Returns whether the local release tag is an annotated tag carrying a GPG,
 * SSH, or X.509 signature. Lightweight and unsigned annotated tags return false.
 */
export function isReleaseTagSigned(version: string): boolean {
  const ref = `refs/tags/v${version}`;
  try {
    const output = execFileSync(
      'git',
      ['for-each-ref', '--format=%(objecttype)%00%(contents:signature)', ref],
      { encoding: 'utf-8' }
    );
    const [objectType, signature = ''] = output.split('\0');
    return objectType === 'tag' && signature.trim() !== '';
  } catch {
    return false;
  }
}

/**
 * Resolve the local release tag once so a later ref change cannot redirect the push.
 *
 * @param version Version without the tag's `v` prefix.
 * @returns The exact ref target and its underlying source commit.
 */
export function releaseTagTarget(version: string): {
  /** Object ID to push; for a lightweight tag this is the commit itself. */
  object: string;
  /** Peeled commit ID that the build provenance must identify. */
  commit: string;
} {
  /**
   * Verify a Git revision without applying replacement objects.
   *
   * @param ref Fully qualified tag ref or commit-peeling expression.
   * @returns The resolved object ID without Git's trailing newline.
   */
  const resolve = (ref: string) =>
    execFileSync('git', ['--no-replace-objects', 'rev-parse', '--verify', ref], {
      encoding: 'utf8',
    }).trim();
  const object = resolve(`refs/tags/v${version}`);
  return { object, commit: resolve(`${object}^{commit}`) };
}

const remoteName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * Check the effective URLs, including Git's push-only URLs and rewrite rules.
 *
 * @param remote Local Git remote name to inspect.
 * @returns True only if every fetch and push URL identifies the selected GitHub repository.
 */
function matchesReleaseRepository(remote: string): boolean {
  const github =
    /^(?:git@github\.com:|(?:https:\/\/|ssh:\/\/git@)github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;
  for (const flags of [[], ['--push']]) {
    const urls = execFileSync('git', ['remote', 'get-url', '--all', ...flags, '--', remote], {
      encoding: 'utf8',
    })
      .trim()
      .split(/\r?\n/);
    if (urls.some(url => github.exec(url)?.[1].toLowerCase() !== repository().toLowerCase()))
      return false;
  }
  return true;
}

/**
 * Find the remote for an explicit repository selection without guessing between aliases.
 *
 * @returns The sole matching Git remote name.
 * @throws If no eligible remote matches or the operator must choose among several.
 */
export function findReleaseRemote(): string {
  const remotes = execFileSync('git', ['remote'], { encoding: 'utf8' }).split(/\r?\n/);
  const matches = remotes.filter(name => remoteName.test(name) && matchesReleaseRepository(name));
  if (!matches.length) {
    throw new Error(`No Git remote fetches and pushes only ${repository()}. Check git remote -v.`);
  }
  if (matches.length > 1) {
    throw new Error(
      `Multiple Git remotes match ${repository()}: ${matches.join(
        ', '
      )}. Choose one with --remote <name>.`
    );
  }
  return matches[0];
}

/**
 * Reject invalid remote names and destinations outside the selected repository.
 *
 * @param remote Local Git remote name, not an `owner/name` pair or URL.
 */
export function validateReleaseRemote(remote: string): void {
  if (!remoteName.test(remote)) {
    throw new Error(
      `Invalid release remote name "${remote}". Use --repo owner/name for a GitHub repository, not --remote.`
    );
  }
  if (!matchesReleaseRepository(remote)) {
    throw new Error(
      `Remote "${remote}" must fetch and push only ${repository()}. Select the correct remote with --remote (for example, --remote upstream).`
    );
  }
}

/**
 * Refuse to start a version bump with staged, unstaged or untracked changes.
 *
 * @returns The clean checkout's HEAD commit ID to recheck after confirmation.
 */
export function cleanReleaseBase(): string {
  if (
    execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' })
  ) {
    throw new Error(
      'Start from a clean worktree. Commit or stash local changes before preparing a new release.'
    );
  }
  return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
}

/**
 * Require the branch to be absent locally and remotely and the clean base to be unchanged.
 *
 * @param branch Proposed release branch name without `refs/heads/`.
 * @param remote Git remote to check for an existing branch.
 * @param base HEAD commit ID shown to the operator before confirmation.
 */
export function requireNewReleaseBranch(branch: string, remote: string, base: string): void {
  validateReleaseRemote(remote);
  const ref = `refs/heads/${branch}`;
  if (
    execFileSync('git', ['ls-remote', '--heads', '--', remote, ref], { encoding: 'utf8' }).trim()
  ) {
    throw new Error(
      `${remote}/${branch} already exists. Fetch and check out that branch before running prepare.`
    );
  }
  if (branchExists(ref) || cleanReleaseBase() !== base) {
    throw new Error(
      'The release branch or base commit changed. Check your worktree and run prepare again.'
    );
  }
}

/**
 * Ensure the release branch is checked out here before prompting or pushing.
 *
 * @param version Unprefixed release version identifying the expected branch.
 * @returns The checked-out `hl-rc-<version>` branch name.
 */
export function requireReleaseBranch(version: string): string {
  if (!isValidVersion(version)) throw new Error(`Invalid release version "${version}".`);
  const branch = `hl-rc-${version}`;
  const current = getCurrentBranch();
  if (current !== branch) {
    if (!branchExists(`refs/heads/${branch}`)) {
      throw new Error(
        `Local release branch ${branch} no longer exists. Run prepare again from the intended base commit.`
      );
    }
    const worktree = execFileSync('git', ['branch', '--list', '--format=%(worktreepath)', branch], {
      encoding: 'utf8',
    }).trim();
    const hint = worktree ? `Run prepare from ${worktree}.` : `Run 'git switch ${branch}' first.`;
    throw new Error(`Expected ${branch}, but this checkout is on ${current}. ${hint}`);
  }
  return branch;
}

/**
 * Check the committed app version, push the pinned commit and configure branch tracking.
 *
 * @param version Unprefixed version expected in the branch name and app manifest.
 * @param remote Git remote that must point exclusively at the selected repository.
 * @param createOnly Require the remote branch to still be absent, even for a fast-forward.
 * @returns The pushed commit SHA that all desktop workflows must build.
 */
export function pushReleaseBranch(version: string, remote: string, createOnly = false): string {
  const branch = requireReleaseBranch(version);
  validateReleaseRemote(remote);
  const ref = `refs/heads/${branch}`;
  const commit = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], {
    encoding: 'utf8',
  }).trim();
  // A failed dependency install or template build can leave an uncommitted version bump.
  const manifest = execFileSync('git', ['show', `${commit}:app/package.json`], {
    encoding: 'utf8',
  });
  if (JSON.parse(manifest).version !== version) {
    throw new Error(
      `${branch} has no committed version bump for ${version}. Finish the bump before pushing.`
    );
  }
  // An empty lease requires the remote ref to still be absent, even for a fast-forward.
  const lease = createOnly ? [`--force-with-lease=${ref}:`] : [];
  execFileSync('git', ['push', '--no-follow-tags', ...lease, '--', remote, `${commit}:${ref}`], {
    stdio: 'inherit',
  });
  // A raw SHA refspec cannot set branch tracking through git push -u.
  execFileSync('git', ['config', '--local', `branch.${branch}.remote`, remote]);
  execFileSync('git', ['config', '--local', `branch.${branch}.merge`, ref]);
  return commit;
}

/**
 * Push the exact tag checked before publication even if the local ref moves.
 *
 * @param version Unprefixed version used to form the destination tag ref.
 * @param object Object ID pinned from the local tag, not the peeled commit of an annotated tag.
 * @param remote Git remote to revalidate against the selected repository before pushing.
 */
export function pushTag(version: string, object: string, remote: string): void {
  if (!isValidVersion(version)) throw new Error(`Invalid release version "${version}".`);
  validateReleaseRemote(remote);
  execFileSync(
    'git',
    ['push', '--no-follow-tags', '--', remote, `${object}:refs/tags/v${version}`],
    { stdio: 'inherit' }
  );
}

export function branchExists(branchName: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--verify', branchName], { stdio: 'ignore' });
    return true;
  } catch (error) {
    return false;
  }
}

export function createAndCheckoutBranch(branchName: string): void {
  try {
    execFileSync('git', ['checkout', '-b', branchName], { stdio: 'inherit' });
  } catch (error) {
    console.error(`Error: Failed to create and checkout branch ${branchName}`);
    console.error(error);
    process.exit(1);
  }
}

export function getCurrentBranch(): string {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf-8',
    }).trim();
  } catch (error) {
    console.error('Error: Failed to get current branch');
    console.error(error);
    process.exit(1);
  }
}
