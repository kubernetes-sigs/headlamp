/*
 * Copyright 2026 The Kubernetes Authors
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

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const tar = require('tar');
const { test } = require('node:test');

test('real CLI processes create, package and build an offline collection without global links', async t => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-process-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const cli = path.resolve(__dirname, '../bin/headlamp-plugin.js');
  const run = args => {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: directory,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        HOME: directory,
        USERPROFILE: directory,
        APPDATA: directory,
        LOCALAPPDATA: directory,
        XDG_CONFIG_HOME: directory,
        XDG_DATA_HOME: directory,
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result;
  };
  run(['create', 'offline-consumer', '--noinstall']);
  const plugin = path.join(directory, 'offline-consumer');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(plugin, 'package.json'), 'utf8')).name,
    'offline-consumer'
  );
  assert.ok(!fs.existsSync(path.join(plugin, 'node_modules')));
  fs.mkdirSync(path.join(plugin, 'dist'));
  fs.writeFileSync(path.join(plugin, 'dist/main.js'), 'export const fixture = true;');
  run(['extract', plugin, path.join(directory, 'extracted')]);
  assert.equal(
    fs.readFileSync(path.join(directory, 'extracted/offline-consumer/main.js'), 'utf8'),
    'export const fixture = true;'
  );
  const result = run(['package', plugin, path.join(directory, 'archives')]);
  const archive = path.join(directory, 'archives/offline-consumer-0.1.0.tar.gz');
  assert.ok(
    result.stdout.includes(
      crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
    )
  );
  const unpacked = path.join(directory, 'unpacked');
  fs.mkdirSync(unpacked);
  await tar.x({ cwd: unpacked, file: archive, gzip: true });
  assert.equal(
    fs.readFileSync(path.join(unpacked, 'offline-consumer/main.js'), 'utf8'),
    'export const fixture = true;'
  );
  const collection = path.join(directory, 'collection');
  for (const name of ['one', 'two']) {
    const folder = path.join(collection, name);
    fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    fs.writeFileSync(path.join(folder, 'src/index.tsx'), `export const identity = "${name}";`);
  }
  run(['build', collection]);
  for (const name of ['one', 'two']) {
    const output = fs.readFileSync(path.join(collection, name, 'dist/main.js'));
    const compressed = fs.readFileSync(path.join(collection, name, 'dist/main.js.br'));
    assert.deepEqual(require('node:zlib').brotliDecompressSync(compressed), output);
    assert.match(output.toString(), new RegExp(name));
  }
});

test('plugin management CLI commands return accurate exit statuses on errors and no-op updates', t => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-pm-exit-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  const cli = path.resolve(__dirname, '../bin/headlamp-plugin.js');
  const installed = path.join(directory, 'installed');
  fs.mkdirSync(installed);

  const run = (args, expectedStatus, preload) => {
    const nodeArgs = preload ? ['--require', preload, cli, ...args] : [cli, ...args];
    const result = spawnSync(process.execPath, nodeArgs, {
      cwd: directory,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        ...process.env,
        HOME: directory,
        USERPROFILE: directory,
        APPDATA: directory,
        LOCALAPPDATA: directory,
        XDG_CONFIG_HOME: directory,
        XDG_DATA_HOME: directory,
      },
    });
    if (result.error) throw result.error;
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
    return result;
  };

  // Single-URL install failure exits 1 in both verbose and quiet modes.
  const failFetch = path.join(directory, 'fail-fetch.cjs');
  fs.writeFileSync(
    failFetch,
    "global.fetch = async () => { throw new Error('Fixture metadata failure'); };\n"
  );
  for (const extra of [[], ['--quiet']]) {
    run(
      [
        'install',
        'https://artifacthub.io/packages/headlamp/example/example',
        '--folderName',
        installed,
        ...extra,
      ],
      1,
      failFetch
    );
  }

  // Bulk config install failure exits 1 when not watching.
  const missingConfig = path.join(directory, 'missing-plugins.yaml');
  assert.match(
    run(['install', '--config', missingConfig, '--folderName', installed], 1).stderr,
    /Installation failed/
  );

  // Missing plugin update and uninstall exit 1 in both verbose and quiet modes.
  for (const extra of [[], ['--quiet']]) {
    assert.match(run(['update', 'missing', installed, ...extra], 1).stderr, /Plugin not found/);
    assert.match(
      run(['uninstall', 'missing', '--folderName', installed, ...extra], 1).stderr,
      /Plugin not found/
    );
  }

  // Up-to-date plugin update exits 0 in both verbose and quiet modes.
  const keeper = path.join(installed, 'keeper');
  fs.mkdirSync(keeper, { recursive: true });
  fs.writeFileSync(path.join(keeper, 'main.js'), '// keeper');
  fs.writeFileSync(
    path.join(keeper, 'package.json'),
    JSON.stringify({
      name: 'keeper',
      version: '1.0.0',
      isManagedByHeadlampPlugin: true,
      artifacthub: {
        title: 'Keeper',
        url: 'https://artifacthub.io/packages/headlamp/example/keeper',
        version: '1.0.0',
      },
    })
  );
  const upToDateFetch = path.join(directory, 'up-to-date-fetch.cjs');
  fs.writeFileSync(
    upToDateFetch,
    [
      'global.fetch = async () => new Response(JSON.stringify({',
      "  package_id: '11111111-1111-4111-8111-111111111111',",
      "  name: 'keeper', version: '1.0.0',",
      "  repository: { repository_id: '22222222-2222-4222-8222-222222222222', name: 'example' },",
      "  data: { 'headlamp/plugin/archive-url': 'https://github.com/example/keeper/releases/download/v1/keeper.tar.gz', 'headlamp/plugin/archive-checksum': '0'.repeat(64) }",
      '}), { status: 200 });',
    ].join('\n')
  );
  assert.match(
    run(['update', 'keeper', installed], 0, upToDateFetch).stdout,
    /No updates available/
  );
  const quietUpToDate = run(['update', 'keeper', installed, '--quiet'], 0, upToDateFetch);
  assert.equal(quietUpToDate.stdout, '');
  assert.equal(quietUpToDate.stderr, '');

  // List failure exits 1 cleanly in both table and JSON modes.
  const notADir = path.join(directory, 'not-a-dir');
  fs.writeFileSync(notADir, 'not a directory');
  assert.match(run(['list', '--folderName', notADir], 1).stderr, /error:/);
  const jsonListErr = run(['list', '--folderName', notADir, '--json'], 1);
  assert.match(jsonListErr.stderr, /error:/);
  assert.equal(jsonListErr.stdout, '');
});
