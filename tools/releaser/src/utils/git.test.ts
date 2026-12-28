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
  findReleaseRemote,
  getGitStatusEntries,
  releaseTagTarget,
  validateReleaseRemote,
} from './git.js';
import { selectRepository, upstream } from './repository.js';
import { releaseSigning } from './signing.js';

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
    assert.doesNotThrow(() => git('tag', '-v', 'v1.0.0'));
    const commit = git('rev-parse', 'HEAD').trim();
    git('commit', '-q', '--allow-empty', '-m', 'after release');
    assert.deepEqual(releaseTagTarget('1.0.0'), {
      object: git('rev-parse', 'refs/tags/v1.0.0').trim(),
      commit,
      signed: true,
    });
  });

  it('signs the version commit and pinned tag only with a unique GitHub signing key in the agent', async t => {
    const socket = path.join(tmp, 'agent');
    const env = ['SSH_AUTH_SOCK', 'GITHUB_ACTIONS', 'GITHUB_TOKEN', 'PATH', 'GIT_CONFIG_COUNT'];
    const original = new Map(env.map(name => [name, process.env[name]]));
    const agent = execFileSync('ssh-agent', ['-a', socket, '-s'], { encoding: 'utf8' });
    const pid = /SSH_AGENT_PID=(\d+)/.exec(agent);
    assert.ok(pid);
    t.after(() => {
      process.kill(Number(pid[1]));
      for (const [name, value] of original) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      git('config', 'gpg.format', 'ssh');
      git('config', 'user.signingkey', path.join(tmp, 'signing-key.pub'));
    });
    Object.assign(process.env, {
      SSH_AUTH_SOCK: socket,
      GITHUB_ACTIONS: 'false',
      GITHUB_TOKEN: 'test',
      GIT_CONFIG_COUNT: '0',
      PATH: `${tmp}${path.delimiter}${process.env.PATH}`,
    });
    const gpg = path.join(tmp, 'gpg');
    fs.writeFileSync(gpg, '#!/bin/sh\ntouch gpg-invoked\necho "sec:fixture"\n', { mode: 0o755 });
    const keys: string[] = [];
    const api = t.mock.method(globalThis, 'fetch', async (url: string) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === '/user') return Response.json({ login: 'maintainer' });
      assert.equal(endpoint, '/users/maintainer/ssh_signing_keys');
      return Response.json(keys.map(key => ({ key })));
    });
    assert.deepEqual(await releaseSigning(), {});
    git('config', '--unset', 'user.signingkey');
    git('config', '--unset', 'gpg.format');
    assert.deepEqual(await releaseSigning(), {});
    git('config', 'gpg.format', 'openpgp');
    assert.deepEqual(await releaseSigning(), {});
    git('config', '--unset', 'gpg.format');
    assert.equal(api.mock.callCount(), 0);

    const key = path.join(tmp, 'signing-key');
    const other = path.join(tmp, 'other-key');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', other]);
    execFileSync('ssh-add', ['-q', key, other]);
    assert.deepEqual(await releaseSigning(), {});
    keys.push(...[key, other].map(file => fs.readFileSync(`${file}.pub`, 'utf8')));
    await assert.rejects(releaseSigning(), /Found 2 SSH agent keys/);
    keys.pop();
    keys[0] = keys[0].split(' ', 2).join(' ') + ' GitHub comment';
    const before = git('config', '--local', '--list');
    fs.mkdirSync('app');
    fs.mkdirSync('charts/headlamp/tests/expected_templates', { recursive: true });
    fs.writeFileSync('app/package.json', '{"version":"1.0.1"}');
    fs.writeFileSync('app/package-lock.json', '{"version":"1.0.1"}');
    fs.writeFileSync('charts/headlamp/Chart.yaml', 'version: 1.0.1');
    commitVersionChange('1.0.1', await releaseSigning());
    git('verify-commit', 'HEAD');
    const commit = git('rev-parse', 'HEAD').trim();
    git('commit', '-q', '--allow-empty', '-m', 'move HEAD');
    createReleaseTag('1.0.1', true, commit, await releaseSigning());
    git('verify-tag', 'v1.0.1');
    assert.equal(releaseTagTarget('1.0.1')?.commit, commit);
    assert.equal(fs.existsSync('gpg-invoked'), false);
    assert.equal(git('config', '--local', '--list'), before);
  });

  it('signs the pinned RC commit even if HEAD has advanced since verification', () => {
    const commit = git('rev-parse', 'HEAD').trim();
    git('commit', '-q', '--allow-empty', '-m', 'later work');
    createReleaseTag('1.1.0-rc.1', true, commit);
    git('verify-tag', 'v1.1.0-rc.1');
    assert.equal(releaseTagTarget('1.1.0-rc.1')?.commit, commit);
    git('update-ref', 'refs/tags/v1.1.0-rc.2', 'refs/tags/v1.1.0-rc.1');
    assert.throws(() => releaseTagTarget('1.1.0-rc.2'), /annotated tag named v1\.1\.0-rc\.2/);
  });

  it('creates an unsigned annotation with --no-sign even when Git signs tags by default', t => {
    git('config', 'tag.gpgSign', 'true');
    t.after(() => {
      git('config', '--unset', 'tag.gpgSign');
    });
    createReleaseTag('1.1.0', false);
    assert.equal(git('cat-file', '-t', 'v1.1.0').trim(), 'tag');
    assert.equal(releaseTagTarget('1.1.0')?.signed, false);
  });

  it('does not treat lightweight tags as signed', () => {
    git('tag', 'v1.2.0');
    assert.throws(() => releaseTagTarget('1.2.0'), /annotated tag/);
  });

  it('does not treat a lightweight tag on a signed commit as signed', () => {
    git('commit', '-q', '--allow-empty', '-S', '-m', 'signed commit');
    git('tag', 'v1.3.0');
    assert.throws(() => releaseTagTarget('1.3.0'), /annotated tag/);
  });

  it('does not treat a missing tag as signed', () => {
    assert.equal(releaseTagTarget('9.9.9'), undefined);
  });

  it('accepts the canonical upstream but refuses a fork or any additional push destination', () => {
    git('remote', 'add', 'origin', 'https://github.com/example/headlamp.git');
    git('remote', 'add', 'upstream', 'git@github.com:kubernetes-sigs/headlamp.git');
    assert.throws(() => validateReleaseRemote('origin'), /--remote upstream/);
    assert.doesNotThrow(() => validateReleaseRemote('upstream'));
    git('remote', 'set-url', '--push', 'upstream', 'https://github.com/kubernetes-sigs/headlamp');
    assert.doesNotThrow(() => validateReleaseRemote('upstream'));
    git('remote', 'set-url', '--add', '--push', 'upstream', 'git@github.com:example/headlamp.git');
    assert.throws(() => validateReleaseRemote('upstream'), /must fetch and push only/);
    assert.throws(() => validateReleaseRemote('--mirror'), /Invalid release remote/);
  });

  it('accepts only the selected fork, even with several configured push URLs', t => {
    const context = process.env.GITHUB_REPOSITORY;
    t.after(() => {
      process.env.GITHUB_REPOSITORY = upstream;
      selectRepository();
      if (context === undefined) delete process.env.GITHUB_REPOSITORY;
      else process.env.GITHUB_REPOSITORY = context;
    });
    process.env.GITHUB_REPOSITORY = 'example-org/headlamp';
    selectRepository();
    git('remote', 'add', 'practice', 'https://github.com/example-org/headlamp.git');
    git('remote', 'add', 'production', 'git@github.com:kubernetes-sigs/headlamp.git');
    assert.equal(findReleaseRemote(), 'practice');
    assert.doesNotThrow(() => validateReleaseRemote('practice'));
    assert.throws(() => validateReleaseRemote('production'), /only example-org\/headlamp/);
    git('remote', 'set-url', '--push', 'practice', 'ssh://git@github.com/example-org/headlamp.git');
    assert.doesNotThrow(() => validateReleaseRemote('practice'));
    git(
      'remote',
      'set-url',
      '--add',
      '--push',
      'practice',
      'git@github.com:kubernetes-sigs/headlamp.git'
    );
    assert.throws(() => validateReleaseRemote('practice'), /only example-org\/headlamp/);
    assert.throws(() => findReleaseRemote(), /No Git remote.*example-org\/headlamp/);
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

  for (const marker of [
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
  ]) {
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

  for (const name of ['GNUmakefile', 'makefile', 'Makefile']) {
    for (const tracked of [false, true]) {
      it(`rejects ${tracked ? 'modified' : 'untracked'} ${name} without changing files`, () => {
        fs.writeFileSync(name, 'original');
        if (tracked) {
          gitInRepo('add', name);
          gitInRepo('commit', '-qm', 'Track makefile');
        }
        fs.writeFileSync(name, 'local override');
        assert.throws(() => assertCleanReleasePreflight(repo), new RegExp(name));
        assert.equal(fs.readFileSync(name, 'utf8'), 'local override');
        assert.equal(gitInRepo('diff', '--cached', '--name-only'), '');
      });
    }
  }
  for (const tracked of [false, true]) {
    it(`rejects ${tracked ? 'tracked' : 'untracked'} npm shrinkwrap`, () => {
      fs.writeFileSync('app/npm-shrinkwrap.json', '{}');
      if (tracked) {
        gitInRepo('add', 'app/npm-shrinkwrap.json');
        gitInRepo('commit', '-qm', 'Track shrinkwrap');
      }
      const before = fs.readFileSync('app/package.json', 'utf8');
      assert.throws(
        () => assertCleanReleasePreflight(repo),
        /npm-shrinkwrap.json takes precedence/
      );
      assert.equal(fs.readFileSync('app/package.json', 'utf8'), before);
      assert.equal(fs.readFileSync('app/npm-shrinkwrap.json', 'utf8'), '{}');
    });
  }

  for (const kind of ['directory', 'symlink', 'fifo']) {
    it(
      `rejects a nonregular .helmignore (${kind}) without reading it`,
      { skip: process.platform === 'win32' && kind !== 'directory' },
      () => {
        const file = 'charts/headlamp/.helmignore';
        if (kind === 'directory') fs.mkdirSync(file);
        else if (kind === 'fifo') execFileSync('mkfifo', [file]);
        else fs.symlinkSync('values.yaml', file);
        if (kind === 'fifo') {
          const script = `import assert from 'node:assert/strict';
          import { assertCleanReleasePreflight } from ${JSON.stringify(
            new URL('./git.js', import.meta.url).href
          )};
          assert.throws(() => assertCleanReleasePreflight(${JSON.stringify(
            repo
          )}), /helmignore to be a regular file/);`;
          execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            timeout: 3000,
            stdio: 'pipe',
          });
        } else {
          assert.throws(() => assertCleanReleasePreflight(repo), /helmignore to be a regular file/);
        }
      }
    );
  }
  it('matches Helm question marks by Unicode characters rather than UTF-16 units', () => {
    fs.writeFileSync('charts/headlamp/.helmignore', 'scratch-??.yaml\n');
    gitInRepo('add', 'charts/headlamp/.helmignore');
    gitInRepo('commit', '-qm', 'Ignore two-character scratch names');
    fs.mkdirSync('charts/headlamp/templates', { recursive: true });
    fs.writeFileSync('charts/headlamp/templates/scratch-🧪a.yaml', 'excluded');
    assert.doesNotThrow(() => assertCleanReleasePreflight(repo));
    fs.writeFileSync('charts/headlamp/templates/scratch-🧪.yaml', 'rendered');
    assert.throws(() => assertCleanReleasePreflight(repo), /scratch-🧪/);
  });
  it('rejects empty test-case directories which Git cannot report', () => {
    fs.mkdirSync('charts/headlamp/tests/test_cases/empty', { recursive: true });
    assert.throws(() => assertCleanReleasePreflight(repo), /test_cases\/empty/);
    assert.ok(fs.statSync('charts/headlamp/tests/test_cases/empty').isDirectory());
  });

  it('allows Helm default template dotfiles without an ignore file', () => {
    fs.mkdirSync('charts/headlamp/templates', { recursive: true });
    fs.writeFileSync('charts/headlamp/templates/.scratch', 'not rendered');
    assert.doesNotThrow(() => assertCleanReleasePreflight(repo));
  });
  it(
    'rejects symlinks in templates even when matching .helmignore',
    { skip: process.platform === 'win32' },
    () => {
      fs.writeFileSync('charts/headlamp/.helmignore', '*.tmp\n');
      gitInRepo('add', 'charts/headlamp/.helmignore');
      gitInRepo('commit', '-qm', 'Ignore tmp files');
      fs.mkdirSync('charts/headlamp/templates', { recursive: true });
      fs.symlinkSync('missing-target', 'charts/headlamp/templates/dangling.tmp');
      assert.throws(() => assertCleanReleasePreflight(repo), /templates\/dangling\.tmp/);
    }
  );
  it('still rejects tracked chart changes even if Helm ignores them', () => {
    fs.mkdirSync('charts/headlamp/templates', { recursive: true });
    fs.writeFileSync('charts/headlamp/templates/.scratch', 'original');
    gitInRepo('add', 'charts/headlamp/templates/.scratch');
    gitInRepo('commit', '-qm', 'Track hidden file');
    fs.writeFileSync('charts/headlamp/templates/.scratch', 'local change');
    assert.throws(() => assertCleanReleasePreflight(repo), /templates\/.scratch/);
  });
  it('allows ignored chart directories but not lookalike filenames', () => {
    fs.writeFileSync('charts/headlamp/.helmignore', 'cache/\n.DS_Store\n');
    gitInRepo('add', 'charts/headlamp/.helmignore');
    gitInRepo('commit', '-qm', 'Ignore chart scratch directory');
    fs.mkdirSync('charts/headlamp/templates/cache', { recursive: true });
    fs.writeFileSync('charts/headlamp/templates/cache/note', 'keep');
    assert.doesNotThrow(() => assertCleanReleasePreflight(repo));
    fs.writeFileSync('charts/headlamp/templates/xDS_Store', 'rendered');
    assert.throws(() => assertCleanReleasePreflight(repo), /xDS_Store/);
  });

  it('allows Helm-excluded scratch files while protecting direct inputs and outputs', () => {
    fs.writeFileSync('charts/headlamp/.helmignore', '.DS_Store\n*.tmp\n/cache/\n');
    fs.writeFileSync('.gitignore', '.DS_Store\n*.tmp\n');
    gitInRepo('add', '.gitignore', 'charts/headlamp/.helmignore');
    gitInRepo('commit', '-qm', 'Ignore chart scratch files');
    fs.mkdirSync('charts/headlamp/templates', { recursive: true });
    fs.writeFileSync('charts/headlamp/templates/.DS_Store', 'keep');
    fs.writeFileSync('charts/headlamp/templates/local.tmp', 'keep');
    assert.doesNotThrow(() => assertCleanReleasePreflight(repo));
    fs.writeFileSync('charts/headlamp/tests/expected_templates/local.tmp', 'output');
    assert.throws(() => assertCleanReleasePreflight(repo), /expected_templates/);
    fs.unlinkSync('charts/headlamp/tests/expected_templates/local.tmp');
    fs.mkdirSync('charts/headlamp/tests/test_cases', { recursive: true });
    fs.writeFileSync('charts/headlamp/tests/test_cases/local.tmp', 'direct input');
    assert.throws(() => assertCleanReleasePreflight(repo), /test_cases/);
  });

  it('rejects files beneath a directory blocking the lockfile path', () => {
    gitInRepo('rm', 'app/package-lock.json');
    gitInRepo('commit', '-qm', 'Remove lockfile');
    fs.mkdirSync('app/package-lock.json');
    fs.writeFileSync('app/package-lock.json/note', 'keep');
    assert.throws(() => assertCleanReleasePreflight(repo), /app\/package-lock.json\/note/);
    assert.equal(fs.readFileSync('app/package-lock.json/note', 'utf8'), 'keep');
  });
  it('rejects an empty directory occupying an untracked lockfile path', () => {
    gitInRepo('rm', 'app/package-lock.json');
    gitInRepo('commit', '-qm', 'Remove lockfile');
    fs.mkdirSync('app/package-lock.json');
    assert.throws(
      () => assertCleanReleasePreflight(repo),
      /app\/package-lock\.json must be a regular file or absent/
    );
    assert.ok(fs.statSync('app/package-lock.json').isDirectory());
  });
  for (const input of [
    'values.yaml',
    'templates/deployment.yaml',
    'tests/test_cases/custom.yaml',
  ]) {
    it(`rejects unstaged Helm input edits in ${input}`, () => {
      const file = path.join('charts/headlamp', input);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'original');
      gitInRepo('add', file);
      gitInRepo('commit', '-qm', 'Add Helm input');
      fs.writeFileSync(file, 'local change');
      assert.throws(() => assertCleanReleasePreflight(repo), /Helm inputs/);
      assert.equal(fs.readFileSync(file, 'utf8'), 'local change');
      assert.equal(gitInRepo('diff', '--cached', '--name-only'), '');
    });
  }

  it('rejects direct invocation with staged unrelated changes before git add', () => {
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

      assert.throws(() => commitVersionChange('1.2.3'), /unrelated file\.txt/);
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
