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

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type MockedFunction,
  test,
  vi,
} from 'vitest';
const pluginManagement = require('../dist/src/plugin-management');
const tmp = require('tmp');
const { spawn } = require('child_process');
const nodeCrypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PluginManager = pluginManagement.PluginManager;
const validateArchiveURL = pluginManagement.validateArchiveURL;

// Mocking progressCallback function for testing
// eslint-disable-next-line
const mockProgressCallback = vi.fn(args => {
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
    vi.clearAllMocks();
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
        fs.cpSync(path.join(tempDir, entry), path.join(workDir, entry), {
          recursive: true,
        });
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
    expect(
      validateArchiveURL(
        'https://github.com/kubernetes-sigs/headlamp/releases/download/v0.24.1/Headlamp-0.24.1-win-x64.exe'
      )
    ).toBe(true);
  });

  test('valid GitHub archive URL', () => {
    expect(validateArchiveURL('https://github.com/owner/repo/archive/refs/tags/v1.0.0.zip')).toBe(
      true
    );
  });

  test('valid Bitbucket download URL', () => {
    expect(validateArchiveURL('https://bitbucket.org/owner/repo/downloads/package-1.0.0.zip')).toBe(
      true
    );
  });

  test('valid Bitbucket get archive URL', () => {
    expect(validateArchiveURL('https://bitbucket.org/owner/repo/get/v1.0.0.tar.gz')).toBe(true);
  });

  test('valid GitLab release URL', () => {
    expect(
      validateArchiveURL(
        'https://gitlab.com/gitlab-org/gitlab/-/archive/v17.2.0-ee/gitlab-v17.2.0-ee.tar.gz'
      )
    ).toBe(true);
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

  test('rejects the former test plugin repository URL', () => {
    expect(validateArchiveURL('https://github.com/yolossn/headlamp-plugins/')).toBe(false);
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
    expect(() => pluginManagement.normalizeChecksum('sha256:dummy')).toThrow('Invalid checksum');
    expect(() => pluginManagement.normalizeChecksum(`sha256:${hex}00`)).toThrow('Invalid checksum');
    expect(() =>
      pluginManagement.normalizeChecksum('md5:d41d8cd98f00b204e9800998ecf8427e')
    ).toThrow('Invalid checksum');
  });
});

