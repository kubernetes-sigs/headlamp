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
import { isPractice, repository } from './repository.js';
import type { ReleaseSigning } from './signing.js';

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
const PREFLIGHT_PATHS = [
  ...RELEASE_PATHS,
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
    releasePath =>
      repoRelativePath === releasePath || repoRelativePath.startsWith(`${releasePath}/`)
  );
}

export function getGitStatusEntries(repoRoot: string): GitStatusEntry[] {
  const raw = execFileSync(
    'git',
    ['status', '--porcelain=v1', '-z', '-uall', '--', ...PREFLIGHT_PATHS],
    {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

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
  for (const operation of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
  ]) {
    const marker = execFileSync('git', ['rev-parse', '--git-path', operation], {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trimEnd();
    if (fs.existsSync(path.resolve(repoRoot, marker))) {
      throw new Error(
        `A Git ${
          operation === 'MERGE_HEAD' ? 'merge' : 'operation'
        } is in progress (${operation}). Finish or abort it before continuing the release.`
      );
    }
  }
  const stagedPaths = execFileSync(
    'git',
    ['diff', '--cached', '--ignore-submodules=none', '--name-only', '-z'],
    {
      cwd: repoRoot,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  )
    .split('\0')
    .filter(Boolean);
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
    throw new Error(
      'Expected charts/headlamp/.helmignore to be a regular file. Restore it before starting a release.'
    );
  }
  const rules = ignoreStat
    ? fs
        .readFileSync(ignoreFile, 'utf8')
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
    : [];
  const patterns = rules.map(rule => rule.trim()).filter(rule => rule && !rule.startsWith('#'));
  // Fail closed for syntax beyond simple Helm globs rather than approximating
  // character classes, escapes or Helm's unusual negative-rule behavior.
  if (patterns.some(rule => /[!\[\]\\]/.test(rule) || rule.includes('**'))) return () => false;
  patterns.push('templates/.?*'); // Helm adds this default even without .helmignore.
  return file => {
    if (
      !file.startsWith('charts/headlamp/templates/') &&
      !file.startsWith('charts/headlamp/charts/')
    )
      return false;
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
        const expression = glob
          .split('')
          .map(char => {
            if (char === '*') return '[^/]*';
            if (char === '?') return '[^/]';
            return char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          })
          .join('');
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
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split('\0')
    .filter(entry => entry && (entry[0] === 'S' || /[a-z]/.test(entry[0])));
  if (flagged.length > 0) {
    throw new Error(
      `Release-managed index flags can hide edits (${flagged
        .map(entry => entry.slice(2))
        .join(', ')}). Clear assume-unchanged and skip-worktree flags before continuing.`
    );
  }
  const excludedChartFile = chartExclusionMatcher(repoRoot);
  const entries = getGitStatusEntries(repoRoot);
  const conflictingReleasePaths = entries
    .filter(entry => entry.indexStatus !== '?' || !excludedChartFile(entry.path))
    .map(entry => entry.path);

  const ignoredReleasePaths = execFileSync(
    'git',
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...PREFLIGHT_PATHS],
    { cwd: repoRoot, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }
  )
    .split('\0')
    .filter(Boolean);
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
      `Existing changes detected in release-managed paths or Helm inputs (${conflictingReleasePaths.join(
        ', '
      )}). ` +
        'Finish or back up these changes before starting a release so they are not overwritten or swept into the release commit.'
    );
  }

  const lockfilePath = path.join(repoRoot, 'app', 'package-lock.json');
  const lockfileStat = fs.lstatSync(lockfilePath, { throwIfNoEntry: false });
  if (lockfileStat && !lockfileStat.isFile()) {
    throw new Error(
      'app/package-lock.json must be a regular file or absent before starting a release.'
    );
  }
}

/**
 * @param version Version written to the app and chart.
 * @param signing Require a signature when supplied, in addition to the DCO sign-off.
 */
export function commitVersionChange(version: string, signing?: ReleaseSigning): void {
  if (!isValidVersion(version)) {
    console.error(`Error: Invalid semantic version format "${version}".`);
    process.exit(1);
  }

  const repoRoot = getRepoRoot();
  assertNoStagedChanges(repoRoot);

  try {
    execFileSync('git', ['add', '--', ...RELEASE_PATHS], { cwd: repoRoot, stdio: 'inherit' });
  } catch {
    throw new Error('Failed to stage version changes. Check git status and the Git error above.');
  }
  const message = `releaser: bump version to ${version}`;
  try {
    execFileSync(
      'git',
      [...signingArgs(signing), 'commit', '--signoff', ...(signing ? ['-S'] : []), '-m', message],
      { cwd: repoRoot, stdio: 'inherit' }
    );
  } catch {
    // Git reports the failure on stderr. Its command line may contain an agent public key.
    if (!signing)
      throw new Error(
        'Failed to commit version changes. Check git status and the Git error above.'
      );
    throw new Error(
      `Failed to create the signed version commit. Nothing pushed.\n` +
        `Check the Git error above and configure Git to use the intended signing key.\n` +
        `Review git diff --cached and unstage unrelated changes. Only if the staged diff is the version bump, run:\n` +
        `git commit -S --signoff -m "${message}"\n` +
        `Then resume prepare on the release branch. Retrying prepare alone will not commit staged files.`
    );
  }
}

/**
 * @param signing Optional SSH identity for this Git process only.
 * @returns Git configuration arguments; `key::` asks Git to sign through the agent.
 */
function signingArgs(signing?: ReleaseSigning): string[] {
  return signing?.sshKey
    ? ['-c', 'gpg.format=ssh', '-c', `user.signingkey=key::${signing.sshKey}`]
    : [];
}

/**
 * Create an annotated tag without replacing an existing ref.
 *
 * @param version Release version without the leading `v`.
 * @param sign Use the maintainer's configured Git signing key.
 * @param commit Pinned build commit during publication; the standalone tag command uses HEAD.
 * @param signing Command-scoped signing identity selected by publish.
 */
export function createReleaseTag(
  version: string,
  sign = true,
  commit = 'HEAD',
  signing?: ReleaseSigning
): void {
  if (!isValidVersion(version)) {
    console.error(`Error: Invalid semantic version format "${version}".`);
    process.exit(1);
  }

  try {
    execFileSync(
      'git',
      [
        ...signingArgs(signing),
        'tag',
        ...(sign ? ['-s'] : ['--no-sign', '-a']),
        '-m',
        `Release ${version}`,
        '--',
        `v${version}`,
        commit,
      ],
      {
        stdio: 'inherit',
      }
    );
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

/** Local annotated tag pinned independently of subsequent ref or checkout changes. */
interface ReleaseTag {
  /** Object ID of the annotation, not the commit it points to. */
  object: string;
  /** Direct commit target that the signed payloads must match. */
  commit: string;
  /** Signature presence only; GitHub determines whether it is verified. */
  signed: boolean;
}

/**
 * Read the name, target and signature from one ref snapshot. A lightweight
 * tag on a signed commit is not itself signed.
 *
 * @param version Version without the tag's `v` prefix.
 * @returns The annotated tag, or undefined only when the local ref is absent.
 * @throws If the tag is lightweight, names a different version or targets another tag.
 */
export function releaseTagTarget(version: string): ReleaseTag | undefined {
  const ref = `refs/tags/v${version}`;
  const result = execFileSync(
    'git',
    [
      '--no-replace-objects',
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(tag)%00%(type)%00%(object)%00%(contents:signature)',
      ref,
    ],
    { encoding: 'utf8' }
  );
  if (!result) return undefined;
  const [name, object, tag, type, commit, signature] = result.split('\0');
  if (name !== ref || tag !== `v${version}` || type !== 'commit' || !commit) {
    throw new Error(
      `Expected an annotated tag named v${version} pointing directly to a commit. Refusing to replace it.`
    );
  }
  return { object, commit, signed: Boolean(signature.trim()) };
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
 * Pin the checked-out release branch and check its committed manifest, not working-tree edits.
 *
 * @param version Unprefixed version expected in the branch name and app manifest.
 * @returns The commit SHA to build or sign.
 */
export function releaseBranchCommit(version: string): string {
  const branch = requireReleaseBranch(version);
  const ref = `refs/heads/${branch}`;
  const commit = execFileSync(
    'git',
    ['--no-replace-objects', 'rev-parse', '--verify', `${ref}^{commit}`],
    {
      encoding: 'utf8',
    }
  ).trim();
  // A failed dependency install or template build can leave an uncommitted version bump.
  const manifest = execFileSync(
    'git',
    ['--no-replace-objects', 'show', `${commit}:app/package.json`],
    {
      encoding: 'utf8',
    }
  );
  if (JSON.parse(manifest).version !== version) {
    throw new Error(
      `${branch} has no committed version bump for ${version}. Finish the bump before pushing.`
    );
  }
  return commit;
}

/**
 * Push the pinned release commit and configure branch tracking.
 *
 * @param version Unprefixed version expected in the branch name and app manifest.
 * @param remote Git remote that must point exclusively at the selected repository.
 * @param createOnly Require the remote branch to still be absent, even for a fast-forward.
 * @returns The pushed commit SHA that all desktop workflows must build.
 */
export function pushReleaseBranch(version: string, remote: string, createOnly = false): string {
  const commit = releaseBranchCommit(version);
  if (!isPractice()) {
    // Check only the object headers. GitHub verifies the signature after push, without
    // requiring maintainers to configure a local SSH allowed-signers file.
    const [headers] = execFileSync('git', ['--no-replace-objects', 'cat-file', 'commit', commit], {
      encoding: 'utf8',
    }).split('\n\n', 1);
    if (!/^gpgsig(?:-sha256)? -----BEGIN /m.test(headers)) {
      throw new Error(
        `Release commit ${commit} is unsigned. Sign the commit before retrying. Nothing pushed.`
      );
    }
  }
  validateReleaseRemote(remote);
  const branch = `hl-rc-${version}`;
  const ref = `refs/heads/${branch}`;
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
