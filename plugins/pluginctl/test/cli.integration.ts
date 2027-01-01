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

export {};

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const crypto: typeof import('node:crypto') = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { beforeEach, afterEach, test } = require('node:test');
const tar = require('tar');

const cli = path.resolve(__dirname, '../bin/pluginctl.js');
let directory = '';

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-cli-'));
  fs.mkdirSync(path.join(directory, 'tmp'));
});

afterEach(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));

function run(args: string[], status = 0, cwd = directory) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: directory,
      USERPROFILE: directory,
      APPDATA: directory,
      LOCALAPPDATA: directory,
      XDG_CONFIG_HOME: directory,
      XDG_DATA_HOME: directory,
      TMPDIR: path.join(directory, 'tmp'),
      TMP: path.join(directory, 'tmp'),
      TEMP: path.join(directory, 'tmp'),
    },
    encoding: 'utf8',
    timeout: 45000,
  });
  if (result.error) throw result.error;
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return { ...result, stderr: result.stderr, stdout: result.stdout };
}

function plugin(name = 'example', extra = {}) {
  const root = path.join(directory, 'packages', name);
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist/main.js'), `// ${name} plugin`);
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: `@example/${name}`,
      version: '1.2.3',
      ...extra,
    })
  );
  return root;
}

test('extracts one package or a directory of packages without including unrelated folders', () => {
  const first = plugin('first');
  plugin('second');
  const translation = 'locales/en/translation.json';
  fs.mkdirSync(path.join(first, 'dist', path.dirname(translation)), { recursive: true });
  fs.writeFileSync(path.join(first, 'dist', translation), '{"title":"Example"}');
  fs.mkdirSync(path.join(directory, 'packages/empty'));
  const single = path.join(directory, 'single');
  run(['extract', first + path.sep, single]);
  assert.equal(fs.readFileSync(path.join(single, 'first/main.js'), 'utf8'), '// first plugin');
  assert.equal(
    fs.readFileSync(path.join(single, 'first', translation), 'utf8'),
    '{"title":"Example"}'
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(single, 'first/package.json'))).name,
    '@example/first'
  );

  const all = path.join(directory, 'all');
  run(['extract', path.dirname(first), all]);
  assert.deepEqual(fs.readdirSync(all).sort(), ['first', 'second']);
  assert.equal(
    fs.readFileSync(path.join(all, 'first', translation), 'utf8'),
    '{"title":"Example"}'
  );
});

test('extracts the current package folder into a folder named after it', () => {
  const first = plugin('first');
  for (const packagePath of ['.', `.${path.sep}`]) {
    const output = path.join(directory, `out-${packagePath.length}`);
    run(['extract', packagePath, output], 0, first);
    assert.deepEqual(fs.readdirSync(output), ['first']);
    assert.equal(fs.readFileSync(path.join(output, 'first/main.js'), 'utf8'), '// first plugin');
  }
});

test('rejects nonexistent packages, empty directories, and invalid package metadata', () => {
  const missing = path.join(directory, 'missing');
  const empty = path.join(directory, 'empty');
  fs.mkdirSync(empty);
  assert.match(run(['extract', missing, empty], 1).stderr, /does not exist/);
  assert.match(
    run(['extract', empty, path.join(directory, 'output')], 1).stderr,
    /does not contain packages/
  );
  assert.match(run(['package', missing], 1).stderr, /does not exist/);
  assert.match(run(['package', empty], 1).stderr, /Failed to read package.json/);
  fs.writeFileSync(path.join(empty, 'package.json'), '{"name":"empty","version":"1"}');
  assert.match(run(['package', empty], 1).stderr, /Failed to extract plugin package/);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'tmp')), []);
});

test('removes the packaging temp directory when extraction throws', () => {
  const root = path.dirname(plugin());
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'packages', version: '1.2.3' })
  );
  fs.rmSync(path.join(root, 'example', 'package.json'));
  assert.match(run(['package', root], 1).stderr, /ENOENT.*package\.json/);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'tmp')), []);
});