describe('shared pluginctl behavior', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('fetches a requested Artifact Hub plugin version', async () => {
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          name: 'example-plugin',
          version: '2.0.0',
          available_versions: [{ version: '2.0.0' }, { version: '1.0.0' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          package_id: 'package-id',
          name: 'example-plugin',
          display_name: 'Example plugin',
          version: '1.0.0',
          repository: {
            repository_id: 'repository-id',
            name: 'example-repository',
            user_alias: 'publisher',
          },
          data: {
            'headlamp/plugin/archive-url':
              'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
            'headlamp/plugin/archive-checksum': '0'.repeat(64),
            'headlamp/plugin/version-compat': '>=0.22',
            'headlamp/plugin/distro-compat': 'desktop',
          },
        }),
      });

    const plugin = await PluginManager.fetchPluginInfo(
      'https://artifacthub.io/packages/headlamp/example-repository/example-plugin',
      { pluginVersion: '1.0.0' }
    );

    expect(global.fetch).toHaveBeenLastCalledWith(
      'https://artifacthub.io/api/v1/packages/headlamp/example-repository/example-plugin/1.0.0',
      { redirect: 'follow', follow: 10, signal: null }
    );
    expect(plugin).toMatchObject({ version: '1.0.0', packageId: 'package-id' });
  });

  test('lists no plugins when the configured directory is absent', () => {
    const root = tmp.dirSync({ unsafeCleanup: true });
    const folder = path.join(root.name, 'missing-plugins-directory');
    expect(PluginManager.list(folder)).toEqual([]);
    root.removeCallback();
  });

  test('lists a managed plugin whose optional Artifact Hub metadata is missing', () => {
    const root = tmp.dirSync({ unsafeCleanup: true });
    try {
      const pluginDir = path.join(root.name, 'legacy-plugin');
      fs.mkdirSync(pluginDir);
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'legacy-plugin',
          version: '1.2.3',
          isManagedByHeadlampPlugin: true,
        })
      );

      expect(PluginManager.list(root.name)).toEqual([
        {
          pluginName: 'legacy-plugin',
          pluginTitle: 'legacy-plugin',
          pluginVersion: '1.2.3',
          folderName: 'legacy-plugin',
          artifacthubURL: '',
          repoName: '',
          author: '',
          artifacthubVersion: '',
        },
      ]);
    } finally {
      root.removeCallback();
    }
  });

  test.each(['', '.', '..', '../escape', 'nested/plugin', 'nested\\plugin', 'bad\0name'])(
    'rejects unsafe plugin metadata name %p',
    async name => {
      await expect(
        PluginManager.installFromPluginPkg(
          {
            name,
            packageId: '',
            display_name: '',
            repository: { repositoryId: '', name: '', user_alias: '' },
            version: '1.0.0',
            archiveURL: '',
            archiveChecksum: '',
            distroCompat: '',
            versionCompat: '',
          },
          tmp.tmpNameSync()
        )
      ).rejects.toThrow('Invalid plugin name');
    }
  );

  test('rejects traversal metadata before recovery can touch the inventory parent', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-traversal-'));
    const destination = path.join(parent, 'plugins');
    const sentinel = path.join(parent, 'keep.txt');
    fs.mkdirSync(path.join(destination, '.headlamp-plugin-installs'), {
      recursive: true,
    });
    fs.writeFileSync(sentinel, 'keep');

    try {
      await expect(
        PluginManager.installFromPluginPkg(
          {
            name: '..',
            packageId: '',
            display_name: '',
            repository: { repositoryId: '', name: '', user_alias: '' },
            version: '1.0.0',
            archiveURL: '',
            archiveChecksum: '',
            distroCompat: '',
            versionCompat: '',
          },
          destination
        )
      ).rejects.toThrow('Invalid plugin name');
      expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
    } finally {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('waits for a lifecycle lock held by another process and remains abortable', async () => {
    const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-process-lock-'));
    const bundlePath = path.join(fs.realpathSync(destination), 'plugin');
    const lockRoot = path.join(destination, '.headlamp-plugin-locks');
    const lockName = `${nodeCrypto.createHash('sha256').update(bundlePath).digest('hex')}.lock`;
    const lockPath = path.join(lockRoot, lockName);
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const fs=require('fs');fs.mkdirSync(process.argv[1],{recursive:true});fs.writeFileSync(require('path').join(process.argv[1],'owner.json'),JSON.stringify({pid:process.pid}));console.log('locked');setInterval(()=>{},1000);`,
        lockPath,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    await new Promise((resolve, reject) => {
      child.stdout.once('data', () => resolve(undefined));
      child.once('error', reject);
    });
    const controller = new AbortController();
    const operation = PluginManager.installFromPluginPkg(
      {
        name: 'plugin',
        packageId: '',
        display_name: '',
        repository: { repositoryId: '', name: '', user_alias: '' },
        version: '1.0.0',
        archiveURL: 'https://example.test/plugin.tar.gz',
        archiveChecksum: '0'.repeat(64),
        distroCompat: '',
        versionCompat: '',
      },
      destination,
      '',
      null,
      controller.signal
    );

    try {
      controller.abort();
      await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
      expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
    } finally {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
      fs.rmSync(destination, { recursive: true, force: true });
    }
  });

  test('reacquires a lifecycle lock after another process removes the lock root', async () => {
    const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-lock-handoff-'));
    const pluginModule = require.resolve('../dist/src/plugin-management');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {PluginManager}=require(process.argv[1]);global.fetch=async()=>{console.log('locked');await new Promise(resolve=>process.stdin.once('data',resolve));return new Response('not found',{status:404})};PluginManager.installFromPluginPkg({name:'plugin',packageId:'',display_name:'',repository:{repositoryId:'',name:'',user_alias:''},version:'1.0.0',archiveURL:'https://github.com/example/plugin/releases/download/v1/plugin.tgz',archiveChecksum:'${'0'.repeat(
          64
        )}',distroCompat:'',versionCompat:''},process.argv[2]).catch(()=>{});`,
        pluginModule,
        destination,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] }
    );
    await new Promise((resolve, reject) => {
      child.stdout.once('data', () => resolve(undefined));
      child.once('error', reject);
    });
    try {
      const operation = PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '1.0.0',
          archiveURL: '',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination
      );
      await new Promise(resolve => setTimeout(resolve, 75));
      child.stdin.write('release\n');
      await expect(operation).rejects.toThrow('Invalid plugin/archive-url');
      expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise(resolve => child.once('exit', resolve));
      }
      fs.rmSync(destination, { recursive: true, force: true });
    }
  });

  test('keeps a stable lock path across inventory creation in a three-process handoff', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-inventory-handoff-'));
    const destination = path.join(parent, 'plugins');
    const logFile = path.join(parent, 'events.log');
    const pluginModule = require.resolve('../dist/src/plugin-management');
    const workerCode = `
      const fs = require('fs');
      const path = require('path');
      const { PluginManager } = require(process.argv[1]);
      const destination = process.argv[2];
      const name = process.argv[3];
      const logFile = process.argv[4];
      const createBundle = process.argv[5] === '1';
      global.fetch = async () => {
        fs.appendFileSync(logFile, name + ':acquired\\n');
        console.log('locked');
        await new Promise(resolve => process.stdin.once('data', resolve));
        process.stdin.pause();
        if (createBundle) {
          const bundleDir = path.join(destination, 'plugin');
          fs.mkdirSync(bundleDir, { recursive: true });
          fs.writeFileSync(path.join(bundleDir, 'main.js'), '// installed by ' + name);
          fs.writeFileSync(
            path.join(bundleDir, 'package.json'),
            JSON.stringify({ name: 'plugin', version: '1.0.0', isManagedByHeadlampPlugin: true })
          );
        }
        fs.appendFileSync(logFile, name + ':released\\n');
        return new Response('not found', { status: 404 });
      };
      PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '1.0.0',
          archiveURL: 'https://github.com/example/plugin/releases/download/v1/plugin.tgz',
          archiveChecksum: '${'0'.repeat(64)}',
          distroCompat: '',
          versionCompat: '',
        },
        destination
      ).catch(() => {});
    `;
    const spawnWorker = (label: string, createBundle: boolean) =>
      spawn(
        process.execPath,
        ['-e', workerCode, pluginModule, destination, label, logFile, createBundle ? '1' : '0'],
        { stdio: ['pipe', 'pipe', 'inherit'] }
      );
    const waitLocked = (child: ReturnType<typeof spawn>) =>
      new Promise<void>((resolve, reject) => {
        child.stdout!.once('data', () => resolve());
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`worker exited early: ${code}`)));
      });
    const waitExit = (child: ReturnType<typeof spawn>) =>
      child.exitCode === null && child.signalCode === null
        ? new Promise<void>(resolve => child.once('exit', () => resolve()))
        : Promise.resolve();

    const p1 = spawnWorker('p1', true);
    let p2: ReturnType<typeof spawn> | undefined;
    let p3: ReturnType<typeof spawn> | undefined;
    try {
      await waitLocked(p1);
      expect(fs.existsSync(path.join(parent, '.headlamp-plugin-locks'))).toBe(false);
      expect(fs.existsSync(path.join(destination, '.headlamp-plugin-locks'))).toBe(true);

      p2 = spawnWorker('p2', false);
      let p2Locked = false;
      const p2LockPromise = waitLocked(p2).then(() => {
        p2Locked = true;
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(p2Locked).toBe(false);

      p1.stdin!.end('go\n');
      await waitExit(p1);
      await p2LockPromise;

      expect(() => PluginManager.uninstall('plugin', destination)).toThrow(
        'Plugin lifecycle operation in progress'
      );

      p3 = spawnWorker('p3', false);
      let p3Locked = false;
      const p3LockPromise = waitLocked(p3).then(() => {
        p3Locked = true;
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(p3Locked).toBe(false);

      p2.stdin!.end('go\n');
      await waitExit(p2);
      await p3LockPromise;

      p3.stdin!.end('go\n');
      await waitExit(p3);

      expect(fs.readFileSync(logFile, 'utf8').trim().split('\n')).toEqual([
        'p1:acquired',
        'p1:released',
        'p2:acquired',
        'p2:released',
        'p3:acquired',
        'p3:released',
      ]);
      expect(fs.existsSync(path.join(parent, '.headlamp-plugin-locks'))).toBe(false);
      expect(fs.existsSync(path.join(destination, '.headlamp-plugin-locks'))).toBe(false);
    } finally {
      for (const child of [p1, p2, p3]) {
        if (child && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          await waitExit(child);
        }
      }
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('does not let stale-lock reclamation remove a newer owner lock in async or sync acquisition', async () => {
    const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-stale-race-'));
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0', isManagedByHeadlampPlugin: true })
    );
    const canonicalDest = fs.realpathSync.native(destination);
    const canonicalBundle = path.join(canonicalDest, 'plugin');
    const lockRoot = path.join(canonicalDest, '.headlamp-plugin-locks');
    const lockKey = nodeCrypto.createHash('sha256').update(canonicalBundle).digest('hex');
    const lockPath = path.join(lockRoot, `${lockKey}.lock`);

    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await new Promise(resolve => deadChild.once('exit', resolve));
    const deadPid = deadChild.pid!;
    const liveChild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000);'], {
      stdio: 'ignore',
    });
    const originalFetch = global.fetch;

    const controller = new AbortController();
    let asyncOp: Promise<void> | undefined;
    try {
      // Ensure Node's lazy rimraf loader captures the real fs.unlinkSync before spying on it.
      fs.rmSync(path.join(destination, '__init_rimraf__'), { force: true });
      // Async path: stale owner observed, then replaced by a live owner before unlink runs.
      const staleOwnerA = path.join(lockPath, 'owner-dead0001.json');
      const liveOwnerA = path.join(lockPath, 'owner-cafe0001.json');
      const orphanClaim = path.join(lockRoot, `${lockKey}.lock.claim-dead0002`);
      fs.mkdirSync(lockPath, { recursive: true });
      fs.writeFileSync(staleOwnerA, JSON.stringify({ pid: deadPid }));
      fs.mkdirSync(orphanClaim, { recursive: true });
      fs.writeFileSync(
        path.join(orphanClaim, 'owner-dead0002.json'),
        JSON.stringify({ pid: deadPid })
      );

      const realUnlink = fs.unlinkSync.bind(fs);
      let asyncRaced = false;
      const asyncUnlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
        if (!asyncRaced && String(target) === staleOwnerA) {
          asyncRaced = true;
          realUnlink(staleOwnerA);
          fs.rmdirSync(lockPath);
          fs.mkdirSync(lockPath);
          fs.writeFileSync(liveOwnerA, JSON.stringify({ pid: liveChild.pid }));
        }
        return realUnlink(target);
      });

      let enteredFetch = false;
      global.fetch = vi.fn(async () => {
        enteredFetch = true;
        return new Response('not found', { status: 404 });
      });

      asyncOp = PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '1.0.0',
          archiveURL: 'https://github.com/example/plugin/releases/download/v1/plugin.tgz',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination,
        '',
        null,
        controller.signal
      );

      await new Promise(resolve => setTimeout(resolve, 100));
      expect(asyncRaced).toBe(true);
      expect(enteredFetch).toBe(false);
      expect(fs.existsSync(liveOwnerA)).toBe(true);

      // Release the live owner so the waiting async installer acquires and sweeps stale claims.
      realUnlink(liveOwnerA);
      try {
        fs.rmdirSync(lockPath);
      } catch {
        // The waiting installer may already have replaced the empty lock directory.
      }
      await expect(asyncOp).rejects.toThrow('Failed to download file. Status code: 404');
      expect(enteredFetch).toBe(true);
      expect(fs.existsSync(orphanClaim)).toBe(false);
      expect(fs.existsSync(lockRoot)).toBe(false);
      asyncUnlinkSpy.mockRestore();

      // Sync path: stale owner observed, then replaced by a live owner before unlink runs.
      const staleOwnerB = path.join(lockPath, 'owner-dead0003.json');
      const liveOwnerB = path.join(lockPath, 'owner-cafe0002.json');
      fs.mkdirSync(lockPath, { recursive: true });
      fs.writeFileSync(staleOwnerB, JSON.stringify({ pid: deadPid }));

      let syncRaced = false;
      const syncUnlinkSpy = vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
        if (!syncRaced && String(target) === staleOwnerB) {
          syncRaced = true;
          realUnlink(staleOwnerB);
          fs.rmdirSync(lockPath);
          fs.mkdirSync(lockPath);
          fs.writeFileSync(liveOwnerB, JSON.stringify({ pid: liveChild.pid }));
        }
        return realUnlink(target);
      });

      expect(() => PluginManager.uninstall('plugin', destination)).toThrow(
        'Plugin lifecycle operation in progress'
      );
      expect(syncRaced).toBe(true);
      expect(fs.existsSync(liveOwnerB)).toBe(true);
      expect(fs.existsSync(pluginDir)).toBe(true);
      syncUnlinkSpy.mockRestore();

      // Once the owner exits, sync uninstall reclaims the genuinely stale lock cleanly.
      liveChild.kill('SIGTERM');
      await new Promise(resolve => liveChild.once('exit', resolve));
      PluginManager.uninstall('plugin', destination);
      expect(fs.existsSync(pluginDir)).toBe(false);
      expect(fs.existsSync(lockRoot)).toBe(false);
    } finally {
      controller.abort();
      await asyncOp?.catch(() => {});
      global.fetch = originalFetch;
      vi.restoreAllMocks();
      if (liveChild.exitCode === null && liveChild.signalCode === null) {
        liveChild.kill('SIGTERM');
        await new Promise(resolve => liveChild.once('exit', resolve));
      }
      fs.rmSync(destination, { recursive: true, force: true });
    }
  });

  test('handles corrupt stale owners, unknown lock files, Windows EPERM contention, and ENOENT lock retries', () => {
    const destination = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-lock-edges-'));
    const pluginDir = path.join(destination, 'plugin');
    const canonicalDest = fs.realpathSync.native(destination);
    const lockRoot = path.join(canonicalDest, '.headlamp-plugin-locks');
    const lockKey = nodeCrypto
      .createHash('sha256')
      .update(path.join(canonicalDest, 'plugin'))
      .digest('hex');
    const lockPath = path.join(lockRoot, `${lockKey}.lock`);
    const makePlugin = () => {
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 'plugin', version: '1.0.0', isManagedByHeadlampPlugin: true })
      );
    };

    try {
      // Unknown file inside the lock directory is not treated as a stale owner.
      makePlugin();
      fs.mkdirSync(lockPath, { recursive: true });
      fs.writeFileSync(path.join(lockPath, 'unexpected.txt'), 'keep');
      expect(() => PluginManager.uninstall('plugin', destination)).toThrow(
        'Plugin lifecycle operation in progress'
      );
      fs.rmSync(lockPath, { recursive: true, force: true });

      // Corrupt owner file older than 1s is reclaimed even under Windows-style EPERM contention.
      const corruptOwner = path.join(lockPath, 'owner.json');
      fs.mkdirSync(lockPath, { recursive: true });
      fs.writeFileSync(corruptOwner, '{broken');
      const oldTime = new Date(Date.now() - 5000);
      fs.utimesSync(corruptOwner, oldTime, oldTime);
      const realRename = fs.renameSync.bind(fs);
      let injectedEperm = false;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
        if (!injectedEperm && String(target) === lockPath) {
          injectedEperm = true;
          throw Object.assign(new Error('windows lock exists'), { code: 'EPERM' });
        }
        return realRename(source, target);
      });
      PluginManager.uninstall('plugin', destination);
      expect(injectedEperm).toBe(true);
      expect(fs.existsSync(pluginDir)).toBe(false);
      renameSpy.mockRestore();

      // ENOENT during lock directory creation retries cleanly and acquires.
      makePlugin();
      const realMkdir = fs.mkdirSync.bind(fs);
      let injectedEnoent = false;
      const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation((target, options) => {
        if (!injectedEnoent && String(target).includes('.claim-')) {
          injectedEnoent = true;
          throw Object.assign(new Error('root removed'), { code: 'ENOENT' });
        }
        return realMkdir(target, options as Parameters<typeof fs.mkdirSync>[1]);
      });
      PluginManager.uninstall('plugin', destination);
      expect(injectedEnoent).toBe(true);
      expect(fs.existsSync(pluginDir)).toBe(false);
      mkdirSpy.mockRestore();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(destination, { recursive: true, force: true });
    }
  });

  test('fails promptly on dangling inventory symlinks and bounds persistent ENOENT lock retries', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-dangling-lock-'));
    const danglingInventory = path.join(parent, 'dangling-plugins');
    const existingInventory = path.join(parent, 'existing-plugins');
    const pluginDir = path.join(existingInventory, 'plugin');
    const pkg = {
      name: 'plugin',
      packageId: '',
      display_name: '',
      repository: { repositoryId: '', name: '', user_alias: '' },
      version: '1.0.0',
      archiveURL: 'https://example.test/plugin.tar.gz',
      archiveChecksum: '0'.repeat(64),
      distroCompat: '',
      versionCompat: '',
    };

    try {
      // Dangling symlink fails immediately instead of looping on ENOENT.
      fs.symlinkSync(path.join(parent, 'missing-target'), danglingInventory);
      await expect(
        PluginManager.installFromPluginPkg(pkg, danglingInventory)
      ).rejects.toMatchObject({ code: 'EEXIST' });

      // Persistent ENOENT yields to the event loop and fails after bounded retries (async & sync).
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 'plugin', version: '1.0.0', isManagedByHeadlampPlugin: true })
      );
      const realMkdir = fs.mkdirSync.bind(fs);
      let asyncAttempts = 0;
      const mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockImplementation((target, options) => {
        if (String(target).includes('.claim-')) {
          asyncAttempts++;
          throw Object.assign(new Error('persistent missing root'), { code: 'ENOENT' });
        }
        return realMkdir(target, options as Parameters<typeof fs.mkdirSync>[1]);
      });

      let timerRan = false;
      const timer = setTimeout(() => {
        timerRan = true;
      }, 10);
      await expect(
        PluginManager.installFromPluginPkg(pkg, existingInventory)
      ).rejects.toMatchObject({ code: 'ENOENT' });
      clearTimeout(timer);
      expect(timerRan).toBe(true);
      expect(asyncAttempts).toBe(10);

      expect(() => PluginManager.uninstall('plugin', existingInventory)).toThrow(
        'persistent missing root'
      );
      mkdirSpy.mockRestore();
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });

  test('lists plugins from the default user-plugins directory', () => {
    const root = tmp.dirSync({ unsafeCleanup: true });
    const envPathsId = require.resolve('env-paths');
    const pluginManagementId = require.resolve('../dist/src/plugin-management');
    const originalEnvPaths = require.cache[envPathsId];
    const originalPluginManagement = require.cache[pluginManagementId];
    try {
      require.cache[envPathsId] = {
        id: envPathsId,
        filename: envPathsId,
        loaded: true,
        exports: () => ({
          data: root.name,
          config: root.name,
        }),
      } as NodeJS.Module;
      delete require.cache[pluginManagementId];
      const isolatedPluginManagement = require('../dist/src/plugin-management');
      const pluginDir = path.join(
        isolatedPluginManagement.defaultUserPluginsDir(),
        'example-plugin'
      );
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'example-plugin',
          artifacthub: {},
          isManagedByHeadlampPlugin: true,
        })
      );

      expect(
        isolatedPluginManagement.PluginManager.list().map(plugin => plugin.folderName)
      ).toEqual(['example-plugin']);
    } finally {
      if (originalEnvPaths) {
        require.cache[envPathsId] = originalEnvPaths;
      } else {
        delete require.cache[envPathsId];
      }
      if (originalPluginManagement) {
        require.cache[pluginManagementId] = originalPluginManagement;
      } else {
        delete require.cache[pluginManagementId];
      }
      root.removeCallback();
    }
  });

  test('updates desktop-owned state path exports when configured', () => {
    const originalPath = pluginManagement.preparedPluginScriptsPath();
    const root = tmp.dirSync({ unsafeCleanup: true });
    try {
      pluginManagement.setPluginDataPath(root.name);
      expect(pluginManagement.PREPARED_PLUGIN_SCRIPTS_PATH).toBe(
        path.join(root.name, 'prepared-plugin-scripts')
      );
      expect(pluginManagement.PREPARED_PLUGIN_EXECUTABLES_PATH).toBe(
        path.join(root.name, 'prepared-plugin-executables')
      );
      expect(pluginManagement.PLUGIN_INSTALLATION_RECEIPTS_PATH).toBe(
        path.join(root.name, 'plugin-installation-receipts.json')
      );
    } finally {
      pluginManagement.setPluginDataPath(path.dirname(originalPath));
      root.removeCallback();
    }
  });

  test('exports lifecycle helpers directly without loading bulk management', () => {
    const multiPluginManagement = require.resolve('../dist/src/multi-plugin-management');
    const desktopEntrypoint = require.resolve('@headlamp-k8s/pluginctl/plugin-management');
    delete require.cache[multiPluginManagement];
    delete require.cache[desktopEntrypoint];

    require('@headlamp-k8s/pluginctl/plugin-management');

    expect(desktopEntrypoint).toBe(require.resolve('../dist/src/plugin-management'));
    expect(require.cache[multiPluginManagement]).toBeUndefined();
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
    global.fetch = vi.fn(async input => {
      const url = String(input);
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

describe('installation receipts', () => {
  const crypto = require('crypto');
  const tar = require('tar');
  const pluginURL = 'https://artifacthub.io/packages/headlamp/example/plugin';
  const apiURL = 'https://artifacthub.io/api/v1/packages/headlamp/example/plugin';
  const packageId = '11111111-1111-4111-8111-111111111111';
  const repositoryId = '22222222-2222-4222-8222-222222222222';
  const identity = {
    repository: 'example',
    package: 'plugin',
    packageId,
    repositoryId,
  };
  const originalFetch = global.fetch;
  let root;
  let originalDataPath;
  let receiptFile;
  let destination;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-receipts-'));
    originalDataPath = path.dirname(pluginManagement.PLUGIN_INSTALLATION_RECEIPTS_PATH);
    destination = path.join(root, 'user-plugins');
    receiptFile = path.join(root, 'app-state', 'plugin-installation-receipts.json');
  });

  afterEach(() => {
    global.fetch = originalFetch;
    pluginManagement.setInstallationIntegrityEnabled(false);
    pluginManagement.setPluginDataPath(originalDataPath);
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function mockPlugin(version) {
    const folderName = `archive-${version}`;
    const folder = path.join(root, folderName);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'main.js'), `// plugin ${version}`);
    fs.writeFileSync(
      path.join(folder, 'package.json'),
      JSON.stringify({ name: 'plugin', version })
    );
    const archivePath = path.join(root, `${folderName}.tar.gz`);
    await tar.c({ gzip: true, cwd: root, file: archivePath }, [folderName]);
    const archive = fs.readFileSync(archivePath);
    const archiveURL = `https://github.com/example/plugin/releases/download/v${version}/plugin.tar.gz`;
    const checksum = crypto.createHash('sha256').update(archive).digest('hex');
    global.fetch = vi.fn(async url => {
      if (url === apiURL) {
        return new Response(
          JSON.stringify({
            package_id: packageId,
            name: 'plugin',
            version,
            repository: {
              repository_id: repositoryId,
              name: 'example',
              user_alias: 'publisher',
            },
            data: {
              'headlamp/plugin/archive-url': archiveURL,
              'headlamp/plugin/archive-checksum': checksum,
            },
          }),
          { status: 200 }
        );
      }
      if (url === archiveURL) return new Response(archive, { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });
    return {
      packageId,
      name: 'plugin',
      display_name: 'Plugin',
      version,
      repository: {
        repositoryId,
        name: 'example',
        user_alias: 'publisher',
      },
      archiveURL,
      archiveChecksum: checksum,
      distroCompat: '',
      versionCompat: '',
    };
  }

  test('keeps installation receipts disabled by default', async () => {
    await mockPlugin('1.0.0');
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));

    await PluginManager.install(pluginURL, destination);

    expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(true);
    expect(fs.existsSync(receiptFile)).toBe(false);
  });

  test('records an enabled receipt in the configured app state directory', async () => {
    await mockPlugin('1.0.0');
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);

    await PluginManager.install(pluginURL, destination);

    expect(fs.existsSync(receiptFile)).toBe(true);
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(
        path.join(destination, 'plugin'),
        identity,
        receiptFile
      )
    ).resolves.toBe(true);
  });

  test('removes a newly installed bundle when writing its receipt fails', async () => {
    await mockPlugin('1.0.0');
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    const renameSync = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === receiptFile) throw new Error('receipt write failed');
      return renameSync(source, target);
    });

    await expect(PluginManager.install(pluginURL, destination)).rejects.toThrow(
      'receipt write failed'
    );
    expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
  });

  test('restores the previous bundle and receipt when an update receipt write fails', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          name: 'plugin',
          title: 'Plugin',
          url: pluginURL,
          version: '1.0.0',
          repoName: 'example',
          author: 'publisher',
        },
      })
    );
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
    await mockPlugin('2.0.0');
    const renameSync = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === receiptFile) throw new Error('receipt write failed');
      return renameSync(source, target);
    });

    await expect(PluginManager.update('plugin', destination)).rejects.toThrow(
      'receipt write failed'
    );

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// old plugin');
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'))).version).toBe('1.0.0');
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
    ).resolves.toBe(true);
  });

  test('restores an existing bundle when a reinstall receipt write fails', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
    await mockPlugin('2.0.0');
    const renameSync = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === receiptFile) throw new Error('receipt write failed');
      return renameSync(source, target);
    });

    await expect(PluginManager.install(pluginURL, destination)).rejects.toThrow(
      'receipt write failed'
    );

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// old plugin');
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'))).version).toBe('1.0.0');
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
    ).resolves.toBe(true);
  });

  test.each(['install', 'update'])(
    'restores the old receipt when %s fails after persisting the replacement receipt',
    async operation => {
      const pluginDir = path.join(destination, 'plugin');
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'plugin',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
          artifacthub: {
            name: 'plugin',
            title: 'Plugin',
            url: pluginURL,
            version: '1.0.0',
            repoName: 'example',
            author: 'publisher',
          },
        })
      );
      pluginManagement.setPluginDataPath(path.dirname(receiptFile));
      pluginManagement.setInstallationIntegrityEnabled(true);
      await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
      await mockPlugin('2.0.0');
      const writeFileSync = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, options) => {
        if (path.basename(String(target)).includes(`.${operation}-commit-`)) {
          throw new Error('commit marker failed');
        }
        return writeFileSync(target, data, options);
      });

      const change =
        operation === 'install'
          ? PluginManager.install(pluginURL, destination)
          : PluginManager.update('plugin', destination);
      await expect(change).rejects.toThrow('commit marker failed');

      expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// old plugin');
      await expect(
        pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
      ).resolves.toBe(true);
    }
  );

  test.each(['install', 'update'])(
    'restores the old receipt while recovering an interrupted %s',
    async operation => {
      const pluginDir = path.join(destination, 'plugin');
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'plugin',
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
          artifacthub: {
            name: 'plugin',
            title: 'Plugin',
            url: pluginURL,
            version: '1.0.0',
            repoName: 'example',
            author: 'publisher',
          },
        })
      );
      pluginManagement.setPluginDataPath(path.dirname(receiptFile));
      pluginManagement.setInstallationIntegrityEnabled(true);
      await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
      const oldReceipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8')).receipts[0];
      const stagingRoot = path.join(
        destination,
        operation === 'install' ? '.headlamp-plugin-installs' : '.headlamp-plugin-updates'
      );
      const backup = path.join(stagingRoot, `plugin.${operation}-backup-interrupted`);
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.cpSync(pluginDir, backup, { recursive: true });
      fs.rmSync(pluginDir, { recursive: true, force: true });
      fs.mkdirSync(pluginDir);
      fs.writeFileSync(path.join(pluginDir, 'main.js'), '// uncommitted plugin');
      fs.writeFileSync(
        path.join(pluginDir, 'package.json'),
        JSON.stringify({ name: 'plugin', version: '2.0.0' })
      );
      await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
      const token = nodeCrypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            inventoryPath: fs.realpathSync(destination),
            bundleName: 'plugin',
            operation,
            token: 'interrupted',
          })
        )
        .digest('hex');
      fs.writeFileSync(`${receiptFile}.${token}.snapshot`, `${JSON.stringify(oldReceipt)}\n`);
      fs.writeFileSync(
        path.join(stagingRoot, `plugin.${operation}-receipt-interrupted`),
        '{"version":1}\n'
      );

      if (operation === 'install') {
        await expect(
          PluginManager.installFromPluginPkg(
            {
              name: 'plugin',
              packageId: '',
              display_name: '',
              repository: { repositoryId: '', name: '', user_alias: '' },
              version: '3.0.0',
              archiveURL: '',
              archiveChecksum: '0'.repeat(64),
              distroCompat: '',
              versionCompat: '',
            },
            destination
          )
        ).rejects.toThrow('Invalid plugin/archive-url');
      } else {
        global.fetch = vi.fn().mockResolvedValue(new Response('not found', { status: 404 }));
        await expect(PluginManager.update('plugin', destination)).rejects.toThrow();
      }

      expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// old plugin');
      await expect(
        pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
      ).resolves.toBe(true);
    }
  );

  test('rejects a receipt snapshot outside the app-owned bundle location', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// uncommitted plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '2.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(stagingRoot, 'plugin.install-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    const snapshotToken = nodeCrypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          inventoryPath: fs.realpathSync(destination),
          bundleName: 'plugin',
          operation: 'install',
          token: 'interrupted',
        })
      )
      .digest('hex');
    fs.mkdirSync(path.dirname(receiptFile), { recursive: true });
    fs.writeFileSync(
      `${receiptFile}.${snapshotToken}.snapshot`,
      `${JSON.stringify({
        inventoryPath: root,
        bundleName: 'plugin',
        repository: 'example',
        package: 'plugin',
        packageId: packageId,
        repositoryId,
        files: {},
      })}\n`
    );
    fs.writeFileSync(
      path.join(stagingRoot, 'plugin.install-receipt-interrupted'),
      '{"version":1}\n'
    );

    await expect(
      PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '3.0.0',
          archiveURL: '',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination
      )
    ).rejects.toThrow('Invalid plugin installation receipt snapshot');

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// uncommitted plugin');
    expect(fs.existsSync(backup)).toBe(true);
  });

  test('rejects receipt snapshot markers pointing inside the inventory or to non-receipt files', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// uncommitted plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '2.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(stagingRoot, 'plugin.install-backup-tampered');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    const markerPath = path.join(stagingRoot, 'plugin.install-receipt-tampered');
    const invalidPkg = {
      name: 'plugin',
      packageId: '',
      display_name: '',
      repository: { repositoryId: '', name: '', user_alias: '' },
      version: '3.0.0',
      archiveURL: '',
      archiveChecksum: '0'.repeat(64),
      distroCompat: '',
      versionCompat: '',
    };

    const symlinkStoreDir = path.join(root, 'symlink-store');
    const symlinkStore = path.join(symlinkStoreDir, 'plugin-installation-receipts.json');
    const symlinkTarget = path.join(root, 'target.json');
    fs.mkdirSync(symlinkStoreDir, { recursive: true });
    fs.writeFileSync(symlinkTarget, '{"version":1,"receipts":[]}\n');
    fs.symlinkSync(symlinkTarget, symlinkStore);

    for (const badTarget of [
      path.join(destination, 'plugin-installation-receipts.json'),
      path.join(root, 'not-a-receipt-store.json'),
      symlinkStore,
    ]) {
      fs.writeFileSync(markerPath, `${JSON.stringify({ version: 1, receiptFile: badTarget })}\n`);
      await expect(PluginManager.installFromPluginPkg(invalidPkg, destination)).rejects.toThrow(
        'Invalid plugin installation receipt snapshot marker'
      );
    }

    // Reject a symlinked snapshot file in app-owned state.
    const realStoreDir = path.join(root, 'real-store');
    const realStore = path.join(realStoreDir, 'plugin-installation-receipts.json');
    fs.mkdirSync(realStoreDir, { recursive: true });
    const snapshotToken = nodeCrypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          inventoryPath: fs.realpathSync(destination),
          bundleName: 'plugin',
          operation: 'install',
          token: 'tampered',
        })
      )
      .digest('hex');
    fs.symlinkSync(symlinkTarget, `${realStore}.${snapshotToken}.snapshot`);
    fs.writeFileSync(markerPath, `${JSON.stringify({ version: 1, receiptFile: realStore })}\n`);
    await expect(PluginManager.installFromPluginPkg(invalidPkg, destination)).rejects.toThrow(
      'Invalid plugin installation receipt snapshot'
    );
  });

  test('serializes shared receipt-store updates across concurrent processes', async () => {
    const pluginA = path.join(destination, 'plugin-a');
    const pluginB = path.join(destination, 'plugin-b');
    for (const [bundle, name] of [
      [pluginA, 'plugin-a'],
      [pluginB, 'plugin-b'],
    ]) {
      fs.mkdirSync(bundle, { recursive: true });
      fs.writeFileSync(path.join(bundle, 'main.js'), `// ${name}`);
      fs.writeFileSync(
        path.join(bundle, 'package.json'),
        JSON.stringify({ name, version: '1.0.0', isManagedByHeadlampPlugin: true })
      );
    }
    const identityA = { ...identity, package: 'plugin-a' };
    const identityB = { ...identity, package: 'plugin-b' };
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await pluginManagement.recordPluginInstallationIntegrity(pluginA, identityA, receiptFile);

    const pluginModule = require.resolve('../dist/src/plugin-management');
    const canonicalReceipt = path.join(
      fs.realpathSync.native(path.dirname(receiptFile)),
      path.basename(receiptFile)
    );
    const receiptLockRoot = path.join(path.dirname(canonicalReceipt), '.headlamp-plugin-locks');
    const receiptLockKey = nodeCrypto.createHash('sha256').update(canonicalReceipt).digest('hex');
    const receiptLockDir = path.join(receiptLockRoot, `${receiptLockKey}.lock`);

    // Child process holds the receipt-store lock, waits briefly so the parent's uninstall blocks on
    // the shared store lock, then releases and records plugin-b's receipt in parallel.
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
          const fs = require('fs');
          const path = require('path');
          const pm = require(process.argv[1]);
          const receiptLockDir = process.argv[2];
          const pluginB = process.argv[3];
          const receiptFile = process.argv[4];
          const identityB = JSON.parse(process.argv[5]);
          const ownerFile = path.join(receiptLockDir, 'owner-cafe0010.json');
          fs.mkdirSync(receiptLockDir, { recursive: true });
          fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid }));
          console.log('receipt-locked');
          setTimeout(async () => {
            fs.rmSync(ownerFile, { force: true });
            try { fs.rmdirSync(receiptLockDir); } catch {}
            await pm.recordPluginInstallationIntegrity(pluginB, identityB, receiptFile);
            console.log('recorded-b');
          }, 80);
        `,
        pluginModule,
        receiptLockDir,
        pluginB,
        receiptFile,
        JSON.stringify(identityB),
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );

    const childDone = new Promise<void>((resolve, reject) => {
      child.once('exit', code =>
        code === 0 ? resolve() : reject(new Error(`child exited with ${code}`))
      );
      child.once('error', reject);
    });
    await new Promise<void>((resolve, reject) => {
      child.stdout!.once('data', () => resolve());
      child.once('error', reject);
    });

    // Synchronous uninstall of plugin-a must wait for the receipt-store lock rather than writing a
    // stale list over plugin-b's concurrent recording.
    PluginManager.uninstall('plugin-a', destination);
    await childDone;

    expect(fs.existsSync(pluginA)).toBe(false);
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginA, identityA, receiptFile)
    ).resolves.toBe(false);
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginB, identityB, receiptFile)
    ).resolves.toBe(true);
    expect(fs.existsSync(receiptLockRoot)).toBe(false);
  });

  test('recovers a desktop receipt snapshot from a CLI process with a distinct user-data root', async () => {
    const desktopUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-desktop-userdata-'));
    const cliUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-cli-userdata-'));
    const desktopReceiptFile = path.join(desktopUserData, 'plugin-installation-receipts.json');
    const desktopPlugin = path.join(destination, 'plugin');
    const keeper = path.join(destination, 'keeper');

    try {
      fs.mkdirSync(desktopPlugin, { recursive: true });
      fs.writeFileSync(path.join(desktopPlugin, 'main.js'), '// desktop v1');
      fs.writeFileSync(
        path.join(desktopPlugin, 'package.json'),
        JSON.stringify({ name: 'plugin', version: '1.0.0', isManagedByHeadlampPlugin: true })
      );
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

      // Desktop process records v1 receipt in desktopUserData and crashes mid-reinstall after
      // persisting the v2 receipt and moving v1 to backup.
      pluginManagement.setPluginDataPath(desktopUserData);
      pluginManagement.setInstallationIntegrityEnabled(true);
      await pluginManagement.recordPluginInstallationIntegrity(
        desktopPlugin,
        identity,
        desktopReceiptFile
      );
      await mockPlugin('2.0.0');

      const realWrite = fs.writeFileSync.bind(fs);
      const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
      let capturedBackup = '';
      let capturedMarker = '';
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((target, data, opts) => {
        if (path.basename(String(target)).includes('.install-commit-')) {
          const entries = fs.readdirSync(stagingRoot);
          capturedBackup = entries.find(e => e.startsWith('plugin.install-backup-')) ?? '';
          capturedMarker = entries.find(e => e.startsWith('plugin.install-receipt-')) ?? '';
          // Preserve a copy of the interrupted crash state before in-process rollback runs.
          const stash = path.join(root, 'crash-stash');
          fs.mkdirSync(stash, { recursive: true });
          fs.cpSync(desktopPlugin, path.join(stash, 'live-v2'), { recursive: true });
          fs.cpSync(path.join(stagingRoot, capturedBackup), path.join(stash, capturedBackup), {
            recursive: true,
          });
          fs.copyFileSync(path.join(stagingRoot, capturedMarker), path.join(stash, capturedMarker));
          fs.copyFileSync(desktopReceiptFile, path.join(stash, 'receipts-v2.json'));
          for (const f of fs.readdirSync(desktopUserData)) {
            if (f.endsWith('.snapshot')) {
              fs.copyFileSync(path.join(desktopUserData, f), path.join(stash, f));
            }
          }
          throw new Error('simulated crash before commit');
        }
        return realWrite(target, data as Parameters<typeof fs.writeFileSync>[1], opts as never);
      });
      await expect(PluginManager.install(pluginURL, destination)).rejects.toThrow(
        'simulated crash before commit'
      );
      writeSpy.mockRestore();

      // Re-materialize the exact pre-rollback crash state on disk.
      const stash = path.join(root, 'crash-stash');
      fs.rmSync(desktopPlugin, { recursive: true, force: true });
      fs.cpSync(path.join(stash, 'live-v2'), desktopPlugin, { recursive: true });
      fs.mkdirSync(stagingRoot, { recursive: true });
      fs.cpSync(path.join(stash, capturedBackup), path.join(stagingRoot, capturedBackup), {
        recursive: true,
      });
      fs.copyFileSync(path.join(stash, capturedMarker), path.join(stagingRoot, capturedMarker));
      fs.copyFileSync(path.join(stash, 'receipts-v2.json'), desktopReceiptFile);
      for (const f of fs.readdirSync(stash)) {
        if (f.endsWith('.snapshot')) {
          fs.copyFileSync(path.join(stash, f), path.join(desktopUserData, f));
        }
      }

      // Separate CLI process with a distinct user-data root runs update on an unrelated plugin.
      const pluginModule = require.resolve('../dist/src/plugin-management');
      const cliChild = spawn(
        process.execPath,
        [
          '-e',
          `
            const pm = require(process.argv[1]);
            pm.setPluginDataPath(process.argv[2]);
            global.fetch = async () => new Response(JSON.stringify({
              package_id: 'pkg-keeper',
              name: 'keeper',
              version: '1.0.0',
              repository: { repository_id: 'repo-example', name: 'example', user_alias: 'publisher' },
              data: {
                'headlamp/plugin/archive-url': 'https://github.com/example/keeper/releases/download/v1.0.0/keeper.tgz',
                'headlamp/plugin/archive-checksum': '${'0'.repeat(64)}',
                'headlamp/plugin/version-compat': '>=0.20.0',
                'headlamp/plugin/distro-compat': 'in-cluster',
              },
            }), { status: 200 });
            pm.PluginManager.update('keeper', process.argv[3]).then(
              () => { process.exitCode = 2; },
              err => {
                if (err && err.message === 'No updates available') process.exitCode = 0;
                else { console.error(err); process.exitCode = 1; }
              }
            );
          `,
          pluginModule,
          cliUserData,
          destination,
        ],
        { stdio: 'inherit' }
      );
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        cliChild.once('exit', code => resolve(code));
        cliChild.once('error', reject);
      });
      expect(exitCode).toBe(0);

      // Desktop plugin bundle and desktop receipt store are both restored to v1.
      expect(fs.readFileSync(path.join(desktopPlugin, 'main.js'), 'utf8')).toBe('// desktop v1');
      await expect(
        pluginManagement.verifyPluginInstallationIntegrity(
          desktopPlugin,
          identity,
          desktopReceiptFile
        )
      ).resolves.toBe(true);
      expect(fs.existsSync(stagingRoot)).toBe(false);
      expect(fs.readdirSync(desktopUserData).filter(f => f.endsWith('.snapshot'))).toEqual([]);
      expect(fs.readdirSync(cliUserData)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(desktopUserData, { recursive: true, force: true });
      fs.rmSync(cliUserData, { recursive: true, force: true });
    }
  });

  test('keeps the installed bundle and receipt when backup cleanup fails', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
    await mockPlugin('2.0.0');
    const rmSync = fs.rmSync;
    const cleanupFailure = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (
        String(target).includes('.headlamp-plugin-installs') &&
        path.basename(String(target)).startsWith('plugin.install-backup-')
      ) {
        throw new Error('backup cleanup failed');
      }
      return rmSync(target, options);
    });

    await PluginManager.install(pluginURL, destination);

    expect(cleanupFailure).toHaveBeenCalledWith(
      expect.stringMatching(
        /[\\/]\.headlamp-plugin-installs[\\/]plugin\.install-backup-[a-f0-9]+$/
      ),
      { recursive: true, force: true }
    );
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// plugin 2.0.0');
    expect(fs.readdirSync(destination).sort()).toEqual(['.headlamp-plugin-installs', 'plugin']);
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
    ).resolves.toBe(true);
  });

  test('keeps the original bundle and recovery receipt when moving its backup fails', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// original plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);
    await mockPlugin('2.0.0');
    const unrelatedBackup = path.join(
      destination,
      '.headlamp-plugin-updates',
      'other.update-backup-unrelated'
    );
    fs.mkdirSync(unrelatedBackup, { recursive: true });
    fs.writeFileSync(path.join(unrelatedBackup, 'main.js'), '// unrelated recovery');
    const renameSync = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (
        String(source) === pluginDir &&
        path.basename(String(target)).startsWith('plugin.install-backup-')
      ) {
        throw Object.assign(new Error('backup rename failed'), { code: 'EIO' });
      }
      return renameSync(source, target);
    });

    await expect(PluginManager.install(pluginURL, destination)).rejects.toThrow(
      'backup rename failed'
    );

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// original plugin');
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
    ).resolves.toBe(true);
    expect(fs.readFileSync(path.join(unrelatedBackup, 'main.js'), 'utf8')).toBe(
      '// unrelated recovery'
    );
    expect(fs.readdirSync(path.join(destination, '.headlamp-plugin-installs'))).toEqual([]);
  });

  test('stages reinstall backups inside the plugin inventory', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    await mockPlugin('2.0.0');
    const renameSync = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(source) === pluginDir) {
        expect(path.dirname(String(target))).toBe(
          path.join(destination, '.headlamp-plugin-installs')
        );
      }
      return renameSync(source, target);
    });

    await PluginManager.install(pluginURL, destination);

    expect(rename).toHaveBeenCalled();
    expect(fs.existsSync(path.join(destination, '.headlamp-plugin-installs'))).toBe(false);
  });

  test('discards ready-only pre-marker first-install staging without publishing it', async () => {
    const keeper = path.join(destination, 'keeper');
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
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const ready = path.join(stagingRoot, 'plugin.install-ready-interrupted');
    const pending = path.join(stagingRoot, 'plugin.install-incoming-interrupted');
    fs.mkdirSync(ready, { recursive: true });
    fs.writeFileSync(path.join(ready, 'main.js'), '// uncommitted pre-marker plugin');
    fs.writeFileSync(
      path.join(ready, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.5.0', isManagedByHeadlampPlugin: true })
    );
    fs.mkdirSync(pending);
    fs.writeFileSync(path.join(pending, 'main.js'), '// partial plugin');

    // Updating another plugin triggers recoverAllPluginStaging: the ready-only bundle must be
    // discarded rather than published without integrity records.
    global.fetch = vi.fn(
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
    await expect(PluginManager.update('keeper', destination)).rejects.toThrow(
      'No updates available'
    );
    expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
    expect(fs.existsSync(stagingRoot)).toBe(false);

    // A subsequent real install records integrity cleanly.
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await mockPlugin('2.0.0');
    await PluginManager.install(pluginURL, destination);
    expect(fs.readFileSync(path.join(destination, 'plugin', 'main.js'), 'utf8')).toBe(
      '// plugin 2.0.0'
    );
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(
        path.join(destination, 'plugin'),
        identity,
        receiptFile
      )
    ).resolves.toBe(true);
  });

  test('ignores ENOTEMPTY when another bundle writes to the shared staging root during cleanup', async () => {
    await mockPlugin('2.0.0');
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const siblingStaging = path.join(stagingRoot, 'other.install-incoming-concurrent');
    const realRmdir = fs.rmdirSync.bind(fs);
    let raced = false;
    vi.spyOn(fs, 'rmdirSync').mockImplementation(target => {
      if (!raced && String(target) === stagingRoot) {
        raced = true;
        fs.mkdirSync(siblingStaging, { recursive: true });
      }
      return realRmdir(target);
    });
    const progress = vi.fn();

    await expect(
      PluginManager.install(pluginURL, destination, '', progress)
    ).resolves.toBeUndefined();

    expect(raced).toBe(true);
    expect(progress).toHaveBeenCalledWith({ type: 'success', message: 'Plugin Installed' });
    expect(progress).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(fs.readFileSync(path.join(destination, 'plugin', 'main.js'), 'utf8')).toBe(
      '// plugin 2.0.0'
    );
    expect(fs.existsSync(siblingStaging)).toBe(true);
  });

  test('ignores ENOENT when shared staging roots vanish during uninstall enumeration and propagates other errors', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0', isManagedByHeadlampPlugin: true })
    );
    pluginManagement.setPluginDataPath(path.dirname(receiptFile));
    pluginManagement.setInstallationIntegrityEnabled(true);
    await pluginManagement.recordPluginInstallationIntegrity(pluginDir, identity, receiptFile);

    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const realReaddir = fs.readdirSync.bind(fs);
    let injectedEnoent = false;
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation((target, options) => {
      if (!injectedEnoent && String(target) === stagingRoot) {
        injectedEnoent = true;
        throw Object.assign(new Error('staging vanished'), { code: 'ENOENT' });
      }
      return realReaddir(target, options as never);
    });

    PluginManager.uninstall('plugin', destination);
    expect(injectedEnoent).toBe(true);
    expect(fs.existsSync(pluginDir)).toBe(false);
    await expect(
      pluginManagement.verifyPluginInstallationIntegrity(pluginDir, identity, receiptFile)
    ).resolves.toBe(false);
    readdirSpy.mockRestore();

    // Non-ENOENT errors during staging enumeration are propagated.
    const eaccesSpy = vi.spyOn(fs, 'readdirSync').mockImplementation((target, options) => {
      if (String(target) === stagingRoot) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realReaddir(target, options as never);
    });
    expect(() => pluginManagement.listStagedPluginBundleNames(destination)).toThrow(
      'permission denied'
    );
    eaccesSpy.mockRestore();
  });

  test('restores the last backup when a prior swap left no completed bundle', async () => {
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(stagingRoot, 'plugin.install-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    fs.mkdirSync(path.join(stagingRoot, 'plugin.install-incoming-partial'));
    await mockPlugin('2.0.0');
    const renameSync = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (String(source) === backup) {
        expect(target).toBe(path.join(destination, 'plugin'));
      }
      return renameSync(source, target);
    });

    await PluginManager.install(pluginURL, destination);

    expect(rename).toHaveBeenCalledWith(backup, path.join(destination, 'plugin'));
    expect(fs.existsSync(stagingRoot)).toBe(false);
  });

  test('discards an incomplete first-install staging directory', async () => {
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    fs.mkdirSync(path.join(stagingRoot, 'plugin.install-incoming-partial'), {
      recursive: true,
    });
    await mockPlugin('2.0.0');

    await PluginManager.install(pluginURL, destination);

    expect(fs.existsSync(stagingRoot)).toBe(false);
    expect(fs.readFileSync(path.join(destination, 'plugin', 'main.js'), 'utf8')).toBe(
      '// plugin 2.0.0'
    );
  });

  test('rolls back an uncommitted swap before pruning its backup', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// uncommitted new plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '2.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(stagingRoot, 'plugin.install-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// committed old plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );

    await expect(
      PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '3.0.0',
          archiveURL: 'https://example.test/plugin.tar.gz',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination
      )
    ).rejects.toThrow('Invalid plugin/archive-url');

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe(
      '// committed old plugin'
    );
    expect(fs.existsSync(stagingRoot)).toBe(false);
  });

  test('rolls back a first install that crashed after becoming live', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// uncommitted first install');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    fs.mkdirSync(stagingRoot, { recursive: true });
    fs.writeFileSync(
      path.join(stagingRoot, 'plugin.install-begin-interrupted'),
      JSON.stringify({ pid: 12345 })
    );

    await expect(
      PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '2.0.0',
          archiveURL: 'https://example.test/plugin.tar.gz',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination
      )
    ).rejects.toThrow('Invalid plugin/archive-url');

    expect(fs.existsSync(pluginDir)).toBe(false);
    expect(fs.existsSync(stagingRoot)).toBe(false);
  });

  test('preserves a restored reinstall bundle when recovery is interrupted and retried', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// uncommitted replacement');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '2.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const token = 'reinstall';
    const backup = path.join(stagingRoot, `plugin.install-backup-${token}`);
    const beginMarker = path.join(stagingRoot, `plugin.install-begin-${token}`);
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// original plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    fs.writeFileSync(beginMarker, JSON.stringify({ pid: 12345 }));

    const controller = new AbortController();
    const realRename = fs.renameSync.bind(fs);
    let restoredBackup = false;
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      const result = realRename(source, target);
      if (String(source) === backup && String(target) === pluginDir) {
        restoredBackup = true;
        // Begin marker must already be gone before the backup is consumed.
        expect(fs.existsSync(beginMarker)).toBe(false);
        // Simulate interruption right after restoring the backup, before cleanup completes.
        controller.abort();
      }
      return result;
    });

    const invalidPkg = {
      name: 'plugin',
      packageId: '',
      display_name: '',
      repository: { repositoryId: '', name: '', user_alias: '' },
      version: '2.0.0',
      archiveURL: 'https://example.test/plugin.tar.gz',
      archiveChecksum: '0'.repeat(64),
      distroCompat: '',
      versionCompat: '',
    };

    await expect(
      PluginManager.installFromPluginPkg(invalidPkg, destination, '', null, controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    renameSpy.mockRestore();
    expect(restoredBackup).toBe(true);
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// original plugin');

    // A retried recovery must preserve the restored original bundle instead of deleting it.
    await expect(PluginManager.installFromPluginPkg(invalidPkg, destination)).rejects.toThrow(
      'Invalid plugin/archive-url'
    );
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// original plugin');
    expect(JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).version).toBe(
      '1.0.0'
    );
    expect(fs.existsSync(stagingRoot)).toBe(false);
  });

  test('keeps a committed swap and prunes its retained backup', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// committed new plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '2.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    const token = 'completed';
    const backup = path.join(stagingRoot, `plugin.install-backup-${token}`);
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    fs.writeFileSync(
      path.join(stagingRoot, `plugin.install-commit-${token}`),
      JSON.stringify({ pid: process.pid })
    );

    await expect(
      PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '3.0.0',
          archiveURL: 'https://example.test/plugin.tar.gz',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination
      )
    ).rejects.toThrow('Invalid plugin/archive-url');

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe(
      '// committed new plugin'
    );
    expect(fs.existsSync(stagingRoot)).toBe(false);
  });

  test('preserves an invalid bundle when no matching staged recovery exists', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// partial plugin');
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    fs.mkdirSync(path.join(stagingRoot, 'other.install-incoming-partial'), {
      recursive: true,
    });

    await expect(
      PluginManager.installFromPluginPkg(
        {
          name: 'plugin',
          packageId: '',
          display_name: '',
          repository: { repositoryId: '', name: '', user_alias: '' },
          version: '1.0.0',
          archiveURL: 'https://example.test/plugin.tar.gz',
          archiveChecksum: '0'.repeat(64),
          distroCompat: '',
          versionCompat: '',
        },
        destination
      )
    ).rejects.toThrow('Invalid plugin/archive-url');

    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// partial plugin');
    expect(fs.existsSync(stagingRoot)).toBe(true);
  });

  test('keeps a valid bundle while pruning unrelated interrupted staging entries', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    const stagingRoot = path.join(destination, '.headlamp-plugin-installs');
    fs.mkdirSync(path.join(stagingRoot, 'plugin.install-backup-stale'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(stagingRoot, 'other.install-backup-stale'));
    await mockPlugin('2.0.0');

    await PluginManager.install(pluginURL, destination);

    expect(fs.existsSync(path.join(stagingRoot, 'plugin.install-backup-stale'))).toBe(false);
    expect(fs.existsSync(path.join(stagingRoot, 'other.install-backup-stale'))).toBe(true);
  });

  test('recovers an interrupted update before listing installed plugins', async () => {
    const updateRoot = path.join(destination, '.headlamp-plugin-updates');
    const backup = path.join(updateRoot, 'plugin.update-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          name: 'plugin',
          title: 'Plugin',
          version: '1.0.0',
          url: pluginURL,
          repoName: 'example',
        },
      })
    );
    await mockPlugin('2.0.0');

    await PluginManager.update('plugin', destination);

    expect(fs.readFileSync(path.join(destination, 'plugin', 'main.js'), 'utf8')).toBe(
      '// plugin 2.0.0'
    );
    expect(fs.existsSync(updateRoot)).toBe(false);
  });

  test('reinstall reconciles interrupted update staging before replacement', async () => {
    const updateRoot = path.join(destination, '.headlamp-plugin-updates');
    const backup = path.join(updateRoot, 'plugin.update-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    await mockPlugin('2.0.0');

    await PluginManager.install(pluginURL, destination);

    expect(fs.readFileSync(path.join(destination, 'plugin', 'main.js'), 'utf8')).toBe(
      '// plugin 2.0.0'
    );
    expect(fs.existsSync(updateRoot)).toBe(false);
  });

  test('update reconciles interrupted reinstall staging before listing plugins', async () => {
    const installRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(installRoot, 'plugin.install-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          name: 'plugin',
          title: 'Plugin',
          url: pluginURL,
          version: '1.0.0',
          repoName: 'example',
          author: 'publisher',
        },
      })
    );
    await mockPlugin('2.0.0');

    await PluginManager.update('plugin', destination);

    expect(fs.readFileSync(path.join(destination, 'plugin', 'main.js'), 'utf8')).toBe(
      '// plugin 2.0.0'
    );
    expect(fs.existsSync(installRoot)).toBe(false);
  });

  test('recovers a bundle name containing the update staging marker', async () => {
    const bundleName = 'demo.update-plugin';
    const updateRoot = path.join(destination, '.headlamp-plugin-updates');
    const backup = path.join(updateRoot, `${bundleName}.update-backup-interrupted`);
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// marker plugin');
    fs.writeFileSync(
      path.join(backup, 'package.json'),
      JSON.stringify({
        name: `@example/${bundleName}`,
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          name: bundleName,
          title: bundleName,
          version: '1.0.0',
          url: pluginURL,
          repoName: 'example',
        },
      })
    );
    global.fetch = vi.fn(async url => {
      if (url === apiURL) {
        return new Response(
          JSON.stringify({
            package_id: packageId,
            name: bundleName,
            version: '1.0.0',
            repository: {
              repository_id: repositoryId,
              name: 'example',
            },
            data: {
              'headlamp/plugin/archive-url': 'https://example.test/plugin.tar.gz',
              'headlamp/plugin/archive-checksum': '0'.repeat(64),
              'headlamp/plugin/version-compat': '',
              'headlamp/plugin/distro-compat': '',
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(PluginManager.update(`@example/${bundleName}`, destination)).rejects.toThrow(
      'No updates available'
    );
    expect(fs.readFileSync(path.join(destination, bundleName, 'main.js'), 'utf8')).toBe(
      '// marker plugin'
    );
    expect(fs.existsSync(updateRoot)).toBe(false);
  });

  test('ignores traversal-shaped staging entries during update recovery', async () => {
    const sentinel = path.join(root, 'keep.txt');
    fs.writeFileSync(sentinel, 'keep');
    const updateRoot = path.join(destination, '.headlamp-plugin-updates');
    fs.mkdirSync(path.join(updateRoot, '...update-backup-traversal'), {
      recursive: true,
    });

    await expect(PluginManager.update('@example/missing', destination)).rejects.toThrow(
      /Plugin not found|InstalledPlugins not found/
    );
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('keep');
  });

  test('reinstall does not need write access to the inventory parent', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    await mockPlugin('2.0.0');
    const parent = path.dirname(destination);
    const renameSync = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (path.dirname(String(target)) === parent) {
        throw Object.assign(new Error('read-only parent'), { code: 'EROFS' });
      }
      return renameSync(source, target);
    });

    await expect(PluginManager.install(pluginURL, destination)).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// plugin 2.0.0');
  });

  test('serializes concurrent reinstall transactions for the same bundle', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    await mockPlugin('2.0.0');

    await expect(
      Promise.all([
        PluginManager.install(pluginURL, destination),
        PluginManager.install(pluginURL, destination),
      ])
    ).resolves.toEqual([undefined, undefined]);
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// plugin 2.0.0');
  });

  test('does not replace a bundle when cancelled while waiting for its lock', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({ name: 'plugin', version: '1.0.0' })
    );
    const pluginData = await mockPlugin('2.0.0');
    const originalFetch = global.fetch;
    let releaseFirstDownload = () => {};
    const firstDownloadHeld = new Promise<void>(resolve => {
      releaseFirstDownload = resolve;
    });
    let downloadReached = () => {};
    const reachedDownload = new Promise<void>(resolve => {
      downloadReached = resolve;
    });
    let archiveRequests = 0;
    global.fetch = vi.fn(async (...args) => {
      if (String(args[0]) === pluginData.archiveURL) {
        archiveRequests++;
        if (archiveRequests === 1) {
          downloadReached();
          await firstDownloadHeld;
        }
      }
      return originalFetch(...args);
    });

    const first = PluginManager.installFromPluginPkg(pluginData, destination);
    await reachedDownload;
    const controller = new AbortController();
    const second = PluginManager.installFromPluginPkg(
      pluginData,
      destination,
      '',
      null,
      controller.signal
    );
    controller.abort();
    await expect(second).rejects.toThrow('Download cancelled');
    releaseFirstDownload();
    await expect(first).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// plugin 2.0.0');
  });

  test('rejects uninstall while a bundle lifecycle transaction is active', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          title: 'Plugin',
          url: pluginURL,
          version: '1.0.0',
        },
      })
    );
    const pluginData = await mockPlugin('2.0.0');
    const originalFetch = global.fetch;
    let releaseDownload = () => {};
    const downloadHeld = new Promise<void>(resolve => {
      releaseDownload = resolve;
    });
    let downloadReached = () => {};
    const reachedDownload = new Promise<void>(resolve => {
      downloadReached = resolve;
    });
    global.fetch = vi.fn(async (...args) => {
      if (String(args[0]) === pluginData.archiveURL) {
        downloadReached();
        await downloadHeld;
      }
      return originalFetch(...args);
    });

    const installation = PluginManager.installFromPluginPkg(pluginData, destination);
    await reachedDownload;
    expect(() => PluginManager.uninstall('plugin', destination)).toThrow(
      'Plugin lifecycle operation in progress'
    );
    expect(fs.existsSync(pluginDir)).toBe(true);
    releaseDownload();
    await installation;
  });

  test('uninstall removes recovery state before another plugin recovers the inventory', async () => {
    const removed = path.join(destination, 'removed');
    const keeper = path.join(destination, 'keeper');
    for (const [bundle, name] of [
      [removed, 'removed'],
      [keeper, 'keeper'],
    ]) {
      fs.mkdirSync(bundle, { recursive: true });
      fs.writeFileSync(path.join(bundle, 'main.js'), `// ${name} live`);
      fs.writeFileSync(
        path.join(bundle, 'package.json'),
        JSON.stringify({
          name,
          version: '1.0.0',
          isManagedByHeadlampPlugin: true,
          artifacthub: {
            name,
            title: name,
            version: '1.0.0',
            url: `https://artifacthub.io/packages/headlamp/example/${name}`,
            repoName: 'example',
            author: 'publisher',
          },
        })
      );
    }
    for (const [rootName, operation] of [
      ['.headlamp-plugin-installs', 'install'],
      ['.headlamp-plugin-updates', 'update'],
    ]) {
      const root = path.join(destination, rootName);
      fs.mkdirSync(root, { recursive: true });
      for (const name of ['removed', 'keeper']) {
        const backup = path.join(root, `${name}.${operation}-backup-uncommitted`);
        fs.mkdirSync(backup, { recursive: true });
        fs.writeFileSync(path.join(backup, 'main.js'), `// ${name} backup`);
        fs.writeFileSync(
          path.join(backup, 'package.json'),
          JSON.stringify({
            name,
            version: '0.9.0',
            isManagedByHeadlampPlugin: true,
            artifacthub: {
              title: name,
              version: '0.9.0',
              url: `https://artifacthub.io/packages/headlamp/example/${name}`,
              repoName: 'example',
            },
          })
        );
      }
    }

    PluginManager.uninstall('removed', destination);

    for (const rootName of ['.headlamp-plugin-installs', '.headlamp-plugin-updates']) {
      const root = path.join(destination, rootName);
      expect(fs.readdirSync(root).some(name => name.startsWith('removed.'))).toBe(false);
      expect(fs.readdirSync(root).some(name => name.startsWith('keeper.'))).toBe(true);
    }
    expect(fs.existsSync(removed)).toBe(false);

    global.fetch = vi.fn(async url => {
      if (url === 'https://artifacthub.io/api/v1/packages/headlamp/example/keeper') {
        return new Response(
          JSON.stringify({
            package_id: packageId,
            name: 'keeper',
            version: '0.9.0',
            repository: {
              repository_id: repositoryId,
              name: 'example',
              user_alias: 'publisher',
            },
            data: {
              'headlamp/plugin/archive-url':
                'https://github.com/example/keeper/releases/download/v1/keeper.tar.gz',
              'headlamp/plugin/archive-checksum': '0'.repeat(64),
            },
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await expect(PluginManager.update('keeper', destination)).rejects.toThrow(
      'No updates available'
    );
    expect(fs.existsSync(removed)).toBe(false);
    expect(fs.existsSync(keeper)).toBe(true);
  }, 15000);

  test('rejects uninstall while another process owns the lifecycle lock', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          name: 'plugin',
          title: 'Plugin',
          url: pluginURL,
          version: '1.0.0',
        },
      })
    );
    const pluginModule = require.resolve('../dist/src/plugin-management');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {PluginManager}=require(process.argv[1]);global.fetch=async()=>{console.log('locked');return new Promise(()=>{})};PluginManager.installFromPluginPkg({name:'plugin',packageId:'',display_name:'',repository:{repositoryId:'',name:'',user_alias:''},version:'2.0.0',archiveURL:'https://github.com/example/plugin/releases/download/v2/plugin.tgz',archiveChecksum:'${'0'.repeat(
          64
        )}',distroCompat:'',versionCompat:''},process.argv[2]).catch(()=>{});setInterval(()=>{},1000);`,
        pluginModule,
        destination,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    await new Promise((resolve, reject) => {
      child.stdout.once('data', () => resolve(undefined));
      child.once('error', reject);
    });
    try {
      expect(() => PluginManager.uninstall('plugin', destination)).toThrow(
        'Plugin lifecycle operation in progress'
      );
      expect(fs.existsSync(pluginDir)).toBe(true);
    } finally {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
  });

  test('pre-aborted update does not mutate interrupted recovery staging', async () => {
    const installRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(installRoot, 'plugin.install-backup-interrupted');
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    const controller = new AbortController();
    controller.abort();

    await expect(
      PluginManager.update('plugin', destination, '', null, controller.signal)
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
  });

  test('aborts recovery while waiting for another process lock', async () => {
    const installRoot = path.join(destination, '.headlamp-plugin-installs');
    const backup = path.join(installRoot, 'plugin.install-backup-interrupted');
    const pluginModule = require.resolve('../dist/src/plugin-management');
    const child = spawn(
      process.execPath,
      [
        '-e',
        `const {PluginManager}=require(process.argv[1]);global.fetch=async()=>{console.log('locked');return new Promise(()=>{})};PluginManager.installFromPluginPkg({name:'plugin',packageId:'',display_name:'',repository:{repositoryId:'',name:'',user_alias:''},version:'2.0.0',archiveURL:'https://github.com/example/plugin/releases/download/v2/plugin.tgz',archiveChecksum:'${'0'.repeat(
          64
        )}',distroCompat:'',versionCompat:''},process.argv[2]).catch(()=>{});setInterval(()=>{},1000);`,
        pluginModule,
        destination,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] }
    );
    await new Promise((resolve, reject) => {
      child.stdout.once('data', () => resolve(undefined));
      child.once('error', reject);
    });
    fs.mkdirSync(backup, { recursive: true });
    fs.writeFileSync(path.join(backup, 'main.js'), '// previous plugin');
    const controller = new AbortController();
    const update = PluginManager.update('plugin', destination, '', null, controller.signal);

    try {
      controller.abort();
      await expect(update).rejects.toMatchObject({ name: 'AbortError' });
      expect(fs.existsSync(backup)).toBe(true);
      expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
    } finally {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
  });

  test('does not update a bundle when cancelled while waiting for its lock', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
        artifacthub: {
          name: 'plugin',
          title: 'Plugin',
          url: pluginURL,
          version: '1.0.0',
          repoName: 'example',
          author: 'publisher',
        },
      })
    );
    await mockPlugin('2.0.0');
    const originalFetch = global.fetch;
    let releaseMetadata = () => {};
    const metadataHeld = new Promise<void>(resolve => {
      releaseMetadata = resolve;
    });
    let metadataReached = () => {};
    const reachedMetadata = new Promise<void>(resolve => {
      metadataReached = resolve;
    });
    let metadataRequests = 0;
    global.fetch = vi.fn(async (...args) => {
      if (String(args[0]) === apiURL) {
        metadataRequests++;
        if (metadataRequests === 1) {
          metadataReached();
          await metadataHeld;
        }
      }
      return originalFetch(...args);
    });

    const first = PluginManager.update('plugin', destination);
    await reachedMetadata;
    const controller = new AbortController();
    const second = PluginManager.update('plugin', destination, '', null, controller.signal);
    controller.abort();
    await expect(second).rejects.toThrow('Download cancelled');
    releaseMetadata();
    await expect(first).resolves.toBeUndefined();
    expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toBe('// plugin 2.0.0');
  });

  test('shares lifecycle state across symlinked inventory paths', async () => {
    const pluginDir = path.join(destination, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// old plugin');
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'plugin',
        version: '1.0.0',
        isManagedByHeadlampPlugin: true,
      })
    );
    const alias = path.join(root, 'inventory-alias');
    fs.symlinkSync(destination, alias, 'dir');
    const pluginData = await mockPlugin('2.0.0');
    const originalFetch = global.fetch;
    let releaseDownload = () => {};
    const downloadHeld = new Promise<void>(resolve => {
      releaseDownload = resolve;
    });
    let downloadReached = () => {};
    const reachedDownload = new Promise<void>(resolve => {
      downloadReached = resolve;
    });
    global.fetch = vi.fn(async (...args) => {
      if (String(args[0]) === pluginData.archiveURL) {
        downloadReached();
        await downloadHeld;
      }
      return originalFetch(...args);
    });

    const installation = PluginManager.installFromPluginPkg(pluginData, destination);
    await reachedDownload;
    expect(() => PluginManager.uninstall('plugin', alias)).toThrow(
      'Plugin lifecycle operation in progress'
    );
    const controller = new AbortController();
    const queued = PluginManager.installFromPluginPkg(
      pluginData,
      alias,
      '',
      null,
      controller.signal
    );
    controller.abort();
    await expect(queued).rejects.toThrow('Download cancelled');
    releaseDownload();
    await installation;
  });
});

