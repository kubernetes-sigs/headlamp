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

// Inputs used by Helm rendering must be clean but must not be staged for release.
const PREFLIGHT_PATHS = [...RELEASE_PATHS,
  'charts/headlamp/values.yaml',
  'charts/headlamp/values.schema.json',
  'charts/headlamp/templates',
  'charts/headlamp/charts',
  'charts/headlamp/Chart.lock',
  'charts/headlamp/.helmignore',
  'charts/headlamp/tests/test_cases',
  'charts/headlamp/tests/update-version.sh',
  'GNUmakefile',
  'makefile',
  'Makefile',
];

export interface GitStatusEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  originalPath?: string;
}

export function isReleaseManagedPath(repoRelativePath: string): boolean {
  return RELEASE_PATHS.some(
    releasePath => repoRelativePath === releasePath || repoRelativePath.startsWith(`${releasePath}/`)
  );
}

export function getGitStatusEntries(repoRoot: string): GitStatusEntry[] {
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z', '-uall', '--', ...PREFLIGHT_PATHS], {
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

// Only chart-loader inputs may be exempted. The update script reads test-case
// values directly, and explicit release paths must never be hidden by Helm rules.
function chartExclusionMatcher(repoRoot: string): (file: string) => boolean {
  const ignoreFile = path.join(repoRoot, 'charts/headlamp/.helmignore');
  const ignoreStat = fs.lstatSync(ignoreFile, { throwIfNoEntry: false });
  if (ignoreStat && !ignoreStat.isFile()) {
    throw new Error('Expected charts/headlamp/.helmignore to be a regular file. Restore it before starting a release.');
  }
  const rules = ignoreStat ? fs.readFileSync(ignoreFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/) : [];
  const patterns = rules.map(rule => rule.trim()).filter(rule => rule && !rule.startsWith('#'));
  // Fail closed for syntax beyond simple Helm globs rather than approximating
  // character classes, escapes or Helm's unusual negative-rule behavior.
  if (patterns.some(rule => /[!\[\]\\]/.test(rule) || rule.includes('**'))) return () => false;
  patterns.push('templates/.?*'); // Helm adds this default even without .helmignore.
  return file => {
    if (!file.startsWith('charts/headlamp/templates/') && !file.startsWith('charts/headlamp/charts/')) return false;
    const stat = fs.lstatSync(path.join(repoRoot, file), { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink()) {
      return false;
    }
    const relative = file.slice('charts/headlamp/'.length);
  const parts = relative.split('/');
  return parts.some((_, index) => {
    const name = parts.slice(0, index + 1).join('/');
    const isDirectory = index < parts.length - 1;
    return patterns.some(pattern => {
      if (pattern.endsWith('/') && !isDirectory) return false;
      let glob = pattern.replace(/\/$/, '');
      const anchored = glob.startsWith('/') || glob.includes('/');
      glob = glob.replace(/^\//, '');
      const expression = glob.split('').map(char => {
        if (char === '*') return '[^/]*';
        if (char === '?') return '[^/]';
        return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }).join('');
      return new RegExp(`^${expression}$`, 'u').test(anchored ? name : path.posix.basename(name));
    });
  });
  };
}

export function assertCleanReleasePreflight(repoRoot: string): void {
  assertNoStagedChanges(repoRoot);

  if (fs.existsSync(path.join(repoRoot, 'app', 'npm-shrinkwrap.json'))) {
    throw new Error(
      'app/npm-shrinkwrap.json takes precedence over app/package-lock.json. ' +
        'Move it out of app before starting a release.'
    );
  }

  const flagged = execFileSync('git', ['ls-files', '-v', '-z', '--', ...PREFLIGHT_PATHS], {
    cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\0').filter(entry => entry && (entry[0] === 'S' || /[a-z]/.test(entry[0])));
  if (flagged.length > 0) {
    throw new Error(`Release-managed index flags can hide edits (${flagged.map(entry => entry.slice(2)).join(', ')}). Clear assume-unchanged and skip-worktree flags before continuing.`);
  }
  const excludedChartFile = chartExclusionMatcher(repoRoot);
  const entries = getGitStatusEntries(repoRoot);
  const conflictingReleasePaths = entries
    .filter(entry => entry.indexStatus !== '?' || !excludedChartFile(entry.path))
    .map(entry => entry.path);

  const ignoredReleasePaths = execFileSync(
    'git', ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...PREFLIGHT_PATHS],
    { cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).split('\0').filter(Boolean);
  conflictingReleasePaths.push(...ignoredReleasePaths.filter(file => !excludedChartFile(file)));

  const testCasesPath = 'charts/headlamp/tests/test_cases';
  const testCasesDir = path.join(repoRoot, testCasesPath);
  const testCasesStat = fs.lstatSync(testCasesDir, { throwIfNoEntry: false });
  if (testCasesStat) {
    if (!testCasesStat.isDirectory()) {
      throw new Error(`${testCasesPath} must be a directory before starting a release.`);
    }
    for (const entry of fs.readdirSync(testCasesDir, { withFileTypes: true })) {
      if (!entry.name.startsWith('.') && !entry.isFile()) {
        conflictingReleasePaths.push(`${testCasesPath}/${entry.name}`);
      }
    }
  }

  if (conflictingReleasePaths.length > 0) {
    throw new Error(
      `Existing changes detected in release-managed paths or Helm inputs (${conflictingReleasePaths.join(', ')}). ` +
        'Finish or back up these changes before starting a release so they are not overwritten or swept into the release commit.'
    );
  }

  const lockfilePath = path.join(repoRoot, 'app', 'package-lock.json');
  const lockfileStat = fs.lstatSync(lockfilePath, { throwIfNoEntry: false });
  if (lockfileStat && !lockfileStat.isFile()) {
    throw new Error('app/package-lock.json must be a regular file or absent before starting a release.');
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