test('packages files and directory extras, reports the checksum, and refuses overwrite', async () => {
  const root = plugin('archive', {
    headlamp: {
      extraDist: {
        'config.json': './settings.json',
        assets: './resources',
        'absent.txt': './missing.txt',
      },
    },
  });
  fs.writeFileSync(path.join(root, 'settings.json'), '{"enabled":true}');
  fs.mkdirSync(path.join(root, 'resources', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(root, 'resources', 'nested', 'icon.svg'), '<svg/>');
  const output = path.join(directory, 'archives');
  const result = run(['package', root, output]);
  const archive = path.join(output, 'example-archive-1.2.3.tar.gz');
  assert.match(result.stderr, /extraDist source.*missing.txt.*does not exist/);
  assert.ok(
    result.stdout.includes(
      crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex')
    )
  );
  const extracted = path.join(directory, 'unpacked');
  fs.mkdirSync(extracted);
  await tar.x({ file: archive, cwd: extracted, gzip: true });
  assert.equal(
    fs.readFileSync(path.join(extracted, 'archive/config.json'), 'utf8'),
    '{"enabled":true}'
  );
  assert.equal(
    fs.readFileSync(path.join(extracted, 'archive/main.js'), 'utf8'),
    '// archive plugin'
  );
  assert.equal(
    fs.readFileSync(path.join(extracted, 'archive/assets/nested/icon.svg'), 'utf8'),
    '<svg/>'
  );
  assert.deepEqual(fs.readdirSync(path.join(directory, 'tmp')), []);
  assert.match(run(['package', root, output], 1).stderr, /already exists/);
});

test('packages directory extras and creates a missing dist directory', () => {
  const root = path.join(directory, 'packages', 'extra-directory');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(path.join(root, 'assets', 'settings.json'), '{"enabled":true}');
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: '@example/extra-directory',
      version: '1.2.3',
      headlamp: { extraDist: { assets: './assets' } },
    })
  );

  const result = run(['package', root, path.join(directory, 'archives')], 1);
  assert.match(result.stderr, /Failed to extract plugin package/);
  assert.equal(
    fs.readFileSync(path.join(root, 'dist', 'assets', 'settings.json'), 'utf8'),
    '{"enabled":true}'
  );
});

test('packages the current directory when no paths are supplied', () => {
  const root = plugin();
  run(['package'], 0, root);
  assert.ok(fs.existsSync(path.join(root, 'example-example-1.2.3.tar.gz')));
});

