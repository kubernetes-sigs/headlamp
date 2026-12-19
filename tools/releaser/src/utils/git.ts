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
  const expectedTemplatesPath = path.join(repoRoot, 'charts', 'headlamp', 'tests', 'expected_templates');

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

/** Pin both the tag object to push and the commit its release binaries must come from. */
export function releaseTagTarget(version: string): { object: string; commit: string } {
  /** Resolve one exact Git object or fail rather than substituting the current checkout. */
  const resolve = (ref: string) =>
    execFileSync('git', ['rev-parse', '--verify', ref], { encoding: 'utf8' }).trim();
  const object = resolve(`refs/tags/v${version}`);
  return { object, commit: resolve(`${object}^{commit}`) };
}

const remoteName = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/** Check the effective URLs, including Git's push-only URLs and rewrite rules. */
function matchesReleaseRepository(remote: string): boolean {
  const github = /^(?:git@github\.com:|(?:https:\/\/|ssh:\/\/git@)github\.com\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;
  for (const flags of [[], ['--push']]) {
    const urls = execFileSync('git', ['remote', 'get-url', '--all', ...flags, '--', remote], {
      encoding: 'utf8'
    }).trim().split(/\r?\n/);
    if (urls.some(url => github.exec(url)?.[1].toLowerCase() !== repository().toLowerCase())) return false;
  }
  return true;
}

/** Never guess between aliases or fall back to origin when --repo selects a different target. */
export function findReleaseRemote(): string {
  const remotes = execFileSync('git', ['remote'], { encoding: 'utf8' }).split(/\r?\n/);
  const matches = remotes.filter(name => remoteName.test(name) && matchesReleaseRepository(name));
  if (!matches.length) {
    throw new Error(`No Git remote fetches and pushes only ${repository()}. Check git remote -v.`);
  }
  if (matches.length > 1) {
    throw new Error(`Multiple Git remotes match ${repository()}: ${matches.join(', ')}. Choose one with --remote <name>.`);
  }
  return matches[0];
}

/** Recheck the selected remote immediately before pushing. */
export function validateReleaseRemote(remote: string): void {
  if (!remoteName.test(remote)) {
    throw new Error(`Invalid release remote name "${remote}". Use --repo owner/name for a GitHub repository, not --remote.`);
  }
  if (!matchesReleaseRepository(remote)) {
    throw new Error(`Remote "${remote}" must fetch and push only ${repository()}. Select the correct remote with --remote (for example, --remote upstream).`);
  }
}

/** Push the pinned local commit without force and return the SHA the builds must use. */
export function pushReleaseBranch(version: string, remote: string): string {
  const branch = `hl-rc-${version}`;
  if (!isValidVersion(version) || getCurrentBranch() !== branch) {
    throw new Error(`Check out the release branch ${branch} before pushing it.`);
  }
  validateReleaseRemote(remote);
  const ref = `refs/heads/${branch}`;
  const commit = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
  execFileSync('git', ['push', '--no-follow-tags', '--', remote, `${commit}:${ref}`], {
    stdio: 'inherit'
  });
  // A raw SHA refspec cannot set branch tracking through git push -u.
  execFileSync('git', ['config', '--local', `branch.${branch}.remote`, remote]);
  execFileSync('git', ['config', '--local', `branch.${branch}.merge`, ref]);
  return commit;
}

/** Push the exact tag checked before publication even if the local ref moves. */
export function pushTag(version: string, object: string, remote: string): void {
  if (!isValidVersion(version)) throw new Error(`Invalid release version "${version}".`);
  validateReleaseRemote(remote);
  execFileSync('git', ['push', '--no-follow-tags', '--', remote, `${object}:refs/tags/v${version}`], { stdio: 'inherit' });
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
