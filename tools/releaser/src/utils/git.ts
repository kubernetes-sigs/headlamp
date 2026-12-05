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

const RELEASE_PATHS = [
  'app/package.json',
  'app/package-lock.json',
  'charts/headlamp/Chart.yaml',
  'charts/headlamp/tests/expected_templates',
] as const;

export interface GitStatusEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  originalPath?: string;
}

export function isReleaseManagedPath(repoRelativePath: string): boolean {
  return (
    repoRelativePath === 'app/package.json' ||
    repoRelativePath === 'app/package-lock.json' ||
    repoRelativePath === 'charts/headlamp/Chart.yaml' ||
    repoRelativePath === 'charts/headlamp/tests/expected_templates' ||
    repoRelativePath.startsWith('charts/headlamp/tests/expected_templates/')
  );
}

export function getGitStatusEntries(repoRoot: string): GitStatusEntry[] {
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall', '--', ...RELEASE_PATHS], {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const tokens = raw.split('\0');
  const entries: GitStatusEntry[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) {
      continue;
    }

    const indexStatus = token[0];
    const worktreeStatus = token[1];
    const entryPath = token.slice(3);
    const entry: GitStatusEntry = {
      indexStatus,
      worktreeStatus,
      path: entryPath,
    };

    if (
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      worktreeStatus === 'R' ||
      worktreeStatus === 'C'
    ) {
      const originalPath = tokens[i + 1];
      if (originalPath) {
        entry.originalPath = originalPath;
        i += 1;
      }
    }

    entries.push(entry);
  }

  return entries;
}

export function getStagedPaths(entries: GitStatusEntry[]): string[] {
  return entries
    .filter(entry => entry.indexStatus !== ' ' && entry.indexStatus !== '?')
    .map(entry => entry.path);
}

export function assertNoStagedChanges(repoRoot: string): void {
  for (const operation of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    const marker = execFileSync('git', ['rev-parse', '--git-path', operation], {
      cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
    if (fs.existsSync(path.resolve(repoRoot, marker))) {
      throw new Error(`A Git ${operation === 'MERGE_HEAD' ? 'merge' : 'operation'} is in progress (${operation}). Finish or abort it before continuing the release.`);
    }
  }
  const stagedPaths = execFileSync('git', ['diff', '--cached', '--ignore-submodules=none', '--name-only', '-z'], {
    cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\0').filter(Boolean);
  if (stagedPaths.length > 0) {
    throw new Error(
      `Staged changes detected in git index (${stagedPaths.join(', ')}). ` +
        'Finish handling your staged work (commit or unstage it) and retry.'
    );
  }
}

export function assertCleanReleasePreflight(repoRoot: string): void {
  assertNoStagedChanges(repoRoot);

  const flagged = execFileSync('git', ['ls-files', '-v', '-z', '--', ...RELEASE_PATHS], {
    cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\0').filter(entry => entry && (entry[0] === 'S' || /[a-z]/.test(entry[0])));
  if (flagged.length > 0) {
    throw new Error(`Release-managed index flags can hide edits (${flagged.map(entry => entry.slice(2)).join(', ')}). Clear assume-unchanged and skip-worktree flags before continuing.`);
  }
  const entries = getGitStatusEntries(repoRoot);
  const conflictingReleasePaths = entries
    .filter(
      entry =>
        isReleaseManagedPath(entry.path) ||
        (entry.originalPath !== undefined && isReleaseManagedPath(entry.originalPath))
    )
    .map(entry => entry.path);

  const ignoredReleasePaths = execFileSync(
    'git', ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...RELEASE_PATHS],
    { cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).split('\0').filter(Boolean);
  conflictingReleasePaths.push(...ignoredReleasePaths);

  if (conflictingReleasePaths.length > 0) {
    throw new Error(
      `Existing changes detected in release-managed paths (${conflictingReleasePaths.join(', ')}). ` +
        'Finish or back up these changes before starting a release so they are not overwritten or swept into the release commit.'
    );
  }
}

export function commitVersionChange(version: string): void {
  if (!isValidVersion(version)) {
    console.error(`Error: Invalid semantic version format "${version}".`);
    process.exit(1);
  }

  const repoRoot = getRepoRoot();

  try {
    assertNoStagedChanges(repoRoot);

    execFileSync('git', ['add', '--', ...RELEASE_PATHS], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
    execFileSync('git', ['commit', '--signoff', '-m', `releaser: bump version to ${version}`], {
      cwd: repoRoot,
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

export function pushTag(version: string): void {
  if (!isValidVersion(version)) {
    console.error(`Error: Invalid semantic version format "${version}".`);
    process.exit(1);
  }

  try {
    execFileSync('git', ['push', 'origin', `v${version}`], { stdio: 'inherit' });
  } catch (error) {
    console.error(`Error: Failed to push tag v${version} to origin`);
    console.error(error);
    process.exit(1);
  }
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