test('installs the packed package with a compatible pluginctl executable', () => {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const packageRoot = path.resolve(__dirname, '../..');
  const packed = spawnSync(npm, ['pack', '--json'], {
    cwd: packageRoot,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 60000,
  });
  if (packed.error) throw packed.error;
  assert.equal(packed.signal, null, packed.stderr);
  assert.equal(packed.status, 0, packed.stderr);
  const [{ filename }] = JSON.parse(packed.stdout);
  const tarball = path.join(packageRoot, filename);
  const installRoot = path.join(directory, 'packed');
  fs.mkdirSync(installRoot);
  fs.writeFileSync(path.join(installRoot, 'package.json'), '{"private":true}');
  try {
    const installed = spawnSync(
      npm,
      ['install', tarball, '--ignore-scripts', '--no-audit', '--no-fund'],
      {
        cwd: installRoot,
        encoding: 'utf8',
        shell: process.platform === 'win32',
        timeout: 60000,
      }
    );
    if (installed.error) throw installed.error;
    assert.equal(installed.signal, null, installed.stderr);
    assert.equal(installed.status, 0, installed.stderr);
    const executable = path.join(
      installRoot,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'pluginctl.cmd' : 'pluginctl'
    );
    const help = spawnSync(executable, ['--help'], {
      encoding: 'utf8',
      shell: process.platform === 'win32',
      timeout: 15000,
    });
    if (help.error) throw help.error;
    assert.equal(help.signal, null, help.stderr);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /extract <pluginPackages>/);
    const publicApi = spawnSync(
      process.execPath,
      [
        '-e',
        [
          `const path = require('path');`,
          `const root = require('@headlamp-k8s/pluginctl');`,
          `const lifecycle = require('@headlamp-k8s/pluginctl/plugin-management');`,
          `const resolved = require.resolve('@headlamp-k8s/pluginctl/plugin-management');`,
          `if (!root.PluginManager || !root.MultiPluginManager || lifecycle.PluginManager !== root.PluginManager) process.exit(1);`,
          `if (!resolved.endsWith(path.join('dist', 'src', 'plugin-management.js'))) process.exit(2);`,
        ].join(' '),
      ],
      { cwd: installRoot, encoding: 'utf8', timeout: 15000 }
    );
    if (publicApi.error) throw publicApi.error;
    assert.equal(publicApi.signal, null, publicApi.stderr);
    assert.equal(publicApi.status, 0, publicApi.stderr);
    const esmApi = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { PluginManager, MultiPluginManager } from '@headlamp-k8s/pluginctl'; if (!PluginManager || !MultiPluginManager) process.exit(1);`,
      ],
      { cwd: installRoot, encoding: 'utf8', timeout: 15000 }
    );
    if (esmApi.error) throw esmApi.error;
    assert.equal(esmApi.signal, null, esmApi.stderr);
    assert.equal(esmApi.status, 0, esmApi.stderr);
  } finally {
    fs.rmSync(tarball, { force: true });
  }
});

test('lists real extracted plugin metadata as JSON or a table and uninstalls it', () => {
  const root = plugin('managed', {
    isManagedByHeadlampPlugin: true,
    artifacthub: {
      title: 'Managed plugin',
      url: 'https://artifacthub.io/packages/headlamp/example/managed',
      repoName: 'example',
      author: 'Tester',
      version: '1.2.3',
    },
  });
  const installed = path.join(directory, 'installed');
  run(['extract', root, installed]);
  const result = run(['list', '--json', '--folderName', installed]);
  const [item] = JSON.parse(result.stdout);
  assert.equal(item.pluginName, '@example/managed');
  assert.match(run(['list', '--folderName', installed]).stdout, /@example\/managed/);
  run(['uninstall', '@example/managed', '--folderName', installed, '--quiet']);
  assert.deepEqual(JSON.parse(run(['list', '--json', '--folderName', installed]).stdout), []);
});

test('recovers a first install killed after rename without resurrecting it', async () => {
  const source = path.join(directory, 'archive', 'crashed');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'main.js'), '// crashed first install');
  fs.writeFileSync(
    path.join(source, 'package.json'),
    JSON.stringify({ name: 'crashed', version: '1.0.0' })
  );
  const archive = path.join(directory, 'crashed.tar.gz');
  await tar.c({ gzip: true, cwd: path.dirname(source), file: archive }, ['crashed']);
  const archiveBytes = fs.readFileSync(archive);
  const installed = path.join(directory, 'installed');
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
        version: '1.0.0',
        url: 'https://artifacthub.io/packages/headlamp/example/keeper',
        repoName: 'example',
      },
    })
  );
  const preload = path.join(directory, 'crash-after-live.cjs');
  fs.writeFileSync(
    preload,
    [
      `const fs = require('node:fs');`,
      `const path = require('node:path');`,
      `const renameSync = fs.renameSync;`,
      `fs.renameSync = function(source, target) {`,
      `  const result = renameSync(source, target);`,
      `  if (String(source).includes('.install-ready-') && String(target).endsWith(path.join('installed', 'crashed'))) process.exit(86);`,
      `  return result;`,
      `};`,
      `const archive = Buffer.from(${JSON.stringify(archiveBytes.toString('base64'))}, 'base64');`,
      `global.fetch = async url => {`,
      `  if (String(url).endsWith('/keeper')) return new Response(JSON.stringify({`,
      `    package_id:'11111111-1111-4111-8111-111111111111',`,
      `    name:'keeper', version:'1.0.0', repository:{repository_id:'22222222-2222-4222-8222-222222222222',name:'example'},`,
      `    data:{'headlamp/plugin/archive-url':'https://github.com/example/keeper/releases/download/v1/keeper.tar.gz','headlamp/plugin/archive-checksum':'${'0'.repeat(
        64
      )}'}`,
      `  }), {status:200});`,
      `  if (String(url).endsWith('/crashed')) return new Response(JSON.stringify({`,
      `    package_id:'11111111-1111-4111-8111-111111111111',`,
      `    name:'crashed', version:'1.0.0', repository:{repository_id:'22222222-2222-4222-8222-222222222222',name:'example'},`,
      `    data:{'headlamp/plugin/archive-url':'https://github.com/example/crashed/releases/download/v1/crashed.tar.gz','headlamp/plugin/archive-checksum':require('node:crypto').createHash('sha256').update(archive).digest('hex')}`,
      `  }), {status:200});`,
      `  if (String(url).endsWith('crashed.tar.gz')) return new Response(archive, {status:200});`,
      `  throw new Error('Unexpected URL: ' + url);`,
      `};`,
    ].join('\n')
  );
  const args = [
    '--require',
    preload,
    cli,
    'install',
    'https://artifacthub.io/packages/headlamp/example/crashed',
    '--folderName',
    installed,
    '--quiet',
  ];
  const crashed = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 45000 });
  if (crashed.error) throw crashed.error;
  assert.equal(crashed.status, 86, crashed.stdout + crashed.stderr);
  assert.ok(fs.existsSync(path.join(installed, 'crashed')));
  assert.ok(
    fs
      .readdirSync(path.join(installed, '.headlamp-plugin-installs'))
      .some((name: string) => name.startsWith('crashed.install-begin-'))
  );

  const recovery = spawnSync(
    process.execPath,
    ['--require', preload, cli, 'update', 'keeper', installed, '--quiet'],
    { encoding: 'utf8', timeout: 45000 }
  );
  if (recovery.error) throw recovery.error;
  assert.equal(recovery.status, 0, recovery.stdout + recovery.stderr);
  assert.equal(fs.existsSync(path.join(installed, 'crashed')), false);
  assert.ok(fs.existsSync(keeper));
});

