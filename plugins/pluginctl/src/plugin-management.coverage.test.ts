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

const crypto: typeof import('node:crypto') = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tar = require('tar');
const envPaths = require('env-paths');

const pluginManagement = require('../dist/src/plugin-management');
const MultiPluginManager = require('../dist/src/multi-plugin-management').default;

const identity = {
  repository: 'headlamp-plugins',
  package: 'example-plugin',
  packageId: '11111111-1111-4111-8111-111111111111',
  repositoryId: '22222222-2222-4222-8222-222222222222',
};

function runImmediately(callback: () => void): NodeJS.Timeout {
  callback();
  return {} as NodeJS.Timeout;
}

function createFetchMock(): TestMocked<typeof fetch> {
  const mock = testRunner.fn() as TestMocked<typeof fetch>;
  global.fetch = mock;
  return mock;
}

describe('published module entries', () => {
  test('loads the combined CommonJS entry point', () => {
    const entry = require('../dist/index');
    expect(entry.PluginManager).toBe(pluginManagement.PluginManager);
    expect(entry.MultiPluginManager).toEqual(expect.any(Function));
  });
});

describe('installation integrity boundaries', () => {
  const originalPlatform = process.platform;
  let root;
  let bundle;
  let receiptFile;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-integrity-'));
    bundle = path.join(root, 'inventory', 'example-plugin');
    receiptFile = path.join(root, 'state', 'receipts.json');
    fs.mkdirSync(path.join(bundle, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(bundle, 'package.json'),
      JSON.stringify({ name: '@example/plugin', version: '1.0.0' })
    );
    fs.writeFileSync(path.join(bundle, 'manage.js'), 'trusted script');
    fs.writeFileSync(path.join(bundle, 'bin', 'examplectl'), 'trusted executable');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    testRunner.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    { ...identity, repository: '../escape' },
    { ...identity, package: '' },
    { ...identity, packageId: 'not-a-uuid' },
    { ...identity, repositoryId: 'not-a-uuid' },
  ])('rejects malformed Artifact Hub identity %#', async malformedIdentity => {
    await expect(
      pluginManagement.recordPluginInstallationIntegrity(bundle, malformedIdentity, receiptFile)
    ).rejects.toThrow('Invalid Artifact Hub plugin identity');
  });

  test('ignores malformed stores and stale receipt identities', async () => {
    fs.mkdirSync(path.dirname(receiptFile), { recursive: true });
    fs.writeFileSync(receiptFile, JSON.stringify({ version: 2, receipts: [] }));
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(bundle, identity, receiptFile)
    ).resolves.toBe(false);

    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(
        bundle,
        { ...identity, packageId: '33333333-3333-4333-8333-333333333333' },
        receiptFile
      )
    ).resolves.toBe(false);
    expect(
      pluginManagement.readPluginInstallationReceipt(
        bundle,
        { ...identity, repositoryId: undefined },
        receiptFile
      )
    ).toEqual(expect.objectContaining(identity));
  });

  test('replaces a stale bundle receipt without discarding unrelated receipts', async () => {
    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    const otherBundle = path.join(path.dirname(bundle), 'other-plugin');
    fs.mkdirSync(otherBundle);
    fs.writeFileSync(path.join(otherBundle, 'package.json'), '{"name":"other"}');
    const otherIdentity = { ...identity, package: 'other-plugin' };
    await pluginManagement.recordPluginInstallationIntegrity(
      otherBundle,
      otherIdentity,
      receiptFile
    );

    fs.writeFileSync(path.join(bundle, 'manage.js'), 'replacement');
    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);

    const receipts = JSON.parse(fs.readFileSync(receiptFile, 'utf8')).receipts;
    expect(receipts).toHaveLength(2);
    expect(receipts.map(receipt => receipt.package)).toEqual(
      expect.arrayContaining(['example-plugin', 'other-plugin'])
    );
  });

  test('rejects and cleans prepared script bytes with invalid provenance', async () => {
    const preparedRoot = path.join(root, 'prepared');
    await expect(
      pluginManagement.preparePluginScript(bundle, 'manage.js', identity, preparedRoot, receiptFile)
    ).resolves.toEqual({ ok: false, reason: 'missing-receipt' });

    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    const copyFileSync = fs.copyFileSync;
    testRunner.spyOn(fs, 'copyFileSync').mockImplementation((source, destination, mode) => {
      copyFileSync(source, destination, mode);
      fs.writeFileSync(destination, 'modified while copying');
    });
    await expect(
      pluginManagement.preparePluginScript(bundle, 'manage.js', identity, preparedRoot, receiptFile)
    ).resolves.toEqual({ ok: false, reason: 'digest-mismatch' });
    expect(fs.readdirSync(preparedRoot)).toEqual([]);
  });

  test('rejects escaping and symbolic script paths', async () => {
    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    const outside = path.join(root, 'outside.js');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(outside, path.join(bundle, 'linked.js'));

    await expect(
      pluginManagement.preparePluginScript(
        bundle,
        '../outside.js',
        identity,
        path.join(root, 'prepared'),
        receiptFile
      )
    ).resolves.toEqual({ ok: false, reason: 'unavailable-file' });
    await expect(
      pluginManagement.preparePluginScript(
        bundle,
        'linked.js',
        identity,
        path.join(root, 'prepared'),
        receiptFile
      )
    ).resolves.toEqual({ ok: false, reason: 'unavailable-file' });
  });

  test('prepares and removes trusted scripts and rejects invalid removals', async () => {
    const preparedRoot = path.join(root, 'prepared');
    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    const prepared = await pluginManagement.preparePluginScript(
      bundle,
      'manage.js',
      identity,
      preparedRoot,
      receiptFile
    );
    expect(prepared).toEqual({ ok: true, scriptPath: expect.any(String) });
    expect(fs.readFileSync(prepared.scriptPath, 'utf8')).toBe('trusted script');
    expect(() =>
      pluginManagement.removePreparedPluginScript(
        path.join(root, 'other', 'script.js'),
        preparedRoot
      )
    ).toThrow('Invalid prepared plugin script path');
    pluginManagement.removePreparedPluginScript(prepared.scriptPath, preparedRoot);
    expect(fs.existsSync(prepared.scriptPath)).toBe(false);
  });

  test('records, verifies, prepares, and removes executable bytes', async () => {
    const executable = path.join(bundle, 'bin', 'examplectl');
    const preparedRoot = path.join(root, 'prepared-executables');
    await pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl']);
    await expect(
      pluginManagement.verifyPluginExecutableIntegrity(bundle, 'bin/examplectl', executable)
    ).resolves.toEqual({ ok: true });

    const prepared = await pluginManagement.preparePluginExecutable(
      bundle,
      'bin/examplectl',
      executable,
      preparedRoot
    );
    expect(prepared).toEqual({ ok: true, executablePath: expect.any(String) });
    fs.writeFileSync(executable, 'replacement');
    await expect(
      pluginManagement.verifyPluginExecutableIntegrity(bundle, 'bin/examplectl', executable)
    ).resolves.toEqual({ ok: false, reason: 'digest-mismatch' });
    pluginManagement.removePreparedPluginExecutable(prepared.executablePath, preparedRoot);
    expect(fs.existsSync(prepared.executablePath)).toBe(false);
  });

  test('retries transient package replacement failures', async () => {
    const renameSync = fs.renameSync;
    let attempts = 0;
    testRunner.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(target).endsWith('package.json') && attempts++ < 2) {
        throw Object.assign(new Error('transient replacement'), { code: 'EPERM' });
      }
      return renameSync(source, target);
    });

    await expect(
      pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl'])
    ).resolves.toBeUndefined();
    expect(attempts).toBe(3);
  });

  test('reports persistent package replacement failures', async () => {
    testRunner.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('locked package'), { code: 'EACCES' });
    });

    await expect(
      pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl'])
    ).rejects.toThrow('locked package');
  });

  test('fails closed for invalid executable paths and stale metadata', async () => {
    const executable = path.join(bundle, 'bin', 'examplectl');
    const outside = path.join(root, 'outside');
    fs.writeFileSync(outside, 'outside');

    await expect(
      pluginManagement.verifyPluginExecutableIntegrity(bundle, 'bin/examplectl', executable)
    ).resolves.toEqual({ ok: false, reason: 'missing-receipt' });
    await expect(
      pluginManagement.preparePluginExecutable(
        bundle,
        'bin/examplectl',
        outside,
        path.join(root, 'prepared')
      )
    ).resolves.toEqual({ ok: false, reason: 'unavailable-executable' });
    await pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl']);
    await expect(
      pluginManagement.preparePluginExecutable(
        bundle,
        'bin/examplectl',
        path.join(root, 'missing'),
        path.join(root, 'prepared')
      )
    ).resolves.toEqual({ ok: false, reason: 'unavailable-executable' });
  });

  test('detects unsupported bundle entries and malformed package-local metadata', async () => {
    fs.symlinkSync(path.join(bundle, 'manage.js'), path.join(bundle, 'linked.js'));
    await expect(
      pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile)
    ).rejects.toThrow('Unsupported plugin file');
    fs.rmSync(path.join(bundle, 'linked.js'));

    fs.writeFileSync(
      path.join(bundle, 'package.json'),
      JSON.stringify({
        name: '@example/plugin',
        headlampPluginIntegrity: {
          version: 2,
          executables: { 'bin/examplectl': '0'.repeat(64) },
        },
      })
    );
    await expect(
      pluginManagement.verifyPluginExecutableIntegrity(
        bundle,
        'bin/examplectl',
        path.join(bundle, 'bin', 'examplectl')
      )
    ).resolves.toEqual({ ok: false, reason: 'missing-receipt' });
  });

  test('filters malformed installation receipt fields', async () => {
    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    const store = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    const valid = store.receipts[0];
    const malformed = [
      null,
      { ...valid, inventoryPath: 'relative' },
      { ...valid, bundleName: '' },
      { ...valid, repository: 1 },
      { ...valid, package: 1 },
      { ...valid, packageId: 1 },
      { ...valid, repositoryId: 1 },
      { ...valid, files: undefined },
      { ...valid, files: { '': '0'.repeat(64) } },
      { ...valid, files: { file: 'not-a-digest' } },
    ];
    fs.writeFileSync(receiptFile, JSON.stringify({ version: 1, receipts: malformed }));

    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(bundle, identity, receiptFile)
    ).resolves.toBe(false);
  });

  test('rejects malformed package-local executable maps and package links', async () => {
    const executable = path.join(bundle, 'bin', 'examplectl');
    for (const integrity of [
      { version: 1, executables: { '': '0'.repeat(64) } },
      { version: 1, executables: { 'bin/examplectl': 'invalid' } },
      null,
    ]) {
      fs.writeFileSync(
        path.join(bundle, 'package.json'),
        JSON.stringify({ name: '@example/plugin', headlampPluginIntegrity: integrity })
      );
      await expect(
        pluginManagement.verifyPluginExecutableIntegrity(bundle, 'bin/examplectl', executable)
      ).resolves.toEqual({ ok: false, reason: 'missing-receipt' });
    }

    fs.rmSync(path.join(bundle, 'package.json'));
    fs.symlinkSync(executable, path.join(bundle, 'package.json'));
    await expect(
      pluginManagement.verifyPluginExecutableIntegrity(bundle, 'bin/examplectl', executable)
    ).resolves.toEqual({ ok: false, reason: 'missing-receipt' });
    await expect(
      pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl'])
    ).rejects.toThrow('Invalid plugin package.json');
  });

  test('does not retry non-filesystem package update errors', async () => {
    testRunner.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw 'replacement failed';
    });
    await expect(
      pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl'])
    ).rejects.toBe('replacement failed');
  });

  test('uses app-owned receipts for prepared executables and cleans copy failures', async () => {
    const executable = path.join(bundle, 'bin', 'examplectl');
    const preparedRoot = path.join(root, 'prepared-managed');
    await pluginManagement.recordPluginInstallationIntegrity(bundle, identity, receiptFile);
    const copyFileSync = fs.copyFileSync;
    testRunner.spyOn(fs, 'copyFileSync').mockImplementation((source, destination, mode) => {
      copyFileSync(source, destination, mode);
      fs.writeFileSync(destination, 'replaced');
    });

    await expect(
      pluginManagement.preparePluginExecutable(
        bundle,
        'bin/examplectl',
        executable,
        preparedRoot,
        identity,
        receiptFile
      )
    ).resolves.toEqual({ ok: false, reason: 'digest-mismatch' });
    expect(fs.readdirSync(preparedRoot)).toEqual([]);
  });

  test('supports Windows executable suffix mapping', async () => {
    const executable = path.join(bundle, 'bin', 'examplectl');
    fs.renameSync(executable, `${executable}.exe`);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl']);

    await expect(
      pluginManagement.verifyPluginExecutableIntegrity(
        bundle,
        'bin/examplectl',
        `${executable}.exe`
      )
    ).resolves.toEqual({ ok: true });
  });

  test('uses configured default paths and validates removal roots', async () => {
    const originalStatePath = path.dirname(pluginManagement.PLUGIN_INSTALLATION_RECEIPTS_PATH);
    pluginManagement.setPluginDataPath(path.join(root, 'default-state'));
    try {
      await pluginManagement.recordPluginInstallationIntegrity(bundle, identity);
      await expect(
        pluginManagement.verifyPluginInstallationIntegrity(bundle, identity)
      ).resolves.toBe(true);
      const prepared = await pluginManagement.preparePluginScript(bundle, 'manage.js', identity);
      expect(prepared.ok).toBe(true);
      pluginManagement.removePreparedPluginScript(prepared.scriptPath);

      await pluginManagement.recordPluginExecutableIntegrity(bundle, ['bin/examplectl']);
      const executable = path.join(bundle, 'bin', 'examplectl');
      const preparedExecutable = await pluginManagement.preparePluginExecutable(
        bundle,
        'bin/examplectl',
        executable
      );
      expect(preparedExecutable.ok).toBe(true);
      pluginManagement.removePreparedPluginExecutable(preparedExecutable.executablePath);

      expect(() =>
        pluginManagement.removePreparedPluginExecutable(
          path.join(root, 'outside', 'tool'),
          path.join(root, 'other-prepared')
        )
      ).toThrow('Invalid prepared plugin executable path');
    } finally {
      pluginManagement.setPluginDataPath(originalStatePath);
    }
  });
});

