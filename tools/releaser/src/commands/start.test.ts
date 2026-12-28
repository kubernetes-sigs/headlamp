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
import { test } from 'node:test';
import { Command } from 'commander';
import { startRelease } from './start.js';

const releaseBranch = 'hl-rc-1.2.3';
const scenarios = [
  { name: 'creates a new release branch', existing: false, current: 'original', skip: false },
  {
    name: 'continues on the expected release branch',
    existing: true,
    current: releaseBranch,
    skip: false,
  },
  {
    name: 'refuses an existing release branch from an unrelated branch',
    existing: true,
    current: 'original',
    skip: false,
  },
  {
    name: '--no-branch preserves the current branch',
    existing: false,
    current: 'original',
    skip: true,
  },
  {
    name: '--no-branch permits an unrelated branch when the release branch exists',
    existing: true,
    current: 'original',
    skip: true,
  },
];

for (const scenario of scenarios) {
  test(`start ${scenario.name}`, t => {
    const originalCwd = process.cwd();
    const temporaryRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'releaser-start-'));
    const git = (...args: string[]) =>
      execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
    try {
      process.chdir(temporaryRepo);
      git('init', '-q', '--initial-branch=original');
      fs.mkdirSync('app');
      const packagePath = path.join(temporaryRepo, 'app', 'package.json');
      const originalPackage = JSON.stringify({ version: '1.0.0' }) + '\n';
      fs.writeFileSync(packagePath, originalPackage);
      git('add', 'app/package.json');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-q',
        '-m',
        'Initial fixture'
      );
      if (scenario.existing) git('branch', releaseBranch);
      if (scenario.current !== 'original') git('checkout', '-q', scenario.current);

      t.mock.method(console, 'log', () => {});
      const errors = t.mock.method(console, 'error', () => {});
      const stopped = new Error('Stopped before release file updates');
      const exit = t.mock.method(process, 'exit', () => {
        throw stopped;
      });
      // Stop at the first write so allowed paths cannot run npm, make or commit.
      const write = t.mock.method(fs, 'writeFileSync', () => {
        throw stopped;
      });
      const read = t.mock.method(fs, 'readFileSync');
      const command = new Command()
        .argument('<release-version>')
        .option('--no-branch')
        .action(startRelease);
      assert.throws(
        () => command.parse(['1.2.3', ...(scenario.skip ? ['--no-branch'] : [])], { from: 'user' }),
        error => error === stopped
      );

      const refused = scenario.existing && scenario.current !== releaseBranch && !scenario.skip;
      assert.equal(write.mock.callCount(), refused ? 0 : 1);
      assert.equal(
        read.mock.calls.filter(call => call.arguments[0] === packagePath).length,
        refused ? 0 : 1
      );
      if (refused) {
        const diagnostics = errors.mock.calls.map(call => call.arguments.join(' ')).join('\n');
        assert.match(diagnostics, /already exists/);
        assert.match(diagnostics, /current branch is original/);
        assert.match(diagnostics, /git checkout hl-rc-1\.2\.3/);
        assert.match(diagnostics, /--no-branch/);
      }
      assert.deepEqual(exit.mock.calls[0].arguments, [1]);
      assert.equal(
        git('branch', '--show-current'),
        scenario.skip || scenario.existing ? scenario.current : releaseBranch
      );
      assert.equal(fs.readFileSync(packagePath, 'utf8'), originalPackage);
      assert.equal(git('status', '--porcelain'), '');
      assert.equal(git('rev-list', '--count', 'HEAD'), '1');
    } finally {
      process.chdir(originalCwd);
      fs.rmSync(temporaryRepo, { recursive: true, force: true });
    }
  });
}
