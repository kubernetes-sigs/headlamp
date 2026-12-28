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
  } catch {
    throw new Error('Failed to stage version changes. Check git status and the Git error above.');
  }
  const message = `releaser: bump version to ${version}`;
  try {
    execFileSync(
      'git',
      [...signingArgs(signing), 'commit', '--signoff', ...(signing ? ['-S'] : []), '-m', message],
      { stdio: 'inherit' }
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
