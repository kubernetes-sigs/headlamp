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

const pluginManagement = require('./plugin-management.js');
const tmp = require('tmp');
const fs = require('fs');
const path = require('path');

const PluginManager = pluginManagement.PluginManager;
const validateArchiveURL = pluginManagement.validateArchiveURL;


// Mocking progressCallback function for testing
// eslint-disable-next-line
const mockProgressCallback = jest.fn(args => {
  // console.log("Progress Callback:", args);  // Uncomment for debugging
});

const FLUX_URL = 'https://artifacthub.io/packages/headlamp/headlamp-plugins/headlamp_flux';

describe('PluginManager Test Cases', () => {
  let tempDir;

  beforeAll(async () => {
    // Create a temporary directory and install the plugin once for the entire suite.
    // Pass null so installation errors are thrown and fail test setup immediately.
    tempDir = tmp.dirSync({ unsafeCleanup: true }).name;
    await PluginManager.install(FLUX_URL, tempDir, '', null);
  }, 30000);

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('Install Plugin', async () => {
    // Verify that installing to a fresh directory emits the success callback.
    const freshDir = tmp.dirSync({ unsafeCleanup: true }).name;
    try {
      await PluginManager.install(FLUX_URL, freshDir, '', mockProgressCallback);
      expect(mockProgressCallback).toHaveBeenCalledWith({
        type: 'success',
        message: 'Plugin Installed',
      });
    } finally {
      fs.rmSync(freshDir, { recursive: true, force: true });
    }
  }, 30000);

  describe('with installed plugin', () => {
    // Each test receives its own isolated copy of the pre-installed plugin so
    // tests are fully independent — no shared mutation, no order dependency.
    // The copy is cheap (local fs) so there are no extra network calls.
    let workDir;

    beforeEach(() => {
      workDir = tmp.dirSync({ unsafeCleanup: true }).name;
      for (const entry of fs.readdirSync(tempDir)) {
        fs.cpSync(path.join(tempDir, entry), path.join(workDir, entry), { recursive: true });
      }
    });

    afterEach(() => {
      fs.rmSync(workDir, { recursive: true, force: true });
    });

    test('List Plugins', () => {
      PluginManager.list(workDir, mockProgressCallback);
      expect(mockProgressCallback).toHaveBeenCalledWith({
        type: 'success',
        message: 'Plugins Listed',
        data: expect.any(Array),
      });
    });

    test('List Plugins when package.json has no artifacthub', () => {
      // Regression test: a plugin without an artifacthub key used to throw
      // TypeError inside list(), hiding all other plugins as well.
      const noArtifactHubDir = path.join(workDir, 'no-artifacthub-plugin');
      fs.mkdirSync(noArtifactHubDir);
      fs.writeFileSync(path.join(noArtifactHubDir, 'main.js'), '');
      fs.writeFileSync(
        path.join(noArtifactHubDir, 'package.json'),
        JSON.stringify({
          name: 'no-artifacthub-plugin',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
        })
      );

      PluginManager.list(workDir, mockProgressCallback);
      expect(mockProgressCallback).toHaveBeenCalledWith({
        type: 'success',
        message: 'Plugins Listed',
        data: expect.any(Array),
      });

      const plugins = mockProgressCallback.mock.calls[0][0].data;
      const noArtifactHub = plugins.find(p => p.pluginName === 'no-artifacthub-plugin');
      expect(noArtifactHub).toBeDefined();
      expect(noArtifactHub.pluginTitle).toBeNull();
      // The pre-installed flux plugin must still be listed alongside it.
      expect(plugins.some(p => p.pluginName === '@headlamp-k8s/flux')).toBe(true);
    });

    test('List Plugins normalizes missing artifacthub subfields to null', () => {
      // artifacthub present but empty: subfields must be null, not undefined.
      const emptyDir = path.join(workDir, 'empty-artifacthub-plugin');
      fs.mkdirSync(emptyDir);
      fs.writeFileSync(path.join(emptyDir, 'main.js'), '');
      fs.writeFileSync(
        path.join(emptyDir, 'package.json'),
        JSON.stringify({
          name: 'empty-artifacthub-plugin',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
          artifacthub: {},
        })
      );

      PluginManager.list(workDir, mockProgressCallback);

      const plugins = mockProgressCallback.mock.calls[0][0].data;
      const emptyArtifactHub = plugins.find(p => p.pluginName === 'empty-artifacthub-plugin');
      expect(emptyArtifactHub).toBeDefined();
      expect(emptyArtifactHub.pluginTitle).toBeNull();
      expect(emptyArtifactHub.author).toBeNull();
    });

    test('Update Plugin throws when artifacthub URL is missing', async () => {
      const noArtifactHubDir = path.join(workDir, 'no-artifacthub-plugin');
      fs.mkdirSync(noArtifactHubDir);
      fs.writeFileSync(path.join(noArtifactHubDir, 'main.js'), '');
      fs.writeFileSync(
        path.join(noArtifactHubDir, 'package.json'),
        JSON.stringify({
          name: 'no-artifacthub-plugin',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
        })
      );

      await expect(
        PluginManager.update('no-artifacthub-plugin', workDir, '', null, null)
      ).rejects.toThrow('No artifacthub URL found for plugin');
    });

    test('Update Plugin throws when artifacthub version is missing', async () => {
      // url present but version absent: semver.lte must never see undefined.
      const partialDir = path.join(workDir, 'partial-artifacthub-plugin');
      fs.mkdirSync(partialDir);
      fs.writeFileSync(path.join(partialDir, 'main.js'), '');
      fs.writeFileSync(
        path.join(partialDir, 'package.json'),
        JSON.stringify({
          name: 'partial-artifacthub-plugin',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
          artifacthub: { url: FLUX_URL },
        })
      );

      await expect(
        PluginManager.update('partial-artifacthub-plugin', workDir, '', null, null)
      ).rejects.toThrow('No artifacthub version found for plugin');
    });

    test('No Update available for Plugin', async () => {
      const packageJSONPath = `${workDir}/headlamp_flux/package.json`;
      const packageJSON = JSON.parse(fs.readFileSync(packageJSONPath));
      packageJSON.artifacthub.version = '9999.0.0';
      fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, 2));

      await PluginManager.update('@headlamp-k8s/flux', workDir, '', mockProgressCallback);
      expect(mockProgressCallback).toHaveBeenCalledWith({
        type: 'error',
        message: 'No updates available',
      });
    }, 30000);

    test('Update Plugin', async () => {
      // Downgrade the recorded version so an update is detected.
      const packageJSONPath = `${workDir}/headlamp_flux/package.json`;
      const packageJSON = JSON.parse(fs.readFileSync(packageJSONPath));
      packageJSON.artifacthub.version = '0.0.0'; // Guarantee a strictly lower version
      fs.writeFileSync(packageJSONPath, JSON.stringify(packageJSON, null, 2));

      await PluginManager.update('@headlamp-k8s/flux', workDir, '', mockProgressCallback);
      expect(mockProgressCallback).toHaveBeenCalledWith({
        type: 'success',
        message: 'Plugin Updated',
      });
    }, 30000);

    test('Uninstall Plugin', () => {
      PluginManager.uninstall('@headlamp-k8s/flux', workDir, mockProgressCallback);
      expect(mockProgressCallback).toHaveBeenCalledWith({
        type: 'success',
        message: 'Plugin Uninstalled',
      });
    });
  });
});