describe('metadata and filesystem validation', () => {
  let root;
  const originalFetch = global.fetch;
  const originalPlatform = process.platform;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-boundaries-'));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    testRunner.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('requires extra-file paths to remain inside their root', () => {
    expect(pluginManagement.resolveExtraFilePath(root, 'nested/tool', 'input')).toBe(
      path.join(root, 'nested', 'tool')
    );
    for (const invalid of ['', '.', '..', '../tool', '/absolute', '\\absolute', 'C:\\tool']) {
      expect(() => pluginManagement.resolveExtraFilePath(root, invalid, 'output')).toThrow(
        'Invalid extra file output path'
      );
    }
  });

  test('validates nested metadata and ignores dangerous annotation paths', () => {
    expect(
      pluginManagement.getExtraFiles({
        'safe/key': 'value',
        'headlamp/__proto__/polluted': 'yes',
        'constructor/prototype/value': 'yes',
      })
    ).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');

    const prefix = 'headlamp/plugin/extra-files/example';
    const valid = {
      [`${prefix}/url`]: 'https://github.com/kubernetes/minikube/releases/download/v1/tool',
      [`${prefix}/arch`]: `${os.platform()}/${process.arch}`,
      [`${prefix}/checksum`]: '0'.repeat(64),
      [`${prefix}/output/tool/input`]: 'out/tool',
      [`${prefix}/output/tool/output`]: 'tool',
    };
    expect(pluginManagement.getExtraFiles(valid)).toEqual(
      expect.objectContaining({ example: expect.any(Object) })
    );
    expect(() =>
      pluginManagement.getExtraFiles({
        ...valid,
        [`${prefix}/output/tool/input`]: '../tool',
      })
    ).toThrow('Invalid extra file input path');
    expect(() =>
      pluginManagement.getExtraFiles({
        ...valid,
        [`${prefix}/url`]: 'https://example.test/tool',
      })
    ).toThrow('Invalid URL');
  });

  test('accepts localhost only through the explicit test hook', () => {
    const prefix = 'headlamp/plugin/extra-files/example';
    pluginManagement.setLocalhostDownloadsEnabledForTesting(true);
    for (const url of [
      'http://localhost:3000/tool',
      'https://github.com/crc-org/vfkit/releases/download/v1/tool',
    ]) {
      expect(
        pluginManagement.getExtraFiles({
          [`${prefix}/url`]: url,
          [`${prefix}/arch`]: `${os.platform()}/${process.arch}`,
          [`${prefix}/checksum`]: '0'.repeat(64),
          [`${prefix}/output/tool/input`]: 'tool',
          [`${prefix}/output/tool/output`]: 'tool',
        })
      ).toEqual(expect.objectContaining({ example: expect.any(Object) }));
    }
    expect(() =>
      pluginManagement.getExtraFiles({
        [`${prefix}/url`]: 'https://example.test/releases/localhost/tool',
        [`${prefix}/arch`]: `${os.platform()}/${process.arch}`,
        [`${prefix}/checksum`]: '0'.repeat(64),
        [`${prefix}/output/tool/input`]: 'tool',
        [`${prefix}/output/tool/output`]: 'tool',
      })
    ).toThrow('Invalid URL');
    expect(pluginManagement.getExtraFiles(null)).toBeUndefined();
    pluginManagement.setLocalhostDownloadsEnabledForTesting(false);
  });

  test('does not enable localhost downloads outside test environments', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    pluginManagement.setLocalhostDownloadsEnabledForTesting(true);
    expect(pluginManagement.validateArchiveURL('http://localhost:3000/plugin.tar.gz')).toBe(false);
    process.env.NODE_ENV = originalNodeEnv;
  });

  test('reports platform matching for extra files and no-match cases', () => {
    const arch = `${os.platform()}/${process.arch}`;
    const matching = {
      one: { arch },
      two: { arch: 'other/arch' },
    };
    expect(pluginManagement.getMatchingExtraFiles(matching)).toEqual({
      currentArchString: arch,
      matchingExtraFiles: [matching.one],
    });
    expect(pluginManagement.getMatchingExtraFiles()).toEqual({
      currentArchString: arch,
      matchingExtraFiles: [],
    });
  });

  test('checks directory containment and existence without throwing', () => {
    const nested = path.join(root, 'nested');
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(root, 'file'), 'file');
    expect(pluginManagement.isPathWithinDirectory(root, nested)).toBe(true);
    expect(pluginManagement.isPathWithinDirectory(root, root)).toBe(false);
    expect(pluginManagement.isPathWithinDirectory(root, path.dirname(root))).toBe(false);
    expect(pluginManagement.isExistingDirectory(nested)).toBe(true);
    expect(pluginManagement.isExistingDirectory(path.join(root, 'file'))).toBe(false);
    expect(pluginManagement.isExistingDirectory(path.join(root, 'missing'))).toBe(false);
  });

  test('collects only supported executable directories', () => {
    expect(pluginManagement.getPluginBinDirectories(path.join(root, 'missing'), 'bundled')).toEqual(
      []
    );
    const supported = path.join(root, 'headlamp_minikube', 'bin');
    const ignored = path.join(root, 'unrecognized', 'bin');
    fs.mkdirSync(supported, { recursive: true });
    fs.mkdirSync(ignored, { recursive: true });
    fs.writeFileSync(path.join(supported, 'directory-child'), '');
    expect(pluginManagement.getPluginBinDirectories(root, 'bundled')).toEqual([supported]);
  });

  test('normalizes supported executable permissions on POSIX', () => {
    const bin = path.join(root, 'aks-desktop', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const tool = path.join(bin, 'tool');
    fs.writeFileSync(tool, 'tool');
    fs.mkdirSync(path.join(bin, 'directory'));
    fs.chmodSync(tool, 0o600);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const chmod = testRunner.spyOn(fs, 'chmodSync');

    expect(pluginManagement.getPluginBinDirectories(root, 'bundled')).toEqual([bin]);
    expect(chmod).toHaveBeenCalledWith(tool, 0o755);
  });

  test('reports executable permission scan failures', () => {
    const bin = path.join(root, 'headlamp_minikubeprerelease', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'tool'), 'tool');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    testRunner.spyOn(fs, 'readdirSync').mockImplementation(target => {
      if (target === bin) throw new Error('cannot scan binaries');
      throw new Error('cannot scan root');
    });
    const error = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    expect(pluginManagement.getPluginBinDirectories(root, 'user')).toEqual([]);
    expect(error).toHaveBeenCalled();
  });

  test('adds unique plugin directories to both PATH formats', () => {
    const originalPath = process.env.PATH;
    try {
      process.env.PATH = '/existing';
      pluginManagement.addToPath([], 'empty');
      expect(process.env.PATH).toBe('/existing');
      Object.defineProperty(process, 'platform', { value: 'linux' });
      pluginManagement.addToPath(['/plugin/bin'], 'plugin');
      expect(process.env.PATH).toBe('/plugin/bin:/existing');
      process.env.PATH = '';
      Object.defineProperty(process, 'platform', { value: 'win32' });
      pluginManagement.addToPath(['C:\\plugin\\bin'], 'plugin');
      expect(process.env.PATH).toBe('C:\\plugin\\bin;');
    } finally {
      process.env.PATH = originalPath;
    }
  });

  test('uses the platform-compatible kubeconfig default', () => {
    pluginManagement.setAppConfigDirName('HeadlampCoverage');
    expect(path.basename(pluginManagement.defaultKubeConfigsDir())).toBe('kubeconfigs');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    expect(path.basename(pluginManagement.defaultKubeConfigsDir())).toBe('kubeconfigs');
  });

  test.each([
    ['plugins', 'defaultPluginsDir'],
    ['user-plugins', 'defaultUserPluginsDir'],
  ] as const)('selects data or config storage for %s', (subdirectory, method) => {
    const originalName = 'HeadlampCoverageDefaults';
    const paths = envPaths(originalName, { suffix: '' });
    pluginManagement.setAppConfigDirName(originalName);
    const exists = testRunner.spyOn(fs, 'existsSync');
    exists.mockReturnValueOnce(true);
    expect(pluginManagement[method]()).toBe(path.join(paths.data, subdirectory));
    exists.mockReturnValueOnce(false);
    expect(pluginManagement[method]()).toBe(path.join(paths.config, subdirectory));
    pluginManagement.setAppConfigDirName('Headlamp');
  });

  test('rejects malformed Artifact Hub metadata with progress and caller errors', async () => {
    const progress = testRunner.fn();
    global.fetch = testRunner.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ name: 'broken', repository: {}, data: null }),
    });
    await expect(
      pluginManagement.PluginManager.fetchPluginInfo(
        'https://artifacthub.io/packages/headlamp/example/broken',
        { progressCallback: progress }
      )
    ).rejects.toThrow();
    expect(progress).toHaveBeenCalledWith({ type: 'info', message: 'Fetching Plugin Metadata' });
    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: expect.any(String),
    });
  });

  test('reports metadata errors once when installed through the public manager', async () => {
    const progress = testRunner.fn();
    await pluginManagement.PluginManager.install('https://example.test/plugin', '', '', progress);

    expect(progress).toHaveBeenCalledTimes(1);
    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: expect.stringContaining(
        'Unable to fetch plugin metadata. Please check the plugin details.'
      ),
    });
  });

  test('uses public API defaults before rejecting invalid input', async () => {
    await expect(
      pluginManagement.PluginManager.install('https://example.test/plugin')
    ).rejects.toThrow('valid URL from ArtifactHub');
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg({
        packageId: '',
        name: 'plugin',
        display_name: 'Plugin',
        version: '1.0.0',
        repository: { repositoryId: '', name: 'example', user_alias: '' },
        archiveURL: 'https://example.test/plugin.tar.gz',
        archiveChecksum: '0'.repeat(64),
        versionCompat: '',
        distroCompat: '',
      })
    ).rejects.toThrow('Invalid plugin/archive-url');
    await expect(
      pluginManagement.PluginManager.update('pluginctl-coverage-missing')
    ).rejects.toThrow(/Plugin not found|InstalledPlugins not found/);
    expect(() => pluginManagement.PluginManager.uninstall('pluginctl-coverage-missing')).toThrow(
      /Plugin not found|InstalledPlugins not found/
    );
  });

  test.each([
    ['non-path errors', null],
    ['paths that never exist', Object.assign(new Error('missing'), { code: 'ENOENT' })],
  ])('uses a stable lock key for %s', async (_name, canonicalizationError) => {
    const canonical = testRunner.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
      throw canonicalizationError;
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        {
          packageId: '',
          name: 'plugin',
          display_name: 'Plugin',
          version: '1.0.0',
          repository: { repositoryId: '', name: 'example', user_alias: '' },
          archiveURL: 'https://example.test/plugin.tar.gz',
          archiveChecksum: '0'.repeat(64),
          versionCompat: '',
          distroCompat: '',
        },
        path.join(root, 'plugins'),
        '',
        null,
        controller.signal
      )
    ).rejects.toThrow('Download cancelled');
    canonical.mockRestore();
  });

  test('rejects unavailable requested versions and failed version downloads', async () => {
    const fetchMock = createFetchMock();
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        version: '2.0.0',
        available_versions: [{ version: '2.0.0' }],
      }),
    } as Response);
    await expect(
      pluginManagement.PluginManager.fetchPluginInfo(
        'https://artifacthub.io/packages/headlamp/example/plugin',
        { pluginVersion: '1.0.0' }
      )
    ).rejects.toThrow('Plugin version 1.0.0 not found');

    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          version: '2.0.0',
          available_versions: [{ version: '1.0.0' }],
        }),
      } as Response)
      .mockResolvedValueOnce({ ok: false, status: 404 } as Response);
    await expect(
      pluginManagement.PluginManager.fetchPluginInfo(
        'https://artifacthub.io/packages/headlamp/example/plugin',
        { pluginVersion: '1.0.0' }
      )
    ).rejects.toThrow('HTTP error! status: 404');
  });

  test('maps direct and nested TLS failures without exposing unclassified errors', async () => {
    testRunner.spyOn(global, 'setTimeout').mockImplementation(runImmediately);
    for (const error of [
      Object.assign(new Error('direct'), { code: 'CERT_REJECTED' }),
      Object.assign(new Error('nested'), {
        cause: Object.assign(new Error('tls'), { code: 'SELF_SIGNED_CERT_IN_CHAIN' }),
      }),
    ]) {
      global.fetch = testRunner.fn().mockRejectedValue(error);
      await expect(
        pluginManagement.PluginManager.fetchPluginInfo(
          'https://artifacthub.io/packages/headlamp/example/plugin'
        )
      ).rejects.toThrow('TLS certificate verification failed');
    }
  });

  test('cancels retries promptly with an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    global.fetch = testRunner.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(
      pluginManagement.fetchWithRetry(
        'https://example.test',
        {
          signal: controller.signal,
        },
        1
      )
    ).rejects.toThrow('The operation was aborted');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('covers transient status cancellation and default retry bounds', async () => {
    const cancel = testRunner.fn().mockRejectedValue(new Error('cancel failed'));
    testRunner.spyOn(global, 'setTimeout').mockImplementation(runImmediately);
    global.fetch = rs
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 408, body: { cancel } })
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValue({ ok: true, status: 200 });

    await expect(pluginManagement.fetchWithRetry('https://example.test')).resolves.toEqual(
      expect.objectContaining({ ok: true })
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test('normalizes metadata without optional package or repository identifiers', async () => {
    global.fetch = testRunner.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        name: 'example',
        version: '1.0.0',
        data: {
          'headlamp/plugin/archive-url':
            'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
          'headlamp/plugin/archive-checksum': '0'.repeat(64),
        },
      }),
    });

    await expect(
      pluginManagement.PluginManager.fetchPluginInfo(
        'https://artifacthub.io/packages/headlamp/example/plugin'
      )
    ).resolves.toEqual(
      expect.objectContaining({
        packageId: '',
        repository: { repositoryId: '', name: '', user_alias: '' },
      })
    );
  });

  test('reports extra-file metadata and rejects non-Artifact-Hub URLs', async () => {
    pluginManagement.setExtraFileDownloadsEnabled(true);
    const progress = testRunner.fn();
    global.fetch = testRunner.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        name: 'example',
        version: '1.0.0',
        repository: { name: 'example' },
        data: {
          'headlamp/plugin/archive-url':
            'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
          'headlamp/plugin/archive-checksum': '0'.repeat(64),
          'headlamp/plugin/extra-files/tool/url':
            'https://github.com/crc-org/vfkit/releases/download/v1/tool',
          'headlamp/plugin/extra-files/tool/arch': `${os.platform()}/${process.arch}`,
          'headlamp/plugin/extra-files/tool/checksum': '0'.repeat(64),
          'headlamp/plugin/extra-files/tool/output/tool/input': 'tool',
          'headlamp/plugin/extra-files/tool/output/tool/output': 'tool',
        },
      }),
    });
    await pluginManagement.PluginManager.fetchPluginInfo(
      'https://artifacthub.io/packages/headlamp/example/plugin',
      { progressCallback: progress }
    );
    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: 'Found 1 platform-specific extra files',
    });
    await expect(
      pluginManagement.PluginManager.fetchPluginInfo('https://example.test/plugin')
    ).rejects.toThrow('valid URL from ArtifactHub');
    pluginManagement.setExtraFileDownloadsEnabled(false);
  });

  test('classifies unstructured network failures as generic metadata errors', async () => {
    testRunner.spyOn(global, 'setTimeout').mockImplementation(runImmediately);
    global.fetch = testRunner.fn().mockRejectedValue('network unavailable');
    await expect(
      pluginManagement.PluginManager.fetchPluginInfo(
        'https://artifacthub.io/packages/headlamp/example/plugin'
      )
    ).rejects.toThrow('Failed to fetch plugin metadata');
  });
});