test('validates install arguments before attempting network requests', () => {
  for (const [args, message] of [
    [['install'], /Either URL or --config must be specified/],
    [['install', 'https://example.test', '--config', 'plugins.yaml'], /Cannot specify both/],
    [['install', 'https://example.test', '--watch'], /Watch option can only be used/],
  ] as Array<[string[], RegExp]>) {
    assert.match(run(args, 1).stderr, message);
  }
});

test('returns failure for missing plugins in quiet mode', () => {
  const installed = path.join(directory, 'installed');
  fs.mkdirSync(installed);
  assert.match(run(['update', 'missing', installed, '--quiet'], 1).stderr, /Plugin not found/);
  assert.match(
    run(['uninstall', 'missing', '--folderName', installed, '--quiet'], 1).stderr,
    /Plugin not found/
  );
});

test('returns failure for missing plugins without quiet mode', () => {
  const installed = path.join(directory, 'installed');
  fs.mkdirSync(installed);
  assert.match(run(['update', 'missing', installed], 1).stderr, /Plugin not found/);
  assert.match(
    run(['uninstall', 'missing', '--folderName', installed], 1).stderr,
    /Plugin not found/
  );
});

test('treats up-to-date update as success in verbose and quiet modes', () => {
  const installed = path.join(directory, 'installed');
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
  const preload = path.join(directory, 'up-to-date-fetch.cjs');
  fs.writeFileSync(
    preload,
    [
      'global.fetch = async () => new Response(JSON.stringify({',
      "  package_id: '11111111-1111-4111-8111-111111111111',",
      "  name: 'keeper', version: '1.0.0',",
      "  repository: { repository_id: '22222222-2222-4222-8222-222222222222', name: 'example' },",
      "  data: { 'headlamp/plugin/archive-url': 'https://github.com/example/keeper/releases/download/v1/keeper.tar.gz', 'headlamp/plugin/archive-checksum': '0'.repeat(64) }",
      '}), { status: 200 });',
    ].join('\n')
  );
  const verbose = spawnSync(
    process.execPath,
    ['--require', preload, cli, 'update', 'keeper', installed],
    {
      encoding: 'utf8',
      timeout: 45000,
    }
  );
  if (verbose.error) throw verbose.error;
  assert.equal(verbose.status, 0, verbose.stdout + verbose.stderr);
  assert.match(verbose.stdout, /No updates available/);

  const quiet = spawnSync(
    process.execPath,
    ['--require', preload, cli, 'update', 'keeper', installed, '--quiet'],
    { encoding: 'utf8', timeout: 45000 }
  );
  if (quiet.error) throw quiet.error;
  assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
  assert.equal(quiet.stdout, '');
  assert.equal(quiet.stderr, '');
});