describe('validateArchiveURL', () => {
  test('valid GitHub release URL', () => {
    expect(validateArchiveURL('https://github.com/kubernetes-sigs/headlamp/releases/download/v0.24.1/Headlamp-0.24.1-win-x64.exe')).toBe(true);
  });

  test('valid GitHub archive URL', () => {
    expect(validateArchiveURL('https://github.com/owner/repo/archive/refs/tags/v1.0.0.zip')).toBe(true);
  });

  test('valid Bitbucket download URL', () => {
    expect(validateArchiveURL('https://bitbucket.org/owner/repo/downloads/package-1.0.0.zip')).toBe(true);
  });

  test('valid Bitbucket get archive URL', () => {
    expect(validateArchiveURL('https://bitbucket.org/owner/repo/get/v1.0.0.tar.gz')).toBe(true);
  });

  test('valid GitLab release URL', () => {
    expect(validateArchiveURL('https://gitlab.com/gitlab-org/gitlab/-/archive/v17.2.0-ee/gitlab-v17.2.0-ee.tar.gz')).toBe(true);
  });

  test('invalid URL', () => {
    expect(validateArchiveURL('https://example.com/some/invalid/url')).toBe(false);
  });

  test('invalid GitHub URL', () => {
    expect(validateArchiveURL('https://github.com/owner/repo/invalid/path')).toBe(false);
  });

  test('invalid Bitbucket URL', () => {
    expect(validateArchiveURL('https://bitbucket.org/owner/repo/invalid/path')).toBe(false);
  });

  test('invalid GitLab URL', () => {
    expect(validateArchiveURL('https://gitlab.com/owner/repo/invalid/path')).toBe(false);
  });
});

