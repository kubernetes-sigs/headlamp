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

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import {
  assertCleanReleasePreflight,
  assertNoStagedChanges,
  commitVersionChange,
  createReleaseTag,
  getGitStatusEntries,
  isReleaseTagSigned,
} from './git.js';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf-8', stdio: 'pipe' });

describe('release tag signing', () => {
  const originalCwd = process.cwd();
  let tmp: string;

  before(() => {
    // Keep the tests independent of the developer's own git configuration.
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'releaser-test-'));
    const key = path.join(tmp, 'signing-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);

    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    process.chdir(repo);
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'gpg.format', 'ssh');
    git('config', 'user.signingkey', `${key}.pub`);
    git('config', 'gpg.ssh.allowedSignersFile', path.join(tmp, 'allowed_signers'));
    fs.writeFileSync(
      path.join(tmp, 'allowed_signers'),
      `test@example.com ${fs.readFileSync(`${key}.pub`, 'utf-8')}`
    );
    git('commit', '-q', '--allow-empty', '-m', 'init');
  });

  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('signs release tags by default', () => {
    createReleaseTag('1.0.0');
    assert.equal(isReleaseTagSigned('1.0.0'), true);
    assert.doesNotThrow(() => git('tag', '-v', 'v1.0.0'));
  });

  it('creates an unsigned annotated tag when signing is turned off', () => {
    createReleaseTag('1.1.0', false);
    assert.equal(git('cat-file', '-t', 'v1.1.0').trim(), 'tag');
    assert.equal(isReleaseTagSigned('1.1.0'), false);
  });

  it('does not treat lightweight tags as signed', () => {
    git('tag', 'v1.2.0');
    assert.equal(isReleaseTagSigned('1.2.0'), false);
  });

  it('does not treat a lightweight tag on a signed commit as signed', () => {
    git('commit', '-q', '--allow-empty', '-S', '-m', 'signed commit');
    git('tag', 'v1.3.0');
    assert.equal(isReleaseTagSigned('1.3.0'), false);
  });

  it('does not treat a missing tag as signed', () => {
    assert.equal(isReleaseTagSigned('9.9.9'), false);
  });
});