test('returns failure when list cannot read the plugin folder', () => {
  const notADir = path.join(directory, 'not-a-dir');
  fs.writeFileSync(notADir, 'not a directory');
  assert.match(run(['list', '--folderName', notADir], 1).stderr, /error:/);
  const jsonResult = run(['list', '--folderName', notADir, '--json'], 1);
  assert.match(jsonResult.stderr, /error:/);
  assert.equal(jsonResult.stdout, '');
});

for (const quiet of [false, true]) {
  test(`single plugin install failure exits nonzero (${quiet ? 'quiet' : 'verbose'})`, () => {
    const preload = path.join(directory, 'fetch-failure.cjs');
    fs.writeFileSync(
      preload,
      "global.fetch = async () => { throw new Error('Fixture metadata failure'); };\n"
    );
    const result = spawnSync(
      process.execPath,
      [
        '--require',
        preload,
        cli,
        'install',
        'https://artifacthub.io/packages/headlamp/example/example',
        '--folderName',
        path.join(directory, 'installed'),
        ...(quiet ? ['--quiet'] : []),
      ],
      { encoding: 'utf8', timeout: 45000 }
    );
    if (result.error) throw result.error;
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.equal(fs.existsSync(path.join(directory, 'installed', 'example')), false);
  });
}

for (const parallel of [false, true]) {
  for (const quiet of [false, true]) {
    test(`bulk failures exit nonzero (${parallel ? 'parallel' : 'sequential'}, ${
      quiet ? 'quiet' : 'verbose'
    })`, () => {
      const config = path.join(directory, 'plugins.json');
      fs.writeFileSync(
        config,
        JSON.stringify({
          plugins: [
            { name: 'example', source: 'https://artifacthub.io/packages/headlamp/example/example' },
          ],
          installOptions: { parallel },
        })
      );
      const preload = path.join(directory, 'fetch-failure.cjs');
      fs.writeFileSync(
        preload,
        "global.fetch = async () => { throw new Error('Fixture metadata failure'); };\n"
      );
      const result = spawnSync(
        process.execPath,
        [
          '--require',
          preload,
          cli,
          'install',
          '--config',
          config,
          '--folderName',
          path.join(directory, 'installed'),
          ...(quiet ? ['--quiet'] : []),
        ],
        { encoding: 'utf8', timeout: 45000 }
      );
      if (result.error) throw result.error;
      assert.equal(result.signal, null, result.stderr);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /1 plugins failed to install/);
      if (!quiet) {
        assert.equal(
          [...`${result.stdout}${result.stderr}`.matchAll(/Fixture metadata failure/g)].length,
          1,
          result.stdout + result.stderr
        );
      }
      assert.doesNotMatch(result.stdout, /Plugin installed successfully/);
    });
  }
}

test('an empty successful bulk configuration exits zero', () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  run(['install', '--config', config, '--folderName', path.join(directory, 'installed')]);
});

function watchConfig(config: string, nodeArgs: string[] = []) {
  const child = spawn(
    process.execPath,
    [
      ...nodeArgs,
      cli,
      'install',
      '--config',
      config,
      '--folderName',
      path.join(directory, 'installed'),
      '--watch',
    ],
    {
      cwd: directory,
      env: {
        ...process.env,
        HOME: directory,
        USERPROFILE: directory,
        APPDATA: directory,
        LOCALAPPDATA: directory,
        XDG_CONFIG_HOME: directory,
        XDG_DATA_HOME: directory,
        TMPDIR: path.join(directory, 'tmp'),
        TMP: path.join(directory, 'tmp'),
        TEMP: path.join(directory, 'tmp'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk: string) => {
    output += chunk;
  });

  const waitFor = async (expected: string, count = 1): Promise<void> => {
    const deadline = Date.now() + 15000;
    while (output.split(expected).length <= count) {
      if (child.exitCode !== null) throw new Error(output);
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${expected}\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };

  // The child runs inside the temp directory, so wait for it before cleanup.
  const stop = async (): Promise<void> => {
    const closed = new Promise(resolve => child.once('close', resolve));
    if (child.kill('SIGINT')) await closed;
  };

  return { child, waitFor, stop, output: () => output };
}

test('watches config changes and shuts down on SIGINT', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const { child, waitFor, output } = watchConfig(config);

  try {
    await waitFor(`Watching ${config}`);
    fs.writeFileSync(config, JSON.stringify({ plugins: [], installOptions: {} }));
    await waitFor('Plugins reinstalled successfully');
    fs.writeFileSync(config, '{"plugins": [');
    await waitFor('Installation failed');
  } finally {
    child.kill('SIGINT');
  }

  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code: number | null, signal: NodeJS.Signals | null) =>
        resolve({ code, signal })
      );
    }
  );
  if (process.platform === 'win32') {
    assert.equal(result.signal, 'SIGINT');
    assert.equal(result.code, null, output());
  } else {
    assert.equal(result.signal, null);
    assert.equal(result.code, 0, output());
  }
  if (process.platform !== 'win32') {
    assert.match(output(), /Stopping config file watch/);
  }
});