describe('normalizeChecksum', () => {
  const hex = 'a3b4c5d6e7f8a3b4c5d6e7f8a3b4c5d6e7f8a3b4c5d6e7f8a3b4c5d6e7f80000';

  test('accepts lowercase and uppercase prefixes', () => {
    expect(pluginManagement.normalizeChecksum(`sha256:${hex}`)).toBe(hex);
    expect(pluginManagement.normalizeChecksum(`SHA256:${hex}`)).toBe(hex);
    expect(pluginManagement.normalizeChecksum(`Sha256:${hex}`)).toBe(hex);
  });

  test('accepts a digest without a prefix', () => {
    expect(pluginManagement.normalizeChecksum(hex)).toBe(hex);
  });

  test('lowercases uppercase hex, as printed by Get-FileHash', () => {
    expect(pluginManagement.normalizeChecksum(`SHA256:${hex.toUpperCase()}`)).toBe(hex);
  });

  test('trims surrounding whitespace', () => {
    expect(pluginManagement.normalizeChecksum(`  SHA256:${hex}\n`)).toBe(hex);
  });

  test('rejects values that are not a SHA-256 hex digest', () => {
    expect(() => pluginManagement.normalizeChecksum('sha256:dummy')).toThrow(
      'Invalid plugin/archive-checksum'
    );
    expect(() => pluginManagement.normalizeChecksum(`sha256:${hex}00`)).toThrow(
      'Invalid plugin/archive-checksum'
    );
    expect(() => pluginManagement.normalizeChecksum('md5:d41d8cd98f00b204e9800998ecf8427e')).toThrow(
      'Invalid plugin/archive-checksum'
    );
  });
});

