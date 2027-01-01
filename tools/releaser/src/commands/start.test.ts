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
import { assertNoStagedChanges } from '../utils/git.js';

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

function setupReleaseFixtureRepo(t: { after: (fn: () => void) => void }, initialBranch = 'main') {
  const originalCwd = process.cwd();
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  const originalNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'releaser-start-real-'));
  const emptyConfig = path.join(tmp, 'empty-gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';

  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' });

  t.after(() => {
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  process.chdir(repo);
  git('init', '-q', `--initial-branch=${initialBranch}`);
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  const key = path.join(tmp, 'signing-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
  git('config', 'gpg.format', 'ssh');
  git('config', 'user.signingkey', key);
  fs.mkdirSync(path.join(repo, 'app'));
  fs.mkdirSync(path.join(repo, 'charts', 'headlamp', 'tests', 'expected_templates'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(repo, 'app', 'package.json'),
    JSON.stringify({ version: '1.0.0' }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(repo, 'app', 'package-lock.json'),
    JSON.stringify({ version: '1.0.0' }, null, 2) + '\n'
  );
  fs.writeFileSync(
    path.join(repo, 'charts', 'headlamp', 'Chart.yaml'),
    'name: headlamp\nversion: 1.0.0\nappVersion: 1.0.0\n'
  );
  fs.writeFileSync(
    path.join(repo, 'charts', 'headlamp', 'tests', 'expected_templates', 'deploy.yaml'),
    'version: 1.0.0\n'
  );
  fs.writeFileSync(path.join(repo, 'unrelated note.txt'), 'original\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Initial fixture');

  return { repo, git };
}

test('start rejects unrelated staged changes before branch, writes, or preparation commands', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  const unrelatedPath = path.join(repo, 'unrelated note.txt');
  fs.writeFileSync(unrelatedPath, 'staged unrelated work\n');
  git('add', 'unrelated note.txt');

  const headBefore = git('rev-parse', 'HEAD').trim();
  const branchBefore = git('branch', '--show-current').trim();
  const cachedDiffBefore = git('diff', '--cached', '--binary');
  const pkgBefore = fs.readFileSync(path.join(repo, 'app', 'package.json'), 'utf8');

  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const stopped = new Error('exit');
  const exit = t.mock.method(process, 'exit', () => {
    throw stopped;
  });

  let runCommandCalls = 0;
  assert.throws(
    () =>
      startRelease('1.2.3', {
        runCommand: () => {
          runCommandCalls += 1;
        },
      }),
    error => error === stopped
  );

  assert.deepEqual(exit.mock.calls[0].arguments, [1]);
  assert.equal(runCommandCalls, 0);
  assert.equal(git('rev-parse', 'HEAD').trim(), headBefore);
  assert.equal(git('branch', '--show-current').trim(), branchBefore);
  assert.equal(git('diff', '--cached', '--binary'), cachedDiffBefore);
  assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'staged unrelated work\n');
  assert.equal(fs.readFileSync(path.join(repo, 'app', 'package.json'), 'utf8'), pkgBefore);
  assert.match(errors.mock.calls.map(c => c.arguments.join(' ')).join('\n'), /unrelated note\.txt/);
});

test('start rejects partially staged unrelated work and preserves both index blob and working tree', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  const unrelatedPath = path.join(repo, 'unrelated note.txt');
  fs.writeFileSync(unrelatedPath, 'staged v1\n');
  git('add', 'unrelated note.txt');
  fs.writeFileSync(unrelatedPath, 'unstaged v2\n');

  const cachedDiffBefore = git('diff', '--cached', '--binary');
  const workingDiffBefore = git('diff', '--binary');

  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const stopped = new Error('exit');
  t.mock.method(process, 'exit', () => {
    throw stopped;
  });

  assert.throws(
    () =>
      startRelease('1.2.3', {
        runCommand: () => {
          throw new Error('runCommand must not execute');
        },
      }),
    error => error === stopped
  );

  assert.equal(git('diff', '--cached', '--binary'), cachedDiffBefore);
  assert.equal(git('diff', '--binary'), workingDiffBefore);
  assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'unstaged v2\n');
});

test('start rejects pre-existing changes or untracked files under release-managed paths', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  const unexpectedTemplate = path.join(
    repo,
    'charts',
    'headlamp',
    'tests',
    'expected_templates',
    'extra.yaml'
  );
  fs.writeFileSync(unexpectedTemplate, 'custom user template\n');

  const headBefore = git('rev-parse', 'HEAD').trim();
  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const stopped = new Error('exit');
  t.mock.method(process, 'exit', () => {
    throw stopped;
  });

  assert.throws(
    () =>
      startRelease('1.2.3', {
        runCommand: () => {
          throw new Error('runCommand must not execute');
        },
      }),
    error => error === stopped
  );

  assert.equal(git('rev-parse', 'HEAD').trim(), headBefore);
  assert.equal(git('branch', '--show-current').trim(), 'main');
  assert.equal(fs.readFileSync(unexpectedTemplate, 'utf8'), 'custom user template\n');
  assert.match(errors.mock.calls.map(c => c.arguments.join(' ')).join('\n'), /expected_templates/);
});