describe('manager error callbacks and cleanup boundaries', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-manager-'));
  });

  afterEach(() => {
    testRunner.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function managedPlugin(name = 'example-plugin') {
    const bundle = path.join(root, name);
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'main.js'), '// plugin');
    fs.writeFileSync(
      path.join(bundle, 'package.json'),
      JSON.stringify({
        name: `@example/${name}`,
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          title: 'Example',
          url: 'https://artifacthub.io/packages/headlamp/example/example-plugin',
          version: '1.0.0',
          repoName: 'example',
          author: 'publisher',
        },
      })
    );
    return bundle;
  }

  test('reports list failures through the callback', () => {
    const progress = testRunner.fn();
    const bundle = managedPlugin();
    fs.writeFileSync(path.join(bundle, 'package.json'), '{broken');
    expect(pluginManagement.PluginManager.list(root, progress)).toBeUndefined();
    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: expect.any(String),
    });
  });

  test('keeps a managed bundle when pre-removal cleanup fails', () => {
    const bundle = managedPlugin();
    expect(() =>
      pluginManagement.PluginManager.uninstall('@example/example-plugin', root, null, () => {
        throw new Error('cleanup failed');
      })
    ).toThrow('cleanup failed');
    expect(fs.existsSync(bundle)).toBe(true);
  });

  test('reports missing and invalid uninstall targets', () => {
    const progress = testRunner.fn();
    pluginManagement.PluginManager.uninstall('missing', root, progress);
    expect(progress).toHaveBeenCalledWith({ type: 'error', message: 'Plugin not found' });
  });

  test('reports a plugin directory that becomes invalid before removal', () => {
    testRunner.spyOn(pluginManagement.PluginManager, 'list').mockReturnValue([
      { pluginName: 'broken', folderName: 'broken' },
    ]);
    expect(() => pluginManagement.PluginManager.uninstall('broken', root)).toThrow(
      'Invalid plugin folder'
    );
  });

  test('reports missing inventories through a callback', () => {
    const progress = testRunner.fn();
    expect(
      pluginManagement.PluginManager.list(path.join(root, 'missing'), progress)
    ).toBeUndefined();
    expect(progress).toHaveBeenCalledWith({
      type: 'success',
      message: 'No plugins folder found',
      data: [],
    });
  });

  test('skips incomplete and unmanaged plugin folders', () => {
    for (const [name, files] of [
      ['missing-main', { 'package.json': '{"name":"missing-main"}' }],
      [
        'unmanaged',
        {
          'main.js': '// plugin',
          'package.json': '{"name":"unmanaged"}',
        },
      ],
    ]) {
      const directory = path.join(root, name);
      fs.mkdirSync(directory);
      for (const [file, contents] of Object.entries(files)) {
        fs.writeFileSync(path.join(directory, file), contents);
      }
    }
    expect(pluginManagement.PluginManager.list(root)).toEqual([]);
  });

  test('lists every optional metadata fallback', () => {
    managedPlugin('fallback');
    fs.writeFileSync(
      path.join(root, 'fallback', 'package.json'),
      JSON.stringify({
        isManagedByHeadlampPlugin: true,
        artifacthub: { title: '', url: '', repoName: '', author: '' },
      })
    );
    expect(pluginManagement.PluginManager.list(root)).toEqual([
      {
        pluginName: 'fallback',
        pluginTitle: 'fallback',
        pluginVersion: '',
        folderName: 'fallback',
        artifacthubURL: '',
        repoName: '',
        author: '',
        artifacthubVersion: '',
      },
    ]);
  });

  test('cleans and reports bulk cleanup without a consumer callback', async () => {
    const stale = path.join(root, 'stale');
    fs.mkdirSync(stale);
    const manager = new MultiPluginManager(root, '');
    manager._cleanupUnusedPlugins(new Set());
    expect(fs.existsSync(stale)).toBe(false);

    const config = path.join(root, 'config.yaml');
    fs.mkdirSync(config);
    await expect(manager.validateConfig(config)).rejects.toThrow('Configuration file not found');
  });

  test('reports bulk cleanup errors when a callback is present', () => {
    const progress = testRunner.fn();
    const manager = new MultiPluginManager(root, '', progress);
    testRunner.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw new Error('scan failed');
    });
    manager._cleanupUnusedPlugins(new Set());
    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: 'Error during cleanup: scan failed',
      raise: false,
    });
  });

  test('keeps reserved lifecycle staging directories during cleanup', () => {
    for (const name of [
      '.headlamp-plugin-installs',
      '.headlamp-plugin-updates',
      '.headlamp-plugin-locks',
    ]) {
      fs.mkdirSync(path.join(root, name));
      fs.writeFileSync(path.join(root, name, 'backup'), 'pending rollback');
    }
    const manager = new MultiPluginManager(root);
    manager._cleanupUnusedPlugins(new Set());

    expect(fs.readdirSync(root).sort()).toEqual([
      '.headlamp-plugin-installs',
      '.headlamp-plugin-locks',
      '.headlamp-plugin-updates',
    ]);
  });

  test('cleans removed bundle recovery state while preserving unrelated transactions', () => {
    const state = path.join(root, 'state');
    const receiptFile = path.join(state, 'plugin-installation-receipts.json');
    const originalStatePath = path.dirname(pluginManagement.PLUGIN_INSTALLATION_RECEIPTS_PATH);
    pluginManagement.setPluginDataPath(state);
    try {
      const stale = path.join(root, 'stale');
      const keeper = path.join(root, 'keeper');
      for (const bundle of [stale, keeper]) {
        fs.mkdirSync(bundle, { recursive: true });
        fs.writeFileSync(path.join(bundle, 'main.js'), `// ${path.basename(bundle)}`);
        fs.writeFileSync(
          path.join(bundle, 'package.json'),
          JSON.stringify({ name: path.basename(bundle), version: '1.0.0' })
        );
      }
      const snapshots: { name: string; backup: string; marker: string; snapshot: string }[] = [];
      for (const [name, operation, token] of [
        ['stale', 'install', 'stale-install'],
        ['stale', 'update', 'stale-update'],
        ['keeper', 'install', 'keeper-install'],
        ['keeper', 'update', 'keeper-update'],
      ]) {
        const stagingRoot = path.join(
          root,
          operation === 'install' ? '.headlamp-plugin-installs' : '.headlamp-plugin-updates'
        );
        fs.mkdirSync(stagingRoot, { recursive: true });
        const backup = path.join(stagingRoot, `${name}.${operation}-backup-${token}`);
        const marker = path.join(stagingRoot, `${name}.${operation}-receipt-${token}`);
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'main.js'), `// ${name} backup`);
        fs.writeFileSync(path.join(backup, 'package.json'), '{"name":"stale"}');
        fs.writeFileSync(marker, '{"version":1}\n');
        const snapshotToken = crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              inventoryPath: fs.realpathSync(root),
              bundleName: name,
              operation,
              token,
            })
          )
          .digest('hex');
        const snapshot = `${receiptFile}.${snapshotToken}.snapshot`;
        fs.mkdirSync(path.dirname(snapshot), { recursive: true });
        fs.writeFileSync(snapshot, 'null\n');
        snapshots.push({ name, backup, marker, snapshot });
      }

      const manager = new MultiPluginManager(root);
      manager._cleanupUnusedPlugins(new Set(['keeper', 'state']));

      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(keeper)).toBe(true);
      for (const state of snapshots.filter(item => item.name === 'stale')) {
        expect(fs.existsSync(state.backup)).toBe(false);
        expect(fs.existsSync(state.marker)).toBe(false);
        expect(fs.existsSync(state.snapshot)).toBe(false);
      }
      for (const state of snapshots.filter(item => item.name === 'keeper')) {
        expect(fs.existsSync(state.backup)).toBe(true);
        expect(fs.existsSync(state.marker)).toBe(true);
        expect(fs.existsSync(state.snapshot)).toBe(true);
      }
    } finally {
      pluginManagement.setPluginDataPath(originalStatePath);
    }
  });

  test('cleans staged-only bundles without a live directory and prevents later resurrection', async () => {
    const state = path.join(root, 'state');
    const receiptFile = path.join(state, 'plugin-installation-receipts.json');
    const originalStatePath = path.dirname(pluginManagement.PLUGIN_INSTALLATION_RECEIPTS_PATH);
    const originalFetch = global.fetch;
    pluginManagement.setPluginDataPath(state);
    try {
      const keeper = path.join(root, 'keeper');
      fs.mkdirSync(keeper, { recursive: true });
      fs.writeFileSync(path.join(keeper, 'main.js'), '// keeper');
      fs.writeFileSync(
        path.join(keeper, 'package.json'),
        JSON.stringify({
          name: 'keeper',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
          artifacthub: {
            name: 'keeper',
            title: 'Keeper',
            version: '1.0.0',
            url: 'https://artifacthub.io/packages/headlamp/example/keeper',
            repoName: 'example',
            author: 'publisher',
          },
        })
      );

      const stagedArtifacts: string[] = [];
      for (const [operation, token] of [
        ['install', 'staged-install'],
        ['update', 'staged-update'],
      ] as const) {
        const stagingRoot = path.join(
          root,
          operation === 'install' ? '.headlamp-plugin-installs' : '.headlamp-plugin-updates'
        );
        fs.mkdirSync(stagingRoot, { recursive: true });
        const backup = path.join(stagingRoot, `staged-only.${operation}-backup-${token}`);
        const marker = path.join(stagingRoot, `staged-only.${operation}-receipt-${token}`);
        fs.mkdirSync(backup);
        fs.writeFileSync(path.join(backup, 'main.js'), '// staged-only backup');
        fs.writeFileSync(
          path.join(backup, 'package.json'),
          JSON.stringify({ name: 'staged-only', version: '1.0.0' })
        );
        fs.writeFileSync(marker, '{"version":1}\n');
        const snapshotToken = crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              inventoryPath: fs.realpathSync.native(root),
              bundleName: 'staged-only',
              operation,
              token,
            })
          )
          .digest('hex');
        const snapshot = `${receiptFile}.${snapshotToken}.snapshot`;
        fs.mkdirSync(path.dirname(snapshot), { recursive: true });
        fs.writeFileSync(snapshot, 'null\n');
        stagedArtifacts.push(backup, marker, snapshot);
      }
      const incomingOnly = path.join(
        root,
        '.headlamp-plugin-installs',
        'incoming-only.install-incoming-partial'
      );
      fs.mkdirSync(incomingOnly, { recursive: true });
      fs.writeFileSync(path.join(incomingOnly, 'main.js'), '// partial');
      stagedArtifacts.push(incomingOnly);

      // Hold a live disk lock for staged-only to prove staged-only cleanup respects locking.
      const canonicalStaged = path.join(fs.realpathSync.native(root), 'staged-only');
      const lockRoot = path.join(root, '.headlamp-plugin-locks');
      const lockDir = path.join(
        lockRoot,
        `${crypto.createHash('sha256').update(canonicalStaged).digest('hex')}.lock`
      );
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        path.join(lockDir, 'owner-cafe0003.json'),
        JSON.stringify({ pid: process.pid })
      );

      const progress = testRunner.fn();
      const manager = new MultiPluginManager(root, '', progress);
      manager._cleanupUnusedPlugins(new Set(['keeper', 'state']));
      expect(progress).toHaveBeenCalledWith({
        type: 'error',
        message: 'Error during cleanup: Plugin lifecycle operation in progress',
        raise: false,
      });
      expect(fs.existsSync(stagedArtifacts[0])).toBe(true);

      // Release the lock and rerun cleanup: staged-only and incoming-only artifacts are removed.
      fs.rmSync(lockRoot, { recursive: true, force: true });
      manager._cleanupUnusedPlugins(new Set(['keeper', 'state']));

      for (const artifact of stagedArtifacts) {
        expect(fs.existsSync(artifact)).toBe(false);
      }
      expect(fs.existsSync(path.join(root, '.headlamp-plugin-installs'))).toBe(false);
      expect(fs.existsSync(path.join(root, '.headlamp-plugin-updates'))).toBe(false);

      // A subsequent update sweep must not resurrect staged-only.
      global.fetch = testRunner.fn(
        async () =>
          new Response(
            JSON.stringify({
              package_id: 'pkg-keeper',
              name: 'keeper',
              version: '1.0.0',
              repository: {
                repository_id: 'repo-example',
                name: 'example',
                user_alias: 'publisher',
              },
              data: {
                'headlamp/plugin/archive-url':
                  'https://github.com/example/keeper/releases/download/v1.0.0/keeper.tgz',
                'headlamp/plugin/archive-checksum': '0'.repeat(64),
                'headlamp/plugin/version-compat': '>=0.20.0',
                'headlamp/plugin/distro-compat': 'in-cluster',
              },
            }),
            { status: 200 }
          )
      );
      await expect(pluginManagement.PluginManager.update('keeper', root)).rejects.toThrow(
        'No updates available'
      );
      expect(fs.existsSync(path.join(root, 'staged-only'))).toBe(false);
      expect(fs.existsSync(path.join(root, 'incoming-only'))).toBe(false);
      expect(fs.existsSync(keeper)).toBe(true);
    } finally {
      global.fetch = originalFetch;
      pluginManagement.setPluginDataPath(originalStatePath);
    }
  });
});