test('keeps reinstalling after the config file is replaced', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const { waitFor, stop } = watchConfig(config);

  try {
    await waitFor(`Watching ${config}`);
    for (const update of [1, 2]) {
      const next = path.join(directory, 'plugins.json.next');
      fs.writeFileSync(next, JSON.stringify({ plugins: [] }) + ' '.repeat(update));
      fs.renameSync(next, config);
      await waitFor('Plugins reinstalled successfully', update);
    }
  } finally {
    await stop();
  }
});

// Kubernetes mounts a ConfigMap as plugins.json -> ..data/plugins.json and
// updates it by pointing the ..data symlink at a new directory.
test(
  'keeps reinstalling across Kubernetes ConfigMap updates',
  { skip: process.platform === 'win32' && 'creating symlinks needs extra rights on Windows' },
  async () => {
    const mount = path.join(directory, 'config');
    fs.mkdirSync(mount);
    const publish = (version: number) => {
      const data = path.join(mount, `..v${version}`);
      fs.mkdirSync(data);
      fs.writeFileSync(
        path.join(data, 'plugins.json'),
        JSON.stringify({ plugins: [] }) + ' '.repeat(version)
      );
      fs.symlinkSync(`..v${version}`, path.join(mount, '..data_tmp'));
      fs.renameSync(path.join(mount, '..data_tmp'), path.join(mount, '..data'));
      fs.rmSync(path.join(mount, `..v${version - 1}`), { recursive: true, force: true });
    };
    publish(0);
    const config = path.join(mount, 'plugins.json');
    fs.symlinkSync('..data/plugins.json', config);
    const { waitFor, stop } = watchConfig(config);

    try {
      await waitFor(`Watching ${config}`);
      for (const update of [1, 2, 3]) {
        publish(update);
        await waitFor('Plugins reinstalled successfully', update);
      }
    } finally {
      await stop();
    }
  }
);

test('installs once a config file missing at startup appears', async () => {
  const config = path.join(directory, 'plugins.json');
  const { waitFor, stop, output } = watchConfig(config);

  try {
    await waitFor(`Watching ${config}`);
    assert.match(output(), /Configuration file not found/);
    fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
    await waitFor('Plugins reinstalled successfully');
  } finally {
    await stop();
  }
});

test('reinstalls when the config changes during the first install', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      plugins: [
        { name: 'example', source: 'https://artifacthub.io/packages/headlamp/example/example' },
      ],
    })
  );
  // Hold the first install open until the change to the config is reported.
  const release = path.join(directory, 'release');
  const preload = path.join(directory, 'fetch-held.cjs');
  fs.writeFileSync(
    preload,
    [
      `const fs = require('node:fs');`,
      `global.fetch = async () => {`,
      `  console.log('Fixture fetch started');`,
      `  while (!fs.existsSync(${JSON.stringify(release)})) {`,
      `    await new Promise(resolve => setTimeout(resolve, 25));`,
      `  }`,
      `  throw new Error('Fixture metadata failure');`,
      `};`,
    ].join('\n')
  );
  const { waitFor, stop, output } = watchConfig(config, ['--require', preload]);

  try {
    await waitFor('Fixture fetch started');
    fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
    await waitFor('Config file changed');
    assert.ok(!output().includes(`Watching ${config}`), output());
    fs.writeFileSync(release, '');
    await waitFor('Plugins reinstalled successfully');
  } finally {
    await stop();
  }
});