test('start succeeds with clean index and leaves unrelated unstaged and untracked files untouched', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  const unrelatedTracked = path.join(repo, 'unrelated note.txt');
  const unrelatedUntracked = path.join(repo, 'scratch notes.txt');
  fs.writeFileSync(unrelatedTracked, 'local unstaged edit\n');
  fs.writeFileSync(unrelatedUntracked, 'local untracked file\n');

  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  const executed: string[] = [];
  startRelease('1.2.3', {
    runCommand: (command, cwd) => {
      executed.push(command);
      if (command === 'npm install --package-lock=true --lockfile-version=3') {
        fs.writeFileSync(
          path.join(cwd, 'package-lock.json'),
          JSON.stringify(
            { version: '1.2.3', lockfileVersion: 3, packages: { '': { version: '1.2.3' } } },
            null,
            2
          ) + '\n'
        );
      } else if (command === 'make helm-update-template-version') {
        fs.writeFileSync(
          path.join(cwd, 'charts', 'headlamp', 'tests', 'expected_templates', 'deploy.yaml'),
          'version: 1.2.3\n'
        );
      }
    },
  });

  assert.deepEqual(executed, [
    'npm install --package-lock=true --lockfile-version=3',
    'make helm-update-template-version',
  ]);
  assert.equal(git('branch', '--show-current').trim(), 'hl-rc-1.2.3');
  const committed = git('diff-tree', '--no-commit-id', '--name-status', '-r', '-z', 'HEAD')
    .split('\0')
    .filter(Boolean);
  assert.deepEqual(committed, [
    'M',
    'app/package-lock.json',
    'M',
    'app/package.json',
    'M',
    'charts/headlamp/Chart.yaml',
    'M',
    'charts/headlamp/tests/expected_templates/deploy.yaml',
  ]);
  assert.equal(fs.readFileSync(unrelatedTracked, 'utf8'), 'local unstaged edit\n');
  assert.equal(fs.readFileSync(unrelatedUntracked, 'utf8'), 'local untracked file\n');
  const statusEntries = git('status', '--porcelain=v1', '-z').split('\0').filter(Boolean);
  assert.deepEqual(statusEntries, [' M unrelated note.txt', '?? scratch notes.txt']);
});

test('start refuses to commit if unrelated work is staged during preparation', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  const headBefore = git('rev-parse', 'HEAD').trim();
  const lateFile = path.join(repo, 'unrelated note.txt');

  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const stopped = new Error('exit');
  const exit = t.mock.method(process, 'exit', () => {
    throw stopped;
  });

  assert.throws(
    () =>
      startRelease('1.2.3', {
        runCommand: (command, cwd) => {
          if (command === 'npm install --package-lock=true --lockfile-version=3') {
            fs.writeFileSync(
              path.join(cwd, 'package-lock.json'),
              JSON.stringify({ version: '1.2.3', packages: { '': { version: '1.2.3' } } })
            );
            fs.writeFileSync(lateFile, 'staged mid-release\n');
            git('add', 'unrelated note.txt');
          } else if (command === 'make helm-update-template-version') {
            fs.writeFileSync(
              path.join(cwd, 'charts', 'headlamp', 'tests', 'expected_templates', 'deploy.yaml'),
              'version: 1.2.3\n'
            );
          }
        },
      }),
    error => error === stopped
  );

  assert.deepEqual(exit.mock.calls[0].arguments, [1]);
  assert.equal(git('rev-parse', 'HEAD').trim(), headBefore);
  assert.match(git('diff', '--cached', '--binary'), /staged mid-release/);
  assert.match(
    errors.mock.calls.map(call => call.arguments.join(' ')).join('\n'),
    /Staged changes detected/
  );
});