const fetchWithRetry = pluginManagement.fetchWithRetry;

describe('fetchWithRetry', () => {
  let originalFetch;
  let fetchMock: MockedFunction<typeof fetch>;

  beforeEach(() => {
    originalFetch = global.fetch;
    fetchMock = vi.fn() as MockedFunction<typeof fetch>;
    global.fetch = fetchMock;
    vi.spyOn(global, 'setTimeout').mockImplementation(cb => {
      cb();
      return {} as NodeJS.Timeout;
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  test('recovers after transient failures and network rejections', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: false, status: 500 } as Response) // 1st try fails (HTTP error)
      .mockRejectedValueOnce(new Error('Network connection dropped')) // 2nd try fails (Network error)
      .mockResolvedValueOnce({ ok: true, status: 200 } as Response); // 3rd try succeeds

    const response = await fetchWithRetry('https://example.com/api', {}, 3);

    expect(global.fetch).toHaveBeenCalledTimes(3);
    expect(response.ok).toBe(true);
    expect(response.status).toBe(200);
  });

  test('exhausts retry budget on network rejections and throws last error', async () => {
    fetchMock.mockRejectedValue(new Error('Persistent network failure'));

    await expect(fetchWithRetry('https://example.com/api', {}, 3)).rejects.toThrow(
      'Persistent network failure'
    );
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  test('returns immediately on non-transient client errors', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 404 } as Response); // 1st try returns 404

    const response = await fetchWithRetry('https://example.com/api', {}, 3);

    expect(global.fetch).toHaveBeenCalledTimes(1); // Should not retry 404
    expect(response.ok).toBe(false);
    expect(response.status).toBe(404);
  });

  test('exhausts retry budget and returns last failed response for transient statuses', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 } as Response);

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
    fetchMock.mockRejectedValue(abortError);

    await expect(fetchWithRetry('https://example.com/api', {}, 3)).rejects.toThrow(
      'The operation was aborted'
    );
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('throws AbortError immediately during backoff', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 } as Response);

    // For this test, we actually want setTimeout to block so we can abort it.
    // We'll restore setTimeout specifically for this test.
    vi.spyOn(global, 'setTimeout').mockImplementation(() => {
      // Don't call cb, let it hang so we can test cancellation.
      return {} as NodeJS.Timeout;
    });
    vi.spyOn(global, 'clearTimeout').mockImplementation(() => {});

    const controller = new AbortController();
    const fetchPromise = fetchWithRetry(
      'https://example.com/api',
      { signal: controller.signal },
      3
    );

    await Promise.resolve(); // flush fetch promise
    await Promise.resolve(); // enter the backoff promise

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
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function archive(
    files: Record<string, string | { target: string } | null>,
    packageMode?: number
  ) {
    const folder = path.join(root, 'package');
    fs.mkdirSync(folder);
    for (const [name, contents] of Object.entries(files)) {
      if (contents && typeof contents === 'object') {
        fs.symlinkSync(contents.target, path.join(folder, name));
      } else if (contents === null) fs.mkdirSync(path.join(folder, name));
      else fs.writeFileSync(path.join(folder, name), contents);
    }
    if (packageMode !== undefined) {
      fs.chmodSync(path.join(folder, 'package.json'), packageMode);
    }
    const archivePath = path.join(root, 'plugin.tar.gz');
    await tar.c({ gzip: true, cwd: root, file: archivePath }, ['package']);
    const bytes = fs.readFileSync(archivePath);
    vi.spyOn(os, 'tmpdir').mockReturnValue(root);
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            name: 'plugin',
            version: '1.0.0',
            repository: { name: 'example' },
            data: {
              'headlamp/plugin/archive-url':
                'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz',
              'headlamp/plugin/archive-checksum': crypto
                .createHash('sha256')
                .update(bytes)
                .digest('hex'),
            },
          }),
          { status: 200 }
        )
      )
      .mockResolvedValueOnce(new Response(bytes));
  }

  const invalid = [
    ...['main.js', 'package.json'].flatMap(name =>
      [false, true].map(dangling => [
        `${dangling ? 'dangling' : 'resolving'} symlink ${name}`,
        {
          'main.js': '// plugin',
          'package.json': JSON.stringify(metadata),
          ...(dangling
            ? {}
            : {
                'target.txt': name === 'main.js' ? '// plugin' : JSON.stringify(metadata),
              }),
          [name]: { target: 'target.txt' },
        },
        new RegExp(name.replace('.', '\\.')),
      ])
    ),
    ['missing main.js', { 'package.json': JSON.stringify(metadata) }, /main\.js/],
    [
      'directory main.js',
      { 'main.js': null, 'package.json': JSON.stringify(metadata) },
      /main\.js/,
    ],
    ['missing package.json', { 'main.js': '// plugin' }, /package\.json/],
    ['invalid JSON', { 'main.js': '', 'package.json': '{' }, /package\.json/],
    ...[
      null,
      [],
      {},
      { name: 'plugin' },
      { name: '', version: '1.0.0' },
      { name: 'plugin', version: 'garbage' },
    ].map(value => [
      `invalid metadata ${JSON.stringify(value)}`,
      { 'main.js': '', 'package.json': JSON.stringify(value) },
      /package\.json/,
    ]),
  ];
  test.each(invalid as Array<[string, Record<string, string | { target: string } | null>, RegExp]>)(
    'rejects %s without replacing installed files',
    async (label, files, reason) => {
      const previous = path.join(destination, 'plugin');
      fs.mkdirSync(previous, { recursive: true });
      fs.writeFileSync(path.join(previous, 'main.js'), 'previous plugin');
      await archive(files);
      await expect(
        PluginManager.install(
          'https://artifacthub.io/packages/headlamp/example/plugin',
          destination
        )
      ).rejects.toThrow(reason);
      expect(fs.readFileSync(path.join(previous, 'main.js'), 'utf8')).toBe('previous plugin');
      expect(fs.existsSync(path.join(previous, 'package.json'))).toBe(false);
      expect(fs.readdirSync(root).filter(name => name.startsWith('headlamp-plugin-temp-'))).toEqual(
        []
      );
    }
  );

  test('reports an actionable error without success or destination creation', async () => {
    await archive({ 'package.json': JSON.stringify(metadata) });
    const progress = vi.fn();
    await PluginManager.install(
      'https://artifacthub.io/packages/headlamp/example/plugin',
      destination,
      '',
      progress
    );
    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: expect.stringMatching(/Invalid plugin archive.*main\.js/),
    });
    expect(progress).not.toHaveBeenCalledWith({
      type: 'success',
      message: 'Plugin Installed',
    });
    expect(fs.existsSync(destination)).toBe(false);
  });

  test('installs a valid package and adds managed metadata', async () => {
    await archive({
      'main.js': '// plugin',
      'package.json': JSON.stringify(metadata),
    });
    const progress = vi.fn();
    await PluginManager.install(
      'https://artifacthub.io/packages/headlamp/example/plugin',
      destination,
      '',
      progress
    );
    expect(fs.readFileSync(path.join(destination, 'plugin/main.js'), 'utf8')).toBe('// plugin');
    expect(
      JSON.parse(fs.readFileSync(path.join(destination, 'plugin/package.json'), 'utf8'))
    ).toMatchObject({
      ...metadata,
      isManagedByHeadlampPlugin: true,
      artifacthub: { name: 'plugin', version: '1.0.0' },
    });
    expect(progress).toHaveBeenCalledWith({
      type: 'success',
      message: 'Plugin Installed',
    });
  });

  test('preserves package.json permissions when adding managed metadata', async () => {
    await archive({ 'main.js': '// plugin', 'package.json': JSON.stringify(metadata) }, 0o640);
    const packageMode = fs.statSync(path.join(root, 'package/package.json')).mode & 0o777;
    await PluginManager.install(
      'https://artifacthub.io/packages/headlamp/example/plugin',
      destination
    );

    expect(fs.statSync(path.join(destination, 'plugin/package.json')).mode & 0o777).toBe(
      packageMode
    );
  });
});