describe('commitVersionChange staged-change guard', () => {
  const originalCwd = process.cwd();
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const originalNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  let tmp: string;
  let repo: string;

  const gitInRepo = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' });

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'releaser-git-guard-'));
    const emptyConfig = path.join(tmp, 'empty-gitconfig');
    fs.writeFileSync(emptyConfig, '');
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';

    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    process.chdir(repo);
    gitInRepo('init', '-q', '--initial-branch=main');
    gitInRepo('config', 'user.name', 'Test');
    gitInRepo('config', 'user.email', 'test@example.com');
    fs.mkdirSync(path.join(repo, 'app'));
    fs.mkdirSync(path.join(repo, 'charts', 'headlamp', 'tests', 'expected_templates'), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(repo, 'app', 'package.json'),
      JSON.stringify({ version: '1.0.0' }) + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'app', 'package-lock.json'),
      JSON.stringify({ version: '1.0.0' }) + '\n'
    );
    fs.writeFileSync(
      path.join(repo, 'charts', 'headlamp', 'Chart.yaml'),
      'version: 1.0.0\nappVersion: 1.0.0\n'
    );
    fs.writeFileSync(
      path.join(repo, 'charts', 'headlamp', 'tests', 'expected_templates', 'deploy.yaml'),
      'version: 1.0.0\n'
    );
    fs.writeFileSync(path.join(repo, 'unrelated file.txt'), 'initial\n');
    gitInRepo('add', '.');
    gitInRepo('commit', '-q', '-m', 'init');
  });

  after(() => {
    process.chdir(originalCwd);
    if (originalGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
    }
    if (originalNoSystem === undefined) {
      delete process.env.GIT_CONFIG_NOSYSTEM;
    } else {
      process.env.GIT_CONFIG_NOSYSTEM = originalNoSystem;
    }
  });

  for (const marker of ['CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    it(`rejects active ${marker} with no staged diff`, () => {
      const target = path.resolve(repo, gitInRepo('rev-parse', '--git-path', marker).trim());
      if (marker.endsWith('HEAD')) fs.writeFileSync(target, gitInRepo('rev-parse', 'HEAD'));
      else fs.mkdirSync(target);
      assert.throws(() => assertNoStagedChanges(repo), /operation is in progress/);
      assert.throws(() => assertCleanReleasePreflight(repo), /operation is in progress/);
      assert.ok(fs.existsSync(target));
    });
  }
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    it(`rejects hidden edits marked ${flag}`, () => {
      gitInRepo('update-index', `--${flag}`, 'app/package.json');
      fs.writeFileSync('app/package.json', 'local edit');
      assert.throws(() => assertCleanReleasePreflight(repo), /index flags can hide edits/);
      assert.equal(fs.readFileSync('app/package.json', 'utf8'), 'local edit');
    });
  }
  it('rejects staged gitlinks hidden by diff.ignoreSubmodules', () => {
    const head = gitInRepo('rev-parse', 'HEAD').trim();
    gitInRepo('update-index', '--add', '--cacheinfo', `160000,${head},submodule`);
    gitInRepo('config', 'diff.ignoreSubmodules', 'all');
    assert.throws(() => assertNoStagedChanges(repo), /Staged changes.*submodule/);
  });

  it('rejects direct invocation with staged unrelated changes before git add', t => {
    try {
      const stagedPath = path.join(repo, 'unrelated file.txt');
      fs.writeFileSync(stagedPath, 'staged content\n');
      gitInRepo('add', 'unrelated file.txt');
      fs.writeFileSync(
        path.join(repo, 'app', 'package.json'),
        JSON.stringify({ version: '1.2.3' }) + '\n'
      );

      const headBefore = gitInRepo('rev-parse', 'HEAD').trim();
      const cachedDiffBefore = gitInRepo('diff', '--cached', '--binary');

      const errors = t.mock.method(console, 'error', () => {});
      const stopped = new Error('exit');
      const exit = t.mock.method(process, 'exit', () => {
        throw stopped;
      });

      assert.throws(() => commitVersionChange('1.2.3'), error => error === stopped);
      assert.deepEqual(exit.mock.calls[0].arguments, [1]);
      assert.match(
        errors.mock.calls.map(c => c.arguments.join(' ')).join('\n'),
        /unrelated file\.txt/
      );
      assert.equal(gitInRepo('rev-parse', 'HEAD').trim(), headBefore);
      assert.equal(gitInRepo('diff', '--cached', '--binary'), cachedDiffBefore);
      assert.equal(fs.readFileSync(stagedPath, 'utf-8'), 'staged content\n');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('commits only release paths when index is clean', t => {
    try {
      t.mock.method(console, 'log', () => {});
      fs.writeFileSync(
        path.join(repo, 'app', 'package.json'),
        JSON.stringify({ version: '1.2.3' }) + '\n'
      );
      fs.writeFileSync(path.join(repo, 'unrelated file.txt'), 'unstaged\n');
      fs.writeFileSync(path.join(repo, 'untracked note.txt'), 'untracked\n');

      commitVersionChange('1.2.3');

      const committed = gitInRepo(
        'diff-tree',
        '--no-commit-id',
        '--name-status',
        '-r',
        '-z',
        'HEAD'
      );
      assert.equal(committed, 'M\0app/package.json\0');
      assert.equal(fs.readFileSync(path.join(repo, 'unrelated file.txt'), 'utf-8'), 'unstaged\n');
      assert.equal(fs.readFileSync(path.join(repo, 'untracked note.txt'), 'utf-8'), 'untracked\n');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('parses filenames with spaces using NUL-delimited git status', () => {
    try {
      fs.writeFileSync(
        path.join(repo, 'charts', 'headlamp', 'tests', 'expected_templates', 'extra file.yaml'),
        'extra\n'
      );
      const entries = getGitStatusEntries(repo);
      assert.ok(
        entries.some(
          e =>
            e.path === 'charts/headlamp/tests/expected_templates/extra file.yaml' &&
            e.indexStatus === '?'
        )
      );
      assert.throws(() => assertCleanReleasePreflight(repo), /extra file\.yaml/);
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