for (const conflict of ['merge', 'ignored template']) {
  test(`start and guard preserve repository with ${conflict}`, t => {
    const { repo, git } = setupReleaseFixtureRepo(t);
    if (conflict === 'merge') {
      git('checkout', '-q', '-b', 'side');
      git('commit', '-q', '--allow-empty', '-m', 'Side');
      git('checkout', '-q', 'main');
      git('commit', '-q', '--allow-empty', '-m', 'Main');
      git('merge', '--no-ff', '--no-commit', 'side');
      assert.equal(git('diff', '--cached'), '');
      assert.throws(() => assertNoStagedChanges(repo), /merge is in progress/);
    } else {
      fs.appendFileSync(path.join(repo, '.git', 'info', 'exclude'), '\nextra.yaml\n');
      fs.writeFileSync(
        path.join(repo, 'charts/headlamp/tests/expected_templates/extra.yaml'),
        'local note'
      );
    }
    const before = [
      git('rev-parse', 'HEAD'),
      git('branch', '--show-current'),
      git('diff', '--cached', '--binary'),
      git('diff', '--binary'),
    ];
    const pkg = fs.readFileSync('app/package.json', 'utf8');
    const stopped = new Error('exit');
    t.mock.method(process, 'exit', () => {
      throw stopped;
    });
    t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    assert.throws(
      () =>
        startRelease('1.2.3', {
          branch: false,
          runCommand: () => {
            assert.fail('preparation must not run');
          },
        }),
      error => error === stopped
    );
    assert.deepEqual(
      [
        git('rev-parse', 'HEAD'),
        git('branch', '--show-current'),
        git('diff', '--cached', '--binary'),
        git('diff', '--binary'),
      ],
      before
    );
    assert.equal(fs.readFileSync('app/package.json', 'utf8'), pkg);
    assert.match(
      errors.mock.calls.map(c => c.arguments.join(' ')).join('\n'),
      conflict === 'merge' ? /merge is in progress/ : /extra.yaml/
    );
    if (conflict === 'merge') {
      assert.equal(fs.existsSync(path.join(repo, '.git', 'MERGE_HEAD')), true);
    } else {
      assert.equal(
        fs.readFileSync('charts/headlamp/tests/expected_templates/extra.yaml', 'utf8'),
        'local note'
      );
    }
  });
}

test('preflight ignores more than one MiB of unrelated untracked paths', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  fs.mkdirSync('scratch');
  for (let i = 0; i < 9000; i++) {
    fs.writeFileSync(path.join('scratch', `${i}-${'x'.repeat(120)}`), 'note');
  }
  // Establish that the old whole-repository status query really exceeds its buffer.
  assert.throws(
    () => git('status', '--porcelain=v1', '-z', '-uall'),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOBUFS'
  );
  assert.doesNotThrow(() => assertNoStagedChanges(repo));
  // Stop before writes; reaching the first write proves preflight accepted the scratch directory.
  const stopped = new Error('first write');
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  let writes = 0;
  t.mock.method(fs, 'writeFileSync', () => {
    writes += 1;
    throw stopped;
  });
  t.mock.method(process, 'exit', () => {
    throw stopped;
  });
  assert.throws(
    () => startRelease('1.2.3', { branch: false }),
    error => error === stopped
  );
  assert.equal(writes, 1, 'preflight must reach the first release write');
  assert.equal(fs.readFileSync(path.join('scratch', `0-${'x'.repeat(120)}`), 'utf8'), 'note');
});