describe('archive and process cleanup', () => {
  let root;
  let archive;
  let metadata;
  const originalFetch = global.fetch;

  beforeEach(async () => {
    pluginManagement.setExtraFileDownloadsEnabled(true);
    pluginManagement.setLocalhostDownloadsEnabledForTesting(true);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-archive-'));
    const packageDirectory = path.join(root, 'package');
    fs.mkdirSync(packageDirectory);
    fs.writeFileSync(path.join(packageDirectory, 'main.js'), '// plugin');
    fs.writeFileSync(
      path.join(packageDirectory, 'package.json'),
      JSON.stringify({ name: '@example/example-plugin', version: '1.0.0' })
    );
    const archivePath = path.join(root, 'plugin.tar.gz');
    await tar.c({ gzip: true, file: archivePath, cwd: root }, ['package']);
    archive = fs.readFileSync(archivePath);
    metadata = {
      packageId: identity.packageId,
      name: 'example-plugin',
      display_name: 'Example',
      version: '1.0.0',
      repository: {
        repositoryId: identity.repositoryId,
        name: identity.repository,
        user_alias: 'publisher',
      },
      archiveURL: 'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
      archiveChecksum: crypto.createHash('sha256').update(archive).digest('hex'),
      versionCompat: '>=1.0.0',
      distroCompat: '',
    };
    testRunner.spyOn(os, 'tmpdir').mockReturnValue(root);
  });

  afterEach(() => {
    pluginManagement.setExtraFileDownloadsEnabled(false);
    pluginManagement.setLocalhostDownloadsEnabledForTesting(false);
    global.fetch = originalFetch;
    testRunner.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.each([
    'plugin.tgz',
    'plugin.tar',
    'plugin.tar.gz?download=1',
    'plugin.tgz?download=1',
    'plugin.tar?download=1',
  ])('recognizes supported archive URL form %s', async fileName => {
    const archiveURL = `https://github.com/example/plugin/releases/download/v1/${fileName}`;
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [archive] });
    const destination = path.join(root, 'installed');
    await pluginManagement.PluginManager.installFromPluginPkg(
      { ...metadata, archiveURL },
      destination
    );
    expect(fs.existsSync(path.join(destination, 'example-plugin', 'main.js'))).toBe(true);
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('checks compatibility, reports progress, and rejects cancellation', async () => {
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [archive] });
    const progress = testRunner.fn();
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        metadata,
        path.join(root, 'installed'),
        '1.2.0',
        progress
      )
    ).resolves.toBeUndefined();
    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: 'Checking compatibility with Headlamp version',
    });
    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: 'Headlamp version is compatible',
    });

    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        metadata,
        path.join(root, 'incompatible'),
        '0.5.0'
      )
    ).rejects.toThrow('Headlamp version is not compatible');
    const controller = new AbortController();
    controller.abort();
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        metadata,
        path.join(root, 'cancelled'),
        '',
        null,
        controller.signal
      )
    ).rejects.toThrow('Download cancelled');
  });

  test('preserves an installed bundle when cancellation occurs during validation', async () => {
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [archive] });
    const destination = path.join(root, 'installed');
    const bundle = path.join(destination, metadata.name);
    fs.mkdirSync(bundle, { recursive: true });
    fs.writeFileSync(path.join(bundle, 'main.js'), '// previous plugin');
    const controller = new AbortController();
    const readFile = fs.promises.readFile;
    testRunner.spyOn(fs.promises, 'readFile').mockImplementationOnce(async (...args) => {
      controller.abort();
      return readFile(...args);
    });

    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        metadata,
        destination,
        '',
        null,
        controller.signal
      )
    ).rejects.toThrow('Download cancelled');
    expect(fs.readFileSync(path.join(bundle, 'main.js'), 'utf8')).toBe('// previous plugin');
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('cleans temporary state after download and metadata failures', async () => {
    global.fetch = testRunner.fn().mockRejectedValue(new Error('network failed'));
    testRunner.spyOn(global, 'setTimeout').mockImplementation(runImmediately);
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        metadata,
        path.join(root, 'failed-download')
      )
    ).rejects.toThrow('Failed to fetch archive');
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );

    global.fetch = testRunner.fn().mockResolvedValue({
      ok: true,
      body: [Buffer.from('not an archive')],
    });
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        {
          ...metadata,
          archiveChecksum: crypto.createHash('sha256').update('not an archive').digest('hex'),
        },
        path.join(root, 'invalid-archive')
      )
    ).rejects.toThrow();
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('stores safe plain files and rejects unsafe download names', async () => {
    const bytes = Buffer.from('executable');
    const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [bytes] });
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        {
          ...metadata,
          archiveURL: 'https://github.com/example/plugin/releases/download/v1/..',
          archiveChecksum: checksum,
        },
        path.join(root, 'unsafe')
      )
    ).rejects.toThrow('Invalid file name in archive URL');
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('saves a safe plain file before rejecting it as an invalid plugin bundle', async () => {
    const bytes = Buffer.from('plain tool');
    const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [bytes] });
    const progress = testRunner.fn();
    const destination = path.join(root, 'plain');

    await pluginManagement.PluginManager.installFromPluginPkg(
      {
        ...metadata,
        archiveURL: 'https://github.com/example/plugin/releases/download/v1/examplectl',
        archiveChecksum: checksum,
      },
      destination,
      '',
      progress
    );

    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: expect.stringContaining('Saving file to'),
    });
    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: 'File downloaded',
    });
    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: expect.stringContaining('Invalid plugin archive'),
    });
    expect(fs.existsSync(destination)).toBe(false);
  });

  test.each([
    ['missing URL', { archiveURL: 'https://example.test/plugin' }, 'Invalid plugin/archive-url'],
    ['missing checksum', { archiveChecksum: '' }, 'Invalid plugin metadata'],
    ['bad checksum', { archiveChecksum: 'not-a-checksum' }, 'Invalid checksum'],
  ])('cleans temporary state for %s', async (_label, update, message) => {
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [archive] });
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        { ...metadata, ...update },
        path.join(root, 'invalid')
      )
    ).rejects.toThrow(message);
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('cleans temporary state for HTTP, empty, and cancelled downloads', async () => {
    for (const response of [
      { ok: false, status: 404 },
      { ok: true, body: null },
    ]) {
      global.fetch = testRunner.fn().mockResolvedValue(response);
      await expect(
        pluginManagement.PluginManager.installFromPluginPkg(
          metadata,
          path.join(root, 'failed-response')
        )
      ).rejects.toThrow();
    }

    const controller = new AbortController();
    global.fetch = testRunner.fn().mockResolvedValue({
      ok: true,
      body: (async function* () {
        controller.abort();
        yield archive;
      })(),
    });
    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        metadata,
        path.join(root, 'cancelled-body'),
        '',
        null,
        controller.signal
      )
    ).rejects.toThrow('Download cancelled');
    expect(fs.readdirSync(root).filter(entry => entry.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('rejects unsupported archive entries in-process', async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    const linkPackage = path.join(root, 'link-package');
    fs.symlinkSync(outside, linkPackage, 'dir');
    const linkArchive = path.join(root, 'link.tar.gz');
    await tar.c({ gzip: true, file: linkArchive, cwd: root }, ['link-package']);
    const bytes = fs.readFileSync(linkArchive);
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [bytes] });

    await expect(
      pluginManagement.PluginManager.installFromPluginPkg(
        {
          ...metadata,
          archiveChecksum: crypto.createHash('sha256').update(bytes).digest('hex'),
        },
        path.join(root, 'unsupported')
      )
    ).rejects.toThrow('Unsupported plugin archive entry');
  });

  test('reports and skips extra files that do not match this platform', async () => {
    global.fetch = testRunner.fn().mockResolvedValue({ ok: true, body: [archive] });
    const progress = testRunner.fn();
    await pluginManagement.PluginManager.installFromPluginPkg(
      {
        ...metadata,
        extraFiles: {
          ignored: {
            arch: 'other/arch',
            url: 'http://localhost:3000/ignored',
            checksum: '0'.repeat(64),
            output: {},
          },
        },
      },
      path.join(root, 'no-extra-match'),
      '',
      progress
    );
    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: `No extra files found for platform ${os.platform()}/${process.arch}`,
    });
  });

  test('maps valid executable outputs and ignores incomplete mappings', async () => {
    const extraBytes = Buffer.from('executable');
    const extraURL = 'http://localhost:3000/tool';
    global.fetch = testRunner.fn(async url => ({
      ok: true,
      body: [url === metadata.archiveURL ? archive : extraBytes],
    })) as unknown as typeof fetch;
    const progress = testRunner.fn();
    const destination = path.join(root, 'mapped-extra');

    await pluginManagement.PluginManager.installFromPluginPkg(
      {
        ...metadata,
        extraFiles: {
          tool: {
            arch: `${os.platform()}/${process.arch}`,
            url: extraURL,
            checksum: crypto.createHash('sha256').update(extraBytes).digest('hex'),
            output: {
              incomplete: { output: 'ignored', input: '' },
              tool: { output: 'tool.exe', input: 'tool' },
            },
          },
        },
      },
      destination,
      '',
      progress
    );

    const outputName = os.platform() === 'win32' ? 'tool.exe' : 'tool.exe';
    expect(
      fs.readFileSync(path.join(destination, 'example-plugin', 'bin', outputName), 'utf8')
    ).toBe('executable');
    expect(progress).toHaveBeenCalledWith({
      type: 'info',
      message: expect.stringContaining('Moved platform-specific file'),
    });
  });
});