describe('install with an uppercase archive-checksum', () => {
  const crypto = require('crypto');
  const tar = require('tar');
  const archiveURL =
    'https://github.com/example/checksum-plugin/releases/download/v1.0.0/checksum-plugin-1.0.0.tar.gz';
  const originalFetch = global.fetch;
  let workDir;
  let tarball;

  beforeAll(async () => {
    workDir = tmp.dirSync({ unsafeCleanup: true }).name;
    const pkgDir = path.join(workDir, 'checksum-plugin');
    fs.mkdirSync(pkgDir);
    fs.writeFileSync(path.join(pkgDir, 'main.js'), 'console.log("checksum plugin");\n');
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: 'checksum-plugin', version: '1.0.0' })
    );
    const tarballPath = path.join(workDir, 'checksum-plugin-1.0.0.tar.gz');
    await tar.c({ gzip: true, file: tarballPath, cwd: workDir }, ['checksum-plugin']);
    tarball = fs.readFileSync(tarballPath);
  });

  afterAll(() => {
    global.fetch = originalFetch;
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function mockArtifactHub(checksumAnnotation) {
    global.fetch = jest.fn(async url => {
      if (url.startsWith('https://artifacthub.io/api/v1/packages/headlamp/')) {
        return new Response(
          JSON.stringify({
            name: 'checksum-plugin',
            display_name: 'Checksum Plugin',
            version: '1.0.0',
            repository: { name: 'checksum-repo' },
            data: {
              'headlamp/plugin/archive-url': archiveURL,
              'headlamp/plugin/archive-checksum': checksumAnnotation,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === archiveURL) {
        return new Response(tarball, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
  }

  test('installs when the checksum is uppercase hex', async () => {
    const hex = crypto.createHash('sha256').update(tarball).digest('hex');
    mockArtifactHub(`SHA256:${hex.toUpperCase()}`);
    const destDir = tmp.dirSync({ unsafeCleanup: true }).name;
    try {
      await PluginManager.install(
        'https://artifacthub.io/packages/headlamp/checksum-repo/checksum-plugin',
        destDir,
        '',
        null
      );
      expect(fs.existsSync(path.join(destDir, 'checksum-plugin', 'main.js'))).toBe(true);
    } finally {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
  });

  test('still rejects a checksum that does not match', async () => {
    mockArtifactHub(`SHA256:${'0'.repeat(64)}`);
    const destDir = tmp.dirSync({ unsafeCleanup: true }).name;
    try {
      await expect(
        PluginManager.install(
          'https://artifacthub.io/packages/headlamp/checksum-repo/checksum-plugin',
          destDir,
          '',
          null
        )
      ).rejects.toThrow('Checksum mismatch.');
    } finally {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
  });
});

const fetchWithRetry = pluginManagement.fetchWithRetry;

describe('fetchWithRetry', () => {
  let originalFetch;

  beforeEach(() => {
    originalFetch = global.fetch;
    global.fetch = jest.fn();
    jest.spyOn(global, 'setTimeout').mockImplementation((cb) => cb());
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('recovers after transient failures and network rejections', async () => {
    global.fetch
      .mockResolvedValueOnce({ ok: false, status: 500 }) // 1st try fails (HTTP error)
      .mockRejectedValueOnce(new Error('Network connection dropped')) // 2nd try fails (Network error)
      .mockResolvedValueOnce({ ok: true, status: 200 }); // 3rd try succeeds

    const response = await fetchWithRetry('https://example.com/api', {}, 3);

    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(response.ok).toBe(true);
    expect(response.status).toBe(200);
  });

  test('exhausts retry budget on network rejections and throws last error', async () => {
    global.fetch.mockRejectedValue(new Error('Persistent network failure'));

    await expect(fetchWithRetry('https://example.com/api', {}, 3)).rejects.toThrow('Persistent network failure');
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  test('returns immediately on non-transient client errors', async () => {
    global.fetch.mockResolvedValueOnce({ ok: false, status: 404 }); // 1st try returns 404

    const response = await fetchWithRetry('https://example.com/api', {}, 3);

    expect(global.fetch).toHaveBeenCalledTimes(1); // Should not retry 404
    expect(response.ok).toBe(false);
    expect(response.status).toBe(404);
  });

  test('exhausts retry budget and returns last failed response for transient statuses', async () => {
    global.fetch.mockResolvedValue({ ok: false, status: 503 });

    const response = await fetchWithRetry('https://example.com/api', {}, 3);

    expect(global.fetch).toHaveBeenCalledTimes(4);
    expect(response.ok).toBe(false);
    expect(response.status).toBe(503);

    expect(global.setTimeout).toHaveBeenCalledTimes(3);
    expect(global.setTimeout).toHaveBeenNthCalledWith(1, expect.any(Function), 1000);
    expect(global.setTimeout).toHaveBeenNthCalledWith(2, expect.any(Function), 2000);
    expect(global.setTimeout).toHaveBeenNthCalledWith(3, expect.any(Function), 4000);
  });

  test('throws AbortError immediately during a request', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    global.fetch.mockRejectedValue(abortError);

    await expect(fetchWithRetry('https://example.com/api', {}, 3)).rejects.toThrow('The operation was aborted');
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('throws AbortError immediately during backoff', async () => {
    global.fetch.mockResolvedValueOnce({ ok: false, status: 500 });

    // For this test, we actually want setTimeout to block so we can abort it.
    // We'll restore setTimeout specifically for this test.
    jest.spyOn(global, 'setTimeout').mockImplementation((cb) => {
      // Don't call cb, let it hang so we can test cancellation.
      return 123; // fake timeout ID
    });
    jest.spyOn(global, 'clearTimeout').mockImplementation(() => {});

    const controller = new AbortController();
    const fetchPromise = fetchWithRetry('https://example.com/api', { signal: controller.signal }, 3);

    await Promise.resolve(); // flush fetch promise

    // Abort while it's "waiting" in the mocked setTimeout
    controller.abort();

    await expect(fetchPromise).rejects.toThrow('The operation was aborted');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.clearTimeout).toHaveBeenCalled();
  });
});


describe('archive structure', () => {
  const os = require('os');
  const tar = require('tar');
  const crypto = require('crypto');
  let root;
  let destination;
  const metadata = { name: '@example/plugin', version: '1.0.0' };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-structure-'));
    destination = path.join(root, 'installed');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function archive(files) {
    const folder = path.join(root, 'package');
    fs.mkdirSync(folder);
    for (const [name, contents] of Object.entries(files)) {
      if (contents && typeof contents === 'object') {
        fs.symlinkSync(contents.target, path.join(folder, name));
      } else if (contents === null) fs.mkdirSync(path.join(folder, name));
      else fs.writeFileSync(path.join(folder, name), contents);
    }
    const archivePath = path.join(root, 'plugin.tar.gz');
    await tar.c({ gzip: true, cwd: root, file: archivePath }, ['package']);
    const bytes = fs.readFileSync(archivePath);
    jest.spyOn(os, 'tmpdir').mockReturnValue(root);
    jest.spyOn(global, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({
      name: 'plugin', version: '1.0.0', repository: { name: 'example' },
      data: {
        'headlamp/plugin/archive-url': 'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
        'headlamp/plugin/archive-checksum': crypto.createHash('sha256').update(bytes).digest('hex'),
      },
    }) }).mockResolvedValueOnce({ ok: true, body: [bytes] });
  }

  const invalid = [
    ...['main.js', 'package.json'].flatMap(name => [false, true].map(dangling => [
      `${dangling ? 'dangling' : 'resolving'} symlink ${name}`,
      {
        'main.js': '// plugin',
        'package.json': JSON.stringify(metadata),
        ...(dangling ? {} : { 'target.txt': name === 'main.js' ? '// plugin' : JSON.stringify(metadata) }),
        [name]: { target: 'target.txt' },
      },
      new RegExp(name.replace('.', '\\.')),
    ])),
    ['missing main.js', { 'package.json': JSON.stringify(metadata) }, /main\.js/],
    ['directory main.js', { 'main.js': null, 'package.json': JSON.stringify(metadata) }, /main\.js/],
    ['missing package.json', { 'main.js': '// plugin' }, /package\.json/],
    ['invalid JSON', { 'main.js': '', 'package.json': '{' }, /package\.json/],
    ...[null, [], {}, { name: 'plugin' }, { name: '', version: '1.0.0' },
      { name: 'plugin', version: 'garbage' }].map(value => [
      `invalid metadata ${JSON.stringify(value)}`,
      { 'main.js': '', 'package.json': JSON.stringify(value) }, /package\.json/,
    ]),
  ];
  test.each(invalid)('rejects %s without replacing installed files', async (label, files, reason) => {
    const previous = path.join(destination, 'plugin');
    fs.mkdirSync(previous, { recursive: true });
    fs.writeFileSync(path.join(previous, 'main.js'), 'previous plugin');
    await archive(files);
    await expect(PluginManager.install(
      'https://artifacthub.io/packages/headlamp/example/plugin', destination
    )).rejects.toThrow(reason);
    expect(fs.readFileSync(path.join(previous, 'main.js'), 'utf8')).toBe('previous plugin');
    expect(fs.existsSync(path.join(previous, 'package.json'))).toBe(false);
    expect(fs.readdirSync(root).filter(name => name.startsWith('headlamp-plugin-temp-'))).toEqual([]);
  });

  test('reports an actionable error without success or destination creation', async () => {
    await archive({ 'package.json': JSON.stringify(metadata) });
    const progress = jest.fn();
    await PluginManager.install('https://artifacthub.io/packages/headlamp/example/plugin', destination, '', progress);
    expect(progress).toHaveBeenCalledWith({ type: 'error', message: expect.stringMatching(/Invalid plugin archive.*main\.js/) });
    expect(progress).not.toHaveBeenCalledWith({ type: 'success', message: 'Plugin Installed' });
    expect(fs.existsSync(destination)).toBe(false);
  });

  test('installs a valid package and adds managed metadata', async () => {
    await archive({ 'main.js': '// plugin', 'package.json': JSON.stringify(metadata) });
    const progress = jest.fn();
    await PluginManager.install('https://artifacthub.io/packages/headlamp/example/plugin', destination, '', progress);
    expect(fs.readFileSync(path.join(destination, 'plugin/main.js'), 'utf8')).toBe('// plugin');
    expect(JSON.parse(fs.readFileSync(path.join(destination, 'plugin/package.json'), 'utf8'))).toMatchObject({
      ...metadata, isManagedByHeadlampPlugin: true, artifacthub: { name: 'plugin', version: '1.0.0' },
    });
    expect(progress).toHaveBeenCalledWith({ type: 'success', message: 'Plugin Installed' });
  });
});

describe('extraction pipeline', () => {
  const { execFileSync } = require('child_process');
  for (const callback of [false, true]) {
    test.each(['invalid gzip', 'truncated gzip', 'invalid tar', 'valid archive'])(
      `%s settles without crashing or hanging (callback=${callback})`, kind => {
        const script = `
          const fs = require('fs');
          const os = require('os');
          const path = require('path');
          const tar = require('tar');
          const zlib = require('zlib');
          const crypto = require('crypto');
          const { PluginManager } = require('./src/plugin-management');
          (async () => {
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-pipeline-'));
            try {
              const pkg = path.join(root, 'package');
              fs.mkdirSync(pkg);
              fs.writeFileSync(path.join(pkg, 'main.js'), '// plugin');
              fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'plugin', version: '1.0.0' }));
              const file = path.join(root, 'archive.tgz');
              await tar.c({ gzip: true, file, cwd: root }, ['package']);
              let bytes = fs.readFileSync(file);
              const kind = ${JSON.stringify(kind)};
              if (kind === 'invalid gzip') bytes = Buffer.from('not gzip');
              if (kind === 'truncated gzip') bytes = bytes.subarray(0, bytes.length >> 1);
              if (kind === 'invalid tar') bytes = zlib.gzipSync(Buffer.from('not a tar archive'));
              os.tmpdir = () => root;
              const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
              global.fetch = async url => url.includes('api/v1')
                ? { ok: true, json: async () => ({ name: 'plugin', version: '1.0.0', repository: { name: 'example' }, data: {
                  'headlamp/plugin/archive-url': 'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
                  'headlamp/plugin/archive-checksum': checksum,
                } }) } : { ok: true, body: [bytes] };
              const events = [];
              let error;
              const destination = path.join(root, 'installed');
              try {
                await PluginManager.install('https://artifacthub.io/packages/headlamp/example/plugin', destination, '',
                  ${callback} ? event => events.push(event) : null);
              } catch (e) { error = e.message; }
              console.log('RESULT:' + JSON.stringify({ error, events, installed: fs.existsSync(path.join(destination, 'plugin/main.js')),
                leftovers: fs.readdirSync(root).filter(name => name.startsWith('headlamp-plugin-temp-')).length }));
            } finally { fs.rmSync(root, { recursive: true, force: true }); }
          })().catch(error => { console.error(error); process.exitCode = 1; });
        `;
        const output = execFileSync(process.execPath, ['-e', script], {
          cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000,
        });
        const result = JSON.parse(output.split('RESULT:')[1].trim());
        if (kind === 'valid archive') {
          expect(result.installed).toBe(true);
          expect(result.error).toBeUndefined();
          if (callback) expect(result.events).toContainEqual({ type: 'success', message: 'Plugin Installed' });
        } else {
          expect(result.installed).toBe(false);
          expect(result.leftovers).toBe(0);
          if (callback) {
            expect(result.events).toContainEqual({ type: 'error', message: expect.any(String) });
            expect(result.events.some(event => event.type === 'success')).toBe(false);
          } else expect(result.error).toEqual(expect.any(String));
        }
      }
    );
  }
});