test('start overrides package-lock=false and lockfile-version=1 when updating the real npm lockfile', t => {
  const { repo, git } = setupReleaseFixtureRepo(t);
  fs.writeFileSync(path.join(repo, 'app/.npmrc'), 'package-lock=false\nlockfile-version=1\n');
  t.mock.method(console, 'log', () => {});
  startRelease('1.2.3', {
    runCommand: (command, cwd) => {
      if (command.startsWith('npm ')) {
        assert.equal(command, 'npm install --package-lock=true --lockfile-version=3');
        execFileSync(
          process.platform === 'win32' ? 'npm.cmd' : 'npm',
          [
            'install',
            '--package-lock=true',
            '--lockfile-version=3',
            '--ignore-scripts',
            '--offline',
          ],
          {
            cwd,
            stdio: 'pipe',
            shell: process.platform === 'win32',
          }
        );
      } else if (command === 'make helm-update-template-version') {
        fs.writeFileSync(
          path.join(cwd, 'charts', 'headlamp', 'tests', 'expected_templates', 'deploy.yaml'),
          'version: 1.2.3\n'
        );
      }
    },
  });
  const lock = JSON.parse(fs.readFileSync(path.join(repo, 'app/package-lock.json'), 'utf8'));
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.version, '1.2.3');
  assert.equal(lock.packages[''].version, '1.2.3');
  assert.equal(git('ls-tree', '--name-only', 'HEAD', 'app/.npmrc'), '');
});

for (const stale of ['unchanged', 'root package', 'dry-run']) {
  test(`start refuses a successful npm command leaving a stale ${stale} lockfile`, t => {
    const { repo, git } = setupReleaseFixtureRepo(t);
    const before = git('rev-parse', 'HEAD');
    t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    const stopped = new Error('exit');
    t.mock.method(process, 'exit', () => {
      throw stopped;
    });
    const commands: string[] = [];
    if (stale === 'dry-run') fs.writeFileSync(path.join(repo, 'app/.npmrc'), 'dry-run=true\n');
    assert.throws(
      () =>
        startRelease('1.2.3', {
          runCommand: (command, cwd) => {
            commands.push(command);
            if (stale === 'dry-run') {
              execFileSync(
                process.platform === 'win32' ? 'npm.cmd' : 'npm',
                [
                  'install',
                  '--package-lock=true',
                  '--lockfile-version=3',
                  '--ignore-scripts',
                  '--offline',
                ],
                { cwd, stdio: 'pipe', shell: process.platform === 'win32' }
              );
            }
            if (stale === 'root package') {
              fs.writeFileSync(
                path.join(cwd, 'package-lock.json'),
                JSON.stringify({ version: '1.2.3', packages: { '': { version: '1.0.0' } } })
              );
            }
          },
        }),
      error => error === stopped
    );
    assert.deepEqual(commands, ['npm install --package-lock=true --lockfile-version=3']);
    assert.equal(git('rev-parse', 'HEAD'), before);
    assert.match(
      errors.mock.calls.map(call => call.arguments.join(' ')).join('\n'),
      /did not update app\/package-lock.json/
    );
  });
}

test('start refuses a successful make command leaving Helm fixtures unchanged', t => {
  const { git } = setupReleaseFixtureRepo(t);
  const before = git('rev-parse', 'HEAD');
  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const stopped = new Error('exit');
  t.mock.method(process, 'exit', () => {
    throw stopped;
  });
  const commands: string[] = [];
  assert.throws(
    () =>
      startRelease('1.2.3', {
        runCommand: (command, cwd) => {
          commands.push(command);
          if (command.startsWith('npm ')) {
            fs.writeFileSync(
              path.join(cwd, 'package-lock.json'),
              JSON.stringify({
                version: '1.2.3',
                lockfileVersion: 3,
                packages: { '': { version: '1.2.3' } },
              })
            );
          }
          // Simulate MAKEFLAGS=-n exiting 0 without updating expected_templates.
        },
      }),
    error => error === stopped
  );
  assert.deepEqual(commands, [
    'npm install --package-lock=true --lockfile-version=3',
    'make helm-update-template-version',
  ]);
  assert.equal(git('rev-parse', 'HEAD'), before);
  assert.match(
    errors.mock.calls.map(call => call.arguments.join(' ')).join('\n'),
    /Helm expected template.*was not updated to 1\.2\.3/
  );
});
