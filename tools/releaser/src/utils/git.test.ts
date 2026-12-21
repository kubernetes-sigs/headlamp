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
import { after, before, describe, it } from 'node:test';
import {
  createReleaseTag,
  findReleaseRemote,
  releaseTagTarget,
  validateReleaseRemote,
} from './git.js';
import { selectRepository, upstream } from './repository.js';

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