describe('extra-file installation', () => {
  const crypto = require('crypto');
  const tar = require('tar');
  const arch = `${os.platform()}/${process.arch}`;
  const pluginURL = 'https://artifacthub.io/packages/headlamp/example/plugin';
  const mainArchiveURL = 'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz';
  const extraArchiveURL = 'http://localhost:3000/minikube.tar.gz';
  const originalFetch = global.fetch;
  let root;

  beforeEach(() => {
    pluginManagement.setExtraFileDownloadsEnabled(true);
    pluginManagement.setLocalhostDownloadsEnabledForTesting(true);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-extra-files-'));
  });

  afterEach(() => {
    pluginManagement.setExtraFileDownloadsEnabled(false);
    pluginManagement.setLocalhostDownloadsEnabledForTesting(false);
    global.fetch = originalFetch;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function createArchive(folderName, files, stripRoot = true) {
    const folder = path.join(root, folderName);
    fs.mkdirSync(folder, { recursive: true });
    for (const [name, contents] of Object.entries(files)) {
      const filePath = path.join(folder, name);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents);
    }
    const archivePath = path.join(root, `${folderName}.tar.gz`);
    await tar.c({ gzip: true, cwd: stripRoot ? root : folder, file: archivePath }, [
      stripRoot ? folderName : 'out',
    ]);
    const bytes = fs.readFileSync(archivePath);
    return {
      bytes,
      checksum: crypto.createHash('sha256').update(bytes).digest('hex'),
    };
  }

  function metadata(extraChecksum) {
    return {
      name: 'plugin',
      version: '1.0.0',
      repository: { name: 'example' },
      data: {
        'headlamp/plugin/archive-url': mainArchiveURL,
        'headlamp/plugin/extra-files/minikube/url': extraArchiveURL,
        'headlamp/plugin/extra-files/minikube/checksum': extraChecksum,
        'headlamp/plugin/extra-files/minikube/arch': arch,
        'headlamp/plugin/extra-files/minikube/output/minikube/output': 'minikube',
        'headlamp/plugin/extra-files/minikube/output/minikube/input': `out/minikube-${process.arch}`,
      },
    };
  }

  test('does not download platform extras unless the consumer opts in', async () => {
    const mainArchive = await createArchive('main-only', {
      'main.js': '// plugin',
      'package.json': JSON.stringify({ name: 'plugin', version: '1.0.0' }),
    });
    pluginManagement.setExtraFileDownloadsEnabled(false);
    global.fetch = vi.fn().mockResolvedValue(new Response(mainArchive.bytes, { status: 200 }));
    const progress = vi.fn();

    await PluginManager.installFromPluginPkg(
      {
        name: 'plugin',
        version: '1.0.0',
        packageId: '',
        display_name: 'Plugin',
        repository: { name: 'example', repositoryId: '' },
        archiveURL: mainArchiveURL,
        archiveChecksum: mainArchive.checksum,
        versionCompat: '',
        distroCompat: '',
        extraFiles: {
          ignored: {
            arch,
            url: extraArchiveURL,
            checksum: '0'.repeat(64),
            output: {},
          },
        },
      },
      path.join(root, 'installed'),
      '',
      progress
    );

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(root, 'installed', 'plugin', 'bin'))).toBe(false);
  });

  test('fails installation when an extra-file download fails despite a progress callback', async () => {
    const mainArchive = await createArchive('main', {
      'main.js': '// plugin',
      'package.json': JSON.stringify({ name: 'plugin', version: '1.0.0' }),
      [`bin/out/minikube-${process.arch}`]: 'unverified executable',
    });
    global.fetch = vi.fn(async url => {
      if (url === 'https://artifacthub.io/api/v1/packages/headlamp/example/plugin') {
        return new Response(
          JSON.stringify({
            ...metadata('0'.repeat(64)),
            data: {
              ...metadata('0'.repeat(64)).data,
              'headlamp/plugin/archive-checksum': mainArchive.checksum,
            },
          }),
          { status: 200 }
        );
      }
      if (url === mainArchiveURL) return new Response(mainArchive.bytes, { status: 200 });
      if (url === extraArchiveURL) return new Response(null, { status: 404 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const destination = path.join(root, 'installed');
    const progress = vi.fn();
    await PluginManager.install(pluginURL, destination, '', progress);

    expect(progress).toHaveBeenCalledWith({
      type: 'error',
      message: expect.stringContaining(`Failed to download extra file ${extraArchiveURL}`),
    });
    expect(progress).not.toHaveBeenCalledWith({
      type: 'success',
      message: 'Plugin Installed',
    });
    expect(fs.existsSync(path.join(destination, 'plugin'))).toBe(false);
    expect(fs.readdirSync(root).filter(name => name.startsWith('headlamp-plugin-temp-'))).toEqual(
      []
    );
  });

  test('removes nested extra-file input directories after extraction', async () => {
    const mainArchive = await createArchive('main', {
      'main.js': '// plugin',
      'package.json': JSON.stringify({ name: 'plugin', version: '1.0.0' }),
    });
    const extraArchive = await createArchive(
      'extra',
      {
        [`out/minikube-${process.arch}`]: 'verified executable',
      },
      false
    );
    global.fetch = vi.fn(async url => {
      if (url === 'https://artifacthub.io/api/v1/packages/headlamp/example/plugin') {
        const pluginMetadata = metadata(extraArchive.checksum);
        pluginMetadata.data['headlamp/plugin/archive-checksum'] = mainArchive.checksum;
        return new Response(JSON.stringify(pluginMetadata), { status: 200 });
      }
      if (url === mainArchiveURL) return new Response(mainArchive.bytes, { status: 200 });
      if (url === extraArchiveURL) return new Response(extraArchive.bytes, { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const destination = path.join(root, 'installed');
    await PluginManager.install(pluginURL, destination);

    const executableName = os.platform() === 'win32' ? 'minikube.exe' : 'minikube';
    expect(fs.readFileSync(path.join(destination, 'plugin/bin', executableName), 'utf8')).toBe(
      'verified executable'
    );
    expect(fs.existsSync(path.join(destination, 'plugin/bin/out'))).toBe(false);
  });

  test('cancels before moving scanned platform-specific files', async () => {
    const mainArchive = await createArchive('main', {
      'main.js': '// previous plugin',
      'package.json': JSON.stringify({ name: 'plugin', version: '1.0.0' }),
    });
    const extraArchive = await createArchive(
      'extra',
      {
        [`out/minikube-${process.arch}`]: 'verified executable',
      },
      false
    );
    const controller = new AbortController();
    const createReadStream = fs.createReadStream;
    global.fetch = vi.fn(async url => {
      if (url === 'https://artifacthub.io/api/v1/packages/headlamp/example/plugin') {
        const pluginMetadata = metadata(extraArchive.checksum);
        pluginMetadata.data['headlamp/plugin/archive-checksum'] = mainArchive.checksum;
        return new Response(JSON.stringify(pluginMetadata), { status: 200 });
      }
      if (url === mainArchiveURL) return new Response(mainArchive.bytes, { status: 200 });
      if (url === extraArchiveURL) {
        vi.spyOn(fs, 'createReadStream').mockImplementation(file => {
          const stream = createReadStream(file);
          if (String(file).includes(path.join('bin', 'out'))) {
            stream.once('end', () => controller.abort());
          }
          return stream;
        });
        return new Response(extraArchive.bytes, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    const destination = path.join(root, 'installed');
    const installed = path.join(destination, 'plugin');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, 'main.js'), '// existing plugin');
    await expect(
      PluginManager.install(pluginURL, destination, '', null, controller.signal)
    ).rejects.toThrow('Download cancelled');
    expect(fs.readFileSync(path.join(installed, 'main.js'), 'utf8')).toBe('// existing plugin');
  });

  test('rejects symlinks in extra-file archives before moving mapped files', async () => {
    const mainArchive = await createArchive('main', {
      'main.js': '// plugin',
      'package.json': JSON.stringify({ name: 'plugin', version: '1.0.0' }),
    });
    const extraFolder = path.join(root, 'extra-symlink');
    fs.mkdirSync(extraFolder);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, `minikube-${process.arch}`), 'outside executable');
    fs.symlinkSync(outside, path.join(extraFolder, 'out'), 'dir');
    const extraArchivePath = path.join(root, 'extra-symlink.tar.gz');
    await tar.c({ gzip: true, cwd: extraFolder, file: extraArchivePath }, ['out']);
    const extraArchive = fs.readFileSync(extraArchivePath);
    const extraChecksum = crypto.createHash('sha256').update(extraArchive).digest('hex');
    global.fetch = vi.fn(async url => {
      if (url === 'https://artifacthub.io/api/v1/packages/headlamp/example/plugin') {
        const pluginMetadata = metadata(extraChecksum);
        pluginMetadata.data['headlamp/plugin/archive-checksum'] = mainArchive.checksum;
        return new Response(JSON.stringify(pluginMetadata), { status: 200 });
      }
      if (url === mainArchiveURL) return new Response(mainArchive.bytes, { status: 200 });
      if (url === extraArchiveURL) return new Response(extraArchive, { status: 200 });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await expect(PluginManager.install(pluginURL, path.join(root, 'installed'))).rejects.toThrow(
      'Unsupported plugin archive entry: SymbolicLink'
    );
  });
});

describe('extraction pipeline', () => {
  const { execFileSync } = require('child_process');
  for (const callback of [false, true]) {
    test.each(['invalid gzip', 'truncated gzip', 'invalid tar', 'valid archive'])(
      `%s settles without crashing or hanging (callback=${callback})`,
      kind => {
        const script = `
          const fs = require('fs');
          const os = require('os');
          const path = require('path');
          const tar = require('tar');
          const zlib = require('zlib');
          const crypto = require('crypto');
          const { PluginManager } = require('./dist/src/plugin-management');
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
          cwd: path.join(__dirname, '..'),
          encoding: 'utf8',
          timeout: 5000,
        });
        const result = JSON.parse(output.split('RESULT:')[1].trim());
        if (kind === 'valid archive') {
          expect(result.installed).toBe(true);
          expect(result.error).toBeUndefined();
          if (callback)
            expect(result.events).toContainEqual({
              type: 'success',
              message: 'Plugin Installed',
            });
        } else {
          expect(result.installed).toBe(false);
          expect(result.leftovers).toBe(0);
          if (callback) {
            expect(result.events).toContainEqual({
              type: 'error',
              message: expect.any(String),
            });
            expect(result.events.some(event => event.type === 'success')).toBe(false);
          } else expect(result.error).toEqual(expect.any(String));
        }
      }
    );
  }
});

describe('archive download and extraction security limits', () => {
  const crypto = require('crypto');
  const dns = require('node:dns');
  const http = require('node:http');
  const tar = require('tar');
  const zlib = require('zlib');
  const archiveURL =
    'https://github.com/example/security-plugin/releases/download/v1.0.0/security-plugin-1.0.0.tar.gz';
  const pluginURL = 'https://artifacthub.io/packages/headlamp/example/security-plugin';
  const apiURL = 'https://artifacthub.io/api/v1/packages/headlamp/example/security-plugin';
  const originalFetch = global.fetch;

  function mockPkgFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
    global.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === apiURL) {
        return new Response(
          JSON.stringify({
            name: 'security-plugin',
            display_name: 'Security Plugin',
            version: '1.0.0',
            repository: { name: 'example' },
            data: {
              'headlamp/plugin/archive-url': archiveURL,
              'headlamp/plugin/archive-checksum': '0'.repeat(64),
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return handler(url, init);
    }) as typeof fetch;
  }

  function buildTarHeader(name: string, size: number): Buffer {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum field spaces during calculation
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += header[i];
    }
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return header;
  }

  async function buildTestArchive(workDir: string, content = 'console.log("redirected");\n') {
    const srcDir = path.join(workDir, 'package');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'main.js'), content);
    fs.writeFileSync(
      path.join(srcDir, 'package.json'),
      JSON.stringify({ name: 'security-plugin', version: '1.0.0' })
    );
    const tgzPath = path.join(workDir, 'plugin.tar.gz');
    await tar.c({ gzip: true, file: tgzPath, cwd: workDir }, ['package']);
    const bytes = fs.readFileSync(tgzPath);
    const checksum = crypto.createHash('sha256').update(bytes).digest('hex');
    return { bytes, checksum };
  }

  beforeEach(() => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    pluginManagement.setArchiveLimitsForTesting();
    vi.restoreAllMocks();
  });

  test.each([
    'https://objects.githubusercontent.com/assets/security-plugin-1.0.0.tar.gz',
    'https://fcdn.example.com/archive.tgz',
    'https://fd-downloads.example.com/archive.tgz',
    'https://[fec0::1]/archive.tgz',
  ])('follows safe HTTPS redirects across CDN domains (%s)', async cdnURL => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      const { bytes, checksum } = await buildTestArchive(work.name);

      global.fetch = vi.fn(async input => {
        const url = String(input);
        if (url === apiURL) {
          return new Response(
            JSON.stringify({
              name: 'security-plugin',
              display_name: 'Security Plugin',
              version: '1.0.0',
              repository: { name: 'example' },
              data: {
                'headlamp/plugin/archive-url': archiveURL,
                'headlamp/plugin/archive-checksum': checksum,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === archiveURL) {
          return new Response(null, { status: 302, headers: { Location: cdnURL } });
        }
        if (url === cdnURL) {
          return new Response(bytes, { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      const destDir = path.join(work.name, 'installed');
      await PluginManager.install(pluginURL, destDir, '', mockProgressCallback);
      expect(fs.existsSync(path.join(destDir, 'security-plugin', 'main.js'))).toBe(true);
    } finally {
      work.removeCallback();
    }
  });

  test.each([
    ['HTTP downgrade', 'http://objects.githubusercontent.com/plugin.tar.gz'],
    ['loopback host', 'https://127.0.0.1:8443/plugin.tar.gz'],
    ['trailing-dot localhost', 'https://localhost./archive.tgz'],
    ['subdomain trailing-dot localhost', 'https://sub.localhost./archive.tgz'],
    ['mDNS local host with trailing dot', 'https://internal.local./archive.tgz'],
    ['link-local metadata IP', 'https://169.254.169.254/latest/meta-data/'],
    ['IPv6 unspecified', 'https://[::]/archive.tgz'],
    ['IPv6 loopback', 'https://[::1]/archive.tgz'],
    ['IPv6 link-local fe80', 'https://[fe80::1]/archive.tgz'],
    ['IPv6 link-local fe90 boundary', 'https://[fe90::1]/archive.tgz'],
    ['IPv6 link-local febf upper boundary', 'https://[febf::1]/archive.tgz'],
    ['IPv6 unique-local fc00', 'https://[fc00::1]/archive.tgz'],
    ['IPv6 unique-local fd12', 'https://[fd12:3456::1]/archive.tgz'],
    ['IPv4-mapped IPv6 loopback hex', 'https://[::ffff:7f00:1]/archive.tgz'],
    ['IPv4-mapped IPv6 loopback dotted', 'https://[::ffff:127.0.0.1]/archive.tgz'],
    ['IPv6 multicast', 'https://[ff02::1]/archive.tgz'],
    ['embedded credentials', 'https://user:pass@objects.githubusercontent.com/plugin.tar.gz'],
    ['invalid URL target', 'http://[::1'],
    ['non-HTTP scheme', 'file:///etc/passwd'],
  ])('rejects archive redirect to %s (%s)', async (_label, targetURL) => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      mockPkgFetch(async url => {
        if (url === archiveURL) {
          return new Response(null, { status: 302, headers: { Location: targetURL } });
        }
        throw new Error(`Should not have followed disallowed redirect to ${url}`);
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/Disallowed archive redirect|Unsupported archive redirect/i);
    } finally {
      work.removeCallback();
    }
  });

  test.each([
    ['private IPv4', [{ address: '10.0.0.8', family: 4 }]],
    ['loopback IPv4', [{ address: '127.0.0.1', family: 4 }]],
    ['IPv6 link-local fe90', [{ address: 'fe90::1', family: 6 }]],
    [
      'mixed public and metadata IPs',
      [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    ],
    ['empty DNS record list', []],
  ])('rejects redirect DNS resolution returning %s', async (_label, resolved) => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      const lookupSpy = vi
        .spyOn(dns.promises, 'lookup')
        .mockImplementation(async (hostname: string) => {
          if (hostname === 'rebind.example.com') {
            return resolved;
          }
          return [{ address: '93.184.216.34', family: 4 }];
        });

      mockPkgFetch(async url => {
        if (url === archiveURL) {
          return new Response(null, {
            status: 302,
            headers: { Location: 'https://rebind.example.com./archive.tgz' },
          });
        }
        throw new Error(`Should not have fetched resolved private target ${url}`);
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/Disallowed archive/i);
      expect(lookupSpy).toHaveBeenCalledWith('rebind.example.com', { all: true });
    } finally {
      work.removeCallback();
    }
  });

  test('rejects initial archive host resolving to a private address before connecting', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }]);
      const archiveFetchSpy = vi.fn();
      mockPkgFetch(async url => {
        archiveFetchSpy(url);
        return new Response(null, { status: 200 });
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/Disallowed archive target host.*private address/i);
      expect(archiveFetchSpy).not.toHaveBeenCalled();
    } finally {
      work.removeCallback();
    }
  });

  test('pins validated IP addresses across pinned HTTP retries without re-querying DNS', async () => {
    let requests = 0;
    const server = http.createServer((_req: unknown, res: any) => {
      requests += 1;
      if (requests === 1) {
        res.writeHead(503, { 'X-Attempt': ['1', 'retry'], 'Content-Type': 'text/plain' });
        res.end('retry later');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('pinned-ok');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
      const address = server.address() as { port: number };
      const lookupSpy = vi
        .spyOn(dns.promises, 'lookup')
        .mockRejectedValue(new Error('DNS must not be queried by pinned transport'));
      vi.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
        fn();
        return 0 as unknown as NodeJS.Timeout;
      }) as typeof setTimeout);

      const response = await pluginManagement.fetchPinnedArchiveWithRetry(
        `http://rebind-test.example:${address.port}/archive.tgz`,
        [{ address: '127.0.0.1', family: 4 }],
        null,
        2
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toBe('pinned-ok');
      expect(requests).toBe(2);
      expect(lookupSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test.each([204, 205])(
    'handles %i null-body pinned responses cleanly without unhandled exceptions',
    async status => {
      const server = http.createServer((_req: unknown, res: any) => {
        res.writeHead(status, { 'Content-Length': '0' });
        res.end();
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

      try {
        const address = server.address() as { port: number };
        const noBody = await pluginManagement.fetchPinnedArchiveWithRetry(
          `http://rebind-test.example:${address.port}/empty`,
          [{ address: '127.0.0.1', family: 4 }]
        );
        expect(noBody.status).toBe(status);
        expect(noBody.body).toBeNull();
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  );

  test('destroys redirect response streams instead of draining unbounded bodies', async () => {
    let connectionClosed = false;
    let closeTimer: ReturnType<typeof setInterval> | undefined;
    const server = http.createServer((req: any, res: any) => {
      res.writeHead(302, { Location: 'https://objects.githubusercontent.com/plugin.tar.gz' });
      res.write('redirect-payload-chunk-1\n');
      closeTimer = setInterval(() => {
        if (!res.destroyed) {
          res.write('x'.repeat(1024));
        }
      }, 10);
      req.on('close', () => {
        connectionClosed = true;
        if (closeTimer) clearInterval(closeTimer);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));

    try {
      const address = server.address() as { port: number };
      const redirectResp = await pluginManagement.fetchPinnedArchiveWithRetry(
        `http://rebind-test.example:${address.port}/redirect`,
        [{ address: '127.0.0.1', family: 4 }],
        null,
        0
      );
      expect(redirectResp.status).toBe(302);
      expect(redirectResp.body).toBeNull();
      expect(redirectResp.headers.get('location')).toBe(
        'https://objects.githubusercontent.com/plugin.tar.gz'
      );
      await new Promise<void>(resolve => setTimeout(resolve, 50));
      expect(connectionClosed).toBe(true);
    } finally {
      if (closeTimer) clearInterval(closeTimer);
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('handles pinned Set-Cookie headers and TLS errors on pinned HTTPS hops', async () => {
    const cookieServer = http.createServer((_req: unknown, res: any) => {
      res.writeHead(200, { 'Set-Cookie': ['a=1', 'b=2'] });
      res.end('ok');
    });
    await new Promise<void>(resolve => cookieServer.listen(0, '127.0.0.1', resolve));
    try {
      const address = cookieServer.address() as { port: number };
      const res = await pluginManagement.fetchPinnedArchiveWithRetry(
        `http://rebind-test.example:${address.port}/cookie`,
        [{ address: '127.0.0.1', family: 4 }],
        null,
        0
      );
      expect(res.headers.get('set-cookie')).toContain('a=1');
    } finally {
      await new Promise<void>(resolve => cookieServer.close(() => resolve()));
    }

    await expect(
      pluginManagement.fetchPinnedArchiveWithRetry(
        'https://unreachable-pinned.example:1/archive.tgz',
        [{ address: '127.0.0.1', family: 4 }],
        null,
        0
      )
    ).rejects.toThrow();
  });

  test('reports TLS verification errors, missing Location headers, and progress during archive fetch', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      vi.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
        fn();
        return 0 as unknown as NodeJS.Timeout;
      }) as typeof setTimeout);
      const tlsErr = Object.assign(new Error('self-signed cert'), {
        code: 'SELF_SIGNED_CERT_IN_CHAIN',
      });
      mockPkgFetch(async url => {
        if (url === archiveURL) {
          return Promise.reject(tlsErr);
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/TLS certificate verification failed/i);

      mockPkgFetch(async url => {
        if (url === archiveURL) {
          return new Response(null, { status: 302 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/missing Location header/i);
    } finally {
      work.removeCallback();
    }
  });

  test('rejects archive redirect loops exceeding the hop limit', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      mockPkgFetch(async () => {
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://objects.githubusercontent.com/loop.tar.gz' },
        });
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/Too many redirects/i);
    } finally {
      work.removeCallback();
    }
  });

  test('rejects archive downloads whose Content-Length exceeds the size limit', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      const bodyPulled = vi.fn();
      mockPkgFetch(async url => {
        if (url === archiveURL) {
          const hugeLength = 256 * 1024 * 1024 + 1;
          return {
            ok: true,
            status: 200,
            headers: new Headers({ 'Content-Length': String(hugeLength) }),
            body: {
              async *[Symbol.asyncIterator]() {
                bodyPulled();
                yield new Uint8Array(16);
              },
              cancel: async () => {},
            },
          } as unknown as Response;
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/exceeds download size limit/i);
      expect(bodyPulled).not.toHaveBeenCalled();
    } finally {
      work.removeCallback();
    }
  });

  test('rejects chunked archive downloads exceeding the streaming size limit without Content-Length', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      const chunk = new Uint8Array(1024 * 1024);
      mockPkgFetch(async url => {
        if (url === archiveURL) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: {
              async *[Symbol.asyncIterator]() {
                for (let i = 0; i < 257; i++) {
                  yield chunk;
                }
              },
              cancel: async () => {},
            },
          } as unknown as Response;
        }
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/exceeds download size limit/i);
    } finally {
      work.removeCallback();
    }
  });

  test('rejects tar archives exceeding the maximum entry count limit', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      const chunks: Buffer[] = [];
      for (let i = 0; i < 10_001; i++) {
        chunks.push(buildTarHeader(`package/f-${i}`, 0));
      }
      chunks.push(Buffer.alloc(1024, 0));
      const gzBytes = zlib.gzipSync(Buffer.concat(chunks));
      const checksum = crypto.createHash('sha256').update(gzBytes).digest('hex');

      global.fetch = vi.fn(async input => {
        const url = String(input);
        if (url === apiURL) {
          return new Response(
            JSON.stringify({
              name: 'security-plugin',
              display_name: 'Security Plugin',
              version: '1.0.0',
              repository: { name: 'example' },
              data: {
                'headlamp/plugin/archive-url': archiveURL,
                'headlamp/plugin/archive-checksum': checksum,
              },
            }),
            { status: 200 }
          );
        }
        if (url === archiveURL) {
          return new Response(gzBytes, { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/exceeds entry limit/i);
    } finally {
      work.removeCallback();
    }
  });

  test('rejects tar archives exceeding the maximum extracted bytes limit', async () => {
    const work = tmp.dirSync({ unsafeCleanup: true });
    try {
      pluginManagement.setArchiveLimitsForTesting({ maxExtractedBytes: 1024 });
      const payload = Buffer.alloc(2048, 0x41);
      const srcDir = path.join(work.name, 'package');
      fs.mkdirSync(srcDir);
      fs.writeFileSync(path.join(srcDir, 'main.js'), payload);
      fs.writeFileSync(
        path.join(srcDir, 'package.json'),
        JSON.stringify({ name: 'security-plugin', version: '1.0.0' })
      );
      const tgzPath = path.join(work.name, 'bomb.tar.gz');
      await tar.c({ gzip: true, file: tgzPath, cwd: work.name }, ['package']);
      const gzBytes = fs.readFileSync(tgzPath);
      const checksum = crypto.createHash('sha256').update(gzBytes).digest('hex');

      global.fetch = vi.fn(async input => {
        const url = String(input);
        if (url === apiURL) {
          return new Response(
            JSON.stringify({
              name: 'security-plugin',
              display_name: 'Security Plugin',
              version: '1.0.0',
              repository: { name: 'example' },
              data: {
                'headlamp/plugin/archive-url': archiveURL,
                'headlamp/plugin/archive-checksum': checksum,
              },
            }),
            { status: 200 }
          );
        }
        if (url === archiveURL) {
          return new Response(gzBytes, { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as typeof fetch;

      await expect(
        PluginManager.install(pluginURL, path.join(work.name, 'installed'), '', null)
      ).rejects.toThrow(/exceeds extraction size limit/i);
    } finally {
      work.removeCallback();
    }
  });
});
