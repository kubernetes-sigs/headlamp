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

import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { buildSync } from 'esbuild';
import nock from 'nock';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as tar from 'tar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyBuildResources,
  applyBuildTargets,
  applyNativeBuildVersion,
  applyPlatformMetadata,
  applyProductMetadata,
  type BuildManifest,
  DEFAULT_MANIFEST_FILE,
  loadBuildManifest,
  productPluginCommandPolicies,
  resolveBuildManifestPath,
  validateBuildManifest,
  verifyPackagedResources,
} from '../scripts/build-manifest.ts';
import { readMacOSAppId } from '../scripts/product-metadata.ts';
import {
  applyEnabledByDefault,
  bundledPluginExecutablePaths,
  downloadFile,
  extractArchive,
  getArchiveFileName,
  pathsReferToSameFile,
  recordBundledPluginExecutableIntegrity,
  resolveLocalPluginArchive,
  validatePluginSource,
  verifyArchiveDigest,
  verifyPluginIdentity,
} from '../scripts/setup-plugins.ts';

const require = createRequire(import.meta.url);
const { getConfig } = require('app-builder-lib/out/util/config/config');
const appPath = path.resolve(__dirname, '..');

describe('build resource validation', () => {
  it.each([null, [], 'manifest'])('rejects an invalid manifest value: %j', manifest => {
    expect(() => applyBuildResources({}, manifest)).toThrow('Build manifest must be an object');
  });

  it('preserves the configuration when build resources are absent', () => {
    const defaults = { extraResources: [{ from: '/headlamp/frontend' }] };

    expect(applyBuildResources(defaults, {})).toBe(defaults);
  });

  it.each([null, [], 'resources'])('rejects an invalid resources value: %j', resources => {
    expect(() => applyBuildResources({}, { resources })).toThrow(
      'Build manifest resources must be an object'
    );
  });

  it('rejects unsupported resource groups', () => {
    expect(() => applyBuildResources({}, { resources: { windows: [] } })).toThrow(
      'Unsupported build manifest resource group: windows'
    );
  });

  it.each([null, {}, 'tools'])('rejects invalid common resources: %j', common => {
    expect(() => applyBuildResources({}, { resources: { common } })).toThrow(
      'Build manifest resources.common must be an array'
    );
  });

  it('resolves and appends common and platform resources without mutating defaults', () => {
    const manifestFile = path.join('/product', 'config', 'app-build-manifest.json');
    const manifestDirectory = path.dirname(manifestFile);
    const defaults = {
      extraResources: [{ from: '/headlamp/frontend' }],
      linux: { category: 'Network', extraResources: [{ from: '/headlamp/backend' }] },
      mac: { hardenedRuntime: true },
      win: null,
    };

    expect(
      applyBuildResources(
        defaults,
        {
          resources: {
            common: [{ from: '../shared', to: 'shared', filter: ['**/*'] }],
            linux: [{ from: './tools/linux', to: 'tools' }],
            mac: [{ from: './tools/mac' }],
            win: [{ from: '/absolute/tool.exe', to: 'tools/tool.exe' }],
          },
        },
        manifestFile
      )
    ).toEqual({
      extraResources: [
        { from: '/headlamp/frontend' },
        {
          from: path.resolve(manifestDirectory, '../shared'),
          to: 'shared',
          filter: ['**/*'],
        },
      ],
      linux: {
        category: 'Network',
        extraResources: [
          { from: '/headlamp/backend' },
          { from: path.resolve(manifestDirectory, './tools/linux'), to: 'tools' },
        ],
      },
      mac: {
        hardenedRuntime: true,
        extraResources: [{ from: path.resolve(manifestDirectory, './tools/mac') }],
      },
      win: {
        extraResources: [
          { from: path.resolve(manifestDirectory, '/absolute/tool.exe'), to: 'tools/tool.exe' },
        ],
      },
    });
    expect(defaults).toEqual({
      extraResources: [{ from: '/headlamp/frontend' }],
      linux: { category: 'Network', extraResources: [{ from: '/headlamp/backend' }] },
      mac: { hardenedRuntime: true },
      win: null,
    });
  });

  it.each([
    {
      commonResource: '../frontend/build',
      platformResource: { from: '../backend/headlamp-server', to: 'backend/headlamp-server' },
    },
    {
      commonResource: { from: '../frontend/build', to: 'frontend' },
      platformResource: '../backend/headlamp-server',
    },
  ])(
    'preserves singleton common and platform resources: %j',
    ({ commonResource, platformResource }) => {
      const manifestFile = path.join('/product', 'app-build-manifest.json');

      expect(
        applyBuildResources(
          {
            extraResources: commonResource,
            mac: { extraResources: platformResource },
          },
          {
            resources: {
              common: [{ from: './shared' }],
              mac: [{ from: './tools/mac' }],
            },
          },
          manifestFile
        )
      ).toEqual({
        extraResources: [
          commonResource,
          { from: path.resolve(path.dirname(manifestFile), './shared') },
        ],
        mac: {
          extraResources: [
            platformResource,
            { from: path.resolve(path.dirname(manifestFile), './tools/mac') },
          ],
        },
      });
    }
  );

  it.each([null, [], 'tools', {}, { to: 'tools' }, { from: 1 }, { from: 'tools', to: 1 }])(
    'rejects an invalid resource entry: %j',
    resource => {
      expect(() => applyBuildResources({}, { resources: { common: [resource] } })).toThrow(
        'Invalid build manifest resources.common[0]'
      );
    }
  );

  it.each([
    { from: 'tools', filter: 'bin' },
    { from: 'tools', filter: [1] },
    { from: 'tools', unsafe: true },
  ])('rejects invalid resource options: %j', resource => {
    expect(() => applyBuildResources({}, { resources: { mac: [resource] } })).toThrow(
      'Invalid build manifest resources.mac[0]'
    );
  });

  describe('when Windows signing is configured', () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each([
      ['HEADLAMP_WINDOWS_SIGNER', 'win', { from: './tools/windows.exe', to: 'tools/tool.exe' }],
      ['HEADLAMP_WINDOWS_SIGNER', 'win', { from: './tools/windows-amd64', to: 'tools/tool.exe' }],
      ['ESRP_PATH', 'common', { from: './tools/WINDOWS.EXE' }],
    ])('with %s, rejects a %s executable that would skip it: %j', (signer, group, resource) => {
      vi.stubEnv(signer, '/signing/tool');

      expect(() => applyBuildResources({}, { resources: { [group]: [resource] } })).toThrow(
        `Build manifest resources.${group}[0] would ship an unsigned executable`
      );
    });

    it('accepts an executable listed through its directory', () => {
      vi.stubEnv('HEADLAMP_WINDOWS_SIGNER', '/signing/tool');
      const win = [{ from: './tools', to: 'tools', filter: ['tool.exe'] }];

      expect(() => applyBuildResources({}, { resources: { win } })).not.toThrow();
    });
  });
});

describe('build target validation', () => {
  it('replaces platform targets without changing other platform settings', () => {
    expect(
      applyBuildTargets(
        { mac: { hardenedRuntime: true, target: ['zip'] } },
        { targets: { mac: [{ target: 'dmg', arch: ['arm64'] }] } }
      )
    ).toEqual({
      mac: { hardenedRuntime: true, target: [{ target: 'dmg', arch: ['arm64'] }] },
    });
  });

  it('rejects unknown architectures and empty target sets', () => {
    expect(() => applyBuildTargets({}, { targets: { mac: [] } })).toThrow('non-empty array');
    expect(() =>
      applyBuildTargets({}, { targets: { mac: [{ target: 'dmg', arch: ['mips'] }] } })
    ).toThrow('Invalid build manifest architecture for mac');
  });

  it('preserves the configuration when build targets are absent', () => {
    const defaults = { mac: { target: ['zip'] } };

    expect(applyBuildTargets(defaults, {})).toBe(defaults);
  });

  it.each([null, [], 'mac'])('rejects an invalid targets value: %j', targets => {
    expect(() => applyBuildTargets({}, { targets })).toThrow(
      'Build manifest targets must be an object'
    );
  });

  it('rejects unsupported target platforms', () => {
    expect(() => applyBuildTargets({}, { targets: { windows: ['nsis'] } })).toThrow(
      'Unsupported build manifest target platform: windows'
    );
  });

  it.each([null, {}, 'dmg', []])('rejects invalid mac targets: %j', mac => {
    expect(() => applyBuildTargets({}, { targets: { mac } })).toThrow(
      'Build manifest targets.mac must be a non-empty array'
    );
  });

  it('accepts string targets for every supported platform', () => {
    expect(
      applyBuildTargets(
        {
          linux: { category: 'Network' },
          mac: { hardenedRuntime: true },
          win: { artifactName: 'headlamp-${version}.${ext}' },
        },
        { targets: { linux: ['AppImage'], mac: ['dmg'], win: ['nsis'] } }
      )
    ).toEqual({
      linux: { category: 'Network', target: ['AppImage'] },
      mac: { hardenedRuntime: true, target: ['dmg'] },
      win: { artifactName: 'headlamp-${version}.${ext}', target: ['nsis'] },
    });
  });

  it.each([
    { platform: 'linux', architectures: ['arm64', 'armv7l', 'x64'] },
    { platform: 'mac', architectures: ['arm64', 'universal', 'x64'] },
    { platform: 'win', architectures: ['arm64', 'ia32', 'x64'] },
  ])('accepts supported $platform architectures', ({ platform, architectures }) => {
    expect(
      applyBuildTargets(
        {},
        { targets: { [platform]: [{ target: 'package', arch: architectures }] } }
      )
    ).toEqual({
      [platform]: { target: [{ target: 'package', arch: architectures }] },
    });
  });

  it.each([
    { platform: 'linux', architecture: 'ia32' },
    { platform: 'linux', architecture: 'universal' },
    { platform: 'mac', architecture: 'armv7l' },
    { platform: 'mac', architecture: 'ia32' },
    { platform: 'win', architecture: 'armv7l' },
    { platform: 'win', architecture: 'universal' },
  ])('rejects $architecture for $platform', ({ platform, architecture }) => {
    expect(() =>
      applyBuildTargets(
        {},
        { targets: { [platform]: [{ target: 'package', arch: [architecture] }] } }
      )
    ).toThrow(`Invalid build manifest architecture for ${platform}`);
  });

  it.each([null, {}, { target: 1, arch: [] }, { target: 'dmg', arch: 'arm64' }])(
    'rejects an invalid mac target descriptor: %j',
    target => {
      expect(() => applyBuildTargets({}, { targets: { mac: [target] } })).toThrow(
        'Invalid build manifest target for mac'
      );
    }
  );

  it.each(['', '  ', { target: '', arch: ['arm64'] }, { target: '  ', arch: ['arm64'] }])(
    'rejects a blank mac target name: %j',
    target => {
      expect(() => applyBuildTargets({}, { targets: { mac: [target] } })).toThrow(
        'Invalid build manifest target for mac'
      );
    }
  );

  it('rejects an empty architecture list', () => {
    expect(() =>
      applyBuildTargets({}, { targets: { linux: [{ target: 'AppImage', arch: [] }] } })
    ).toThrow('Invalid build manifest architecture for linux');
  });
});

describe('platform metadata', () => {
  afterEach(() => {
    delete process.env.HEADLAMP_BUILD_MANIFEST;
  });

  it.each([null, [], 'manifest'])('rejects an invalid manifest value: %j', manifest => {
    expect(() => applyPlatformMetadata({}, manifest)).toThrow('Build manifest must be an object');
  });

  it('preserves the configuration when platform metadata is absent', () => {
    const defaults = { linux: { category: 'Network' } };

    expect(applyPlatformMetadata(defaults, {})).toBe(defaults);
  });

  it.each([null, [], 'linux'])('rejects an invalid platforms value: %j', platforms => {
    expect(() => applyPlatformMetadata({}, { platforms })).toThrow(
      'Build manifest platforms must be an object'
    );
  });

  it('overrides allowed fields for every supported platform', () => {
    const defaults = {
      linux: { category: 'Network', executableName: 'headlamp' },
      mac: { hardenedRuntime: true },
      win: { target: ['nsis'] },
    };

    expect(
      applyPlatformMetadata(defaults, {
        platforms: {
          linux: { executableName: 'example', icon: '/product/linux.png' },
          mac: { appId: 'io.example.app', bundleShortVersion: '1.2.3', bundleVersion: '123' },
          win: { artifactName: 'example-${version}.${ext}', icon: '/product/windows.ico' },
        },
      })
    ).toEqual({
      linux: {
        category: 'Network',
        executableName: 'example',
        icon: '/product/linux.png',
      },
      mac: {
        hardenedRuntime: true,
        appId: 'io.example.app',
        bundleShortVersion: '1.2.3',
        bundleVersion: '123',
      },
      win: {
        target: ['nsis'],
        artifactName: 'example-${version}.${ext}',
        icon: '/product/windows.ico',
      },
    });
    expect(defaults.linux).toEqual({ category: 'Network', executableName: 'headlamp' });
  });

  it.each([null, [], 'linux'])('rejects invalid platform metadata: %j', metadata => {
    expect(() => applyPlatformMetadata({}, { platforms: { linux: metadata } })).toThrow(
      'Build manifest platforms.linux must be an object'
    );
  });

  it('rejects arbitrary electron-builder platform settings', () => {
    expect(() =>
      applyPlatformMetadata({}, { platforms: { mac: { hardenedRuntime: false } } })
    ).toThrow('Unsupported build manifest platforms.mac.hardenedRuntime');
  });

  it('supports Linux maintainer metadata only on Linux', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    const maintainer = 'Example Company <support@example.com>';

    expect(
      applyPlatformMetadata(
        {},
        {
          platforms: { linux: { maintainer } },
        }
      )
    ).toEqual({ linux: { maintainer } });
    expect(validate({ platforms: { linux: { maintainer } } })).toBe(true);
    expect(() =>
      applyPlatformMetadata(
        {},
        {
          platforms: { mac: { maintainer } },
        }
      )
    ).toThrow('Unsupported build manifest platforms.mac.maintainer');
    expect(validate({ platforms: { mac: { maintainer } } })).toBe(false);
  });

  it('rejects non-string allowed settings', () => {
    expect(() =>
      applyPlatformMetadata({}, { platforms: { win: { artifactName: false } } })
    ).toThrow('Build manifest platforms.win.artifactName must be a string');
  });

  it('applies a selected manifest to the Electron Builder configuration', async () => {
    process.env.HEADLAMP_BUILD_MANIFEST = require.resolve(
      './fixtures/platform-build-manifest.json'
    );

    vi.resetModules();
    const { default: config } = await import('../electron-builder.config.ts');

    expect(config.linux).toMatchObject({
      executableName: 'example-headlamp',
      category: 'Network',
    });
    expect(config.mac).toMatchObject({ appId: 'io.example.headlamp' });
    expect(config.win).toMatchObject({ icon: 'build/icons/example.ico' });
    expect(config).toMatchObject({
      beforeBuild: expect.any(Function),
      afterPack: expect.any(Function),
      afterSign: expect.any(Function),
      artifactBuildStarted: expect.any(Function),
      artifactBuildCompleted: expect.any(Function),
    });
    expect(config).not.toHaveProperty('beforePack');
  });

  it('times assembly after backend completion and labels skipped signing as post-pack work', async () => {
    const { createBuildTimingHooks } = await import('../electron-builder.config.ts');
    let now = Date.parse('2026-10-07T10:00:00.000Z');
    let finishBackend!: () => void;
    const existingBeforeBuild = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finishBackend = resolve;
        })
    );
    const existingAfterPack = vi.fn(async () => {});
    const log = vi.fn();
    const hooks = createBuildTimingHooks({
      existingBeforeBuild,
      existingAfterPack,
      now: () => now,
      log,
    });

    const backend = hooks.beforeBuild({} as Parameters<typeof hooks.beforeBuild>[0]);
    expect(log).not.toHaveBeenCalled();
    now += 2_000;
    finishBackend();
    await backend;
    expect(log).toHaveBeenLastCalledWith(
      '[build-timing] Electron app assembly started at 2026-10-07T10:00:02.000Z'
    );

    now += 3_000;
    await hooks.afterPack({
      arch: 'x64',
      targets: [{ name: 'dmg' }],
    } as unknown as Parameters<typeof hooks.afterPack>[0]);
    expect(existingAfterPack).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith('[build-timing] Electron app assembly completed in 3.000s');
    expect(log).toHaveBeenCalledWith(
      '[build-timing] Electron post-pack processing started at 2026-10-07T10:00:05.000Z'
    );

    now += 1_000;
    hooks.afterSign({ arch: 'x64' } as unknown as Parameters<typeof hooks.afterSign>[0]);
    expect(log).toHaveBeenLastCalledWith(
      '[build-timing] Electron post-pack processing completed in 1.000s'
    );
    expect(log.mock.calls.flat().join('\n')).not.toContain('signing');
  });

  it('reports only paired artifact completions and consumes their timing', async () => {
    const { createBuildTimingHooks } = await import('../electron-builder.config.ts');
    let now = Date.parse('2026-10-07T10:00:00.000Z');
    const log = vi.fn();
    const hooks = createBuildTimingHooks({
      existingBeforeBuild: vi.fn(),
      existingAfterPack: vi.fn(),
      now: () => now,
      log,
    });

    hooks.artifactBuildStarted({
      targetPresentableName: 'dmg',
      file: '/tmp/headlamp.dmg',
      arch: null,
    });
    now += 2_000;
    hooks.artifactBuildCompleted({ file: '/tmp/unmatched.dmg', target: { name: 'dmg' } });
    hooks.artifactBuildCompleted({ file: '/tmp/headlamp.dmg', target: { name: 'dmg' } });
    hooks.artifactBuildCompleted({ file: '/tmp/headlamp.dmg', target: { name: 'dmg' } });

    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(
      '[build-timing] Electron artifact dmg completed in 2.000s'
    );
  });

  it('completes Linux post-pack timing when each architecture starts its first artifact', async () => {
    const { createBuildTimingHooks } = await import('../electron-builder.config.ts');
    let now = Date.parse('2026-10-07T10:00:00.000Z');
    const log = vi.fn();
    const hooks = createBuildTimingHooks({
      existingBeforeBuild: vi.fn(),
      existingAfterPack: vi.fn(),
      now: () => now,
      log,
    });
    const packContext = (arch: string) =>
      ({ arch, targets: [{ name: 'AppImage' }] } as unknown as Parameters<
        typeof hooks.afterPack
      >[0]);

    await hooks.afterPack(packContext('x64'));
    now += 1_000;
    await hooks.afterPack(packContext('arm64'));
    now += 2_000;
    hooks.artifactBuildStarted({
      targetPresentableName: 'AppImage',
      file: '/tmp/headlamp-x64.AppImage',
      arch: 'x64',
    });
    now += 1_000;
    hooks.artifactBuildStarted({
      targetPresentableName: 'AppImage',
      file: '/tmp/headlamp-arm64.AppImage',
      arch: 'arm64',
    });
    hooks.afterSign(packContext('x64'));

    expect(log.mock.calls.flat()).toEqual([
      '[build-timing] Electron post-pack processing started at 2026-10-07T10:00:00.000Z',
      '[build-timing] Electron post-pack processing started at 2026-10-07T10:00:01.000Z',
      '[build-timing] Electron post-pack processing completed in 3.000s',
      '[build-timing] Electron artifact AppImage started at 2026-10-07T10:00:03.000Z',
      '[build-timing] Electron post-pack processing completed in 3.000s',
      '[build-timing] Electron artifact AppImage started at 2026-10-07T10:00:04.000Z',
    ]);
  });

  it('does not start post-pack timing for a directory-only build', async () => {
    const { createBuildTimingHooks } = await import('../electron-builder.config.ts');
    const log = vi.fn();
    const hooks = createBuildTimingHooks({
      existingBeforeBuild: vi.fn(),
      existingAfterPack: vi.fn(),
      log,
    });
    const context = {
      arch: 'x64',
      targets: [{ name: 'dir' }],
    } as unknown as Parameters<typeof hooks.afterPack>[0];

    await hooks.afterPack(context);
    hooks.afterSign(context);

    expect(log).not.toHaveBeenCalled();
  });
});

describe('product metadata', () => {
  const invalidReleaseRepositories = [
    '',
    'example',
    'example/',
    '/desktop',
    'example/desktop/releases',
    'https://github.com/example/desktop',
    'example/..',
    '../desktop',
    '-example/desktop',
    'example/desktop?per_page=1',
    'example/desktop.git',
    'example/desktop\n',
  ];

  it.each([null, [], 'manifest'])('rejects an invalid manifest value: %j', manifest => {
    expect(() => applyProductMetadata({}, manifest)).toThrow('Build manifest must be an object');
  });

  describe('macOS app ID', () => {
    it('prefers the platform-specific app ID over the product app ID', () => {
      expect(
        readMacOSAppId({
          product: { appId: 'io.example.product' },
          platforms: { mac: { appId: 'io.example.mac' } },
        })
      ).toBe('io.example.mac');
    });

    it('falls back to the product app ID without a macOS override', () => {
      expect(readMacOSAppId({ product: { appId: 'io.example.product' } })).toBe(
        'io.example.product'
      );
    });
  });

  it('preserves the configuration when product metadata is absent', () => {
    const defaults = { appId: 'io.headlamp', productName: 'Headlamp' };

    expect(applyProductMetadata(defaults, {})).toBe(defaults);
  });

  it.each([null, [], 'headlamp'])('rejects an invalid product value: %j', product => {
    expect(() => applyProductMetadata({}, { product })).toThrow(
      'Build manifest product must be an object'
    );
  });

  it('applies product identity while preserving unrelated defaults', () => {
    const defaults = {
      appId: 'io.headlamp',
      productName: 'Headlamp',
      category: 'Network',
      linux: {
        category: 'Network',
        maintainer: 'Kinvolk <hello@kinvolk.io>',
        vendor: 'Kinvolk',
      },
      extraMetadata: { channel: 'stable' },
    };

    expect(
      applyProductMetadata(defaults, {
        product: {
          name: 'example-desktop',
          companyName: 'Example Company',
          productName: 'Example Desktop',
          backendAppName: 'Example backend',
          version: '1.2.3',
          appId: 'io.example.desktop',
          artifactName: '${name}-${version}.${ext}',
          protocols: { name: 'example', schemes: ['example'] },
        },
      })
    ).toEqual({
      appId: 'io.example.desktop',
      productName: 'Example Desktop',
      category: 'Network',
      linux: {
        category: 'Network',
        maintainer: 'Kinvolk <hello@kinvolk.io>',
        vendor: 'Example Company',
      },
      artifactName: '${name}-${version}.${ext}',
      protocols: { name: 'example', schemes: ['example'] },
      buildVersion: '1.2.3',
      extraMetadata: {
        channel: 'stable',
        name: 'example-desktop',
        author: { name: 'Example Company' },
        productName: 'Example Desktop',
        version: '1.2.3',
      },
    });
    expect(defaults).toEqual({
      appId: 'io.headlamp',
      productName: 'Headlamp',
      category: 'Network',
      linux: {
        category: 'Network',
        maintainer: 'Kinvolk <hello@kinvolk.io>',
        vendor: 'Kinvolk',
      },
      extraMetadata: { channel: 'stable' },
    });
  });

  it('keeps the backend name out of Electron Builder identity', () => {
    const defaults = { productName: 'Example Desktop', appId: 'io.example.desktop' };
    expect(
      applyProductMetadata(defaults, { product: { backendAppName: 'Example backend' } })
    ).toEqual({ ...defaults, extraMetadata: {} });
  });

  it.each([
    '',
    '   ',
    '\t',
    'Example\nbackend',
    'Example\rbackend',
    'Example\0backend',
    'Example\x7f',
    'Exámple',
  ])('rejects an invalid backend name during packaging: %j', backendAppName => {
    expect(() => applyProductMetadata({}, { product: { backendAppName } })).toThrow(
      'Build manifest product.backendAppName must be non-blank printable ASCII'
    );
  });

  it('keeps the release repository out of Electron Builder identity', () => {
    const defaults = { productName: 'Example Desktop', appId: 'io.example.desktop' };
    expect(
      applyProductMetadata(defaults, { product: { releaseRepository: 'Example-Org/desktop.app' } })
    ).toEqual({ ...defaults, extraMetadata: {} });
  });

  // Falling back to Headlamp's releases here would send users to another product.
  it.each(invalidReleaseRepositories)(
    'rejects an invalid release repository during packaging: %j',
    releaseRepository => {
      expect(() => applyProductMetadata({}, { product: { releaseRepository } })).toThrow(
        'Build manifest product.releaseRepository must be a GitHub owner/name pair'
      );
    }
  );

  it('validates backend names when Electron Builder loads its configuration', () => {
    const manifestFile = temporaryFile(JSON.stringify({ product: { backendAppName: '' } }));
    // A separate process avoids Electron Builder's configuration module cache.
    expect(() =>
      execFileSync(
        process.execPath,
        [
          '-e',
          `
        require('app-builder-lib/out/util/config/config')
          .getConfig(${JSON.stringify(appPath)}, 'electron-builder.config.ts', {})
          .catch(error => { console.error(error.message); process.exit(1); });
      `,
        ],
        {
          cwd: appPath,
          env: { ...process.env, HEADLAMP_BUILD_MANIFEST: manifestFile },
          stdio: 'pipe',
        }
      )
    ).toThrow('Build manifest product.backendAppName');
  });

  it('declares backend name constraints in the build manifest schema', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    expect(validate({ product: {} })).toBe(true);
    expect(validate({ product: { backendAppName: 'Example backend' } })).toBe(true);
    for (const backendAppName of [1, null, '', '  ', '\t', 'Example\nbackend', 'Exámple']) {
      expect(validate({ product: { backendAppName } })).toBe(false);
    }
  });

  it.each([
    'name',
    'companyName',
    'productName',
    'backendAppName',
    'releaseRepository',
    'version',
    'appId',
    'artifactName',
    'trayIcon',
  ])('rejects a non-string product.%s', field => {
    expect(() => applyProductMetadata({}, { product: { [field]: 1 } })).toThrow(
      `Build manifest product.${field} must be a string`
    );
  });

  it('declares release repository constraints in the build manifest schema', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);

    expect(validate({ product: { releaseRepository: 'Example-Org/desktop.app' } })).toBe(true);
    for (const releaseRepository of [1, null, ...invalidReleaseRepositories]) {
      expect(validate({ product: { releaseRepository } })).toBe(false);
    }
  });

  it('declares product company metadata in the build manifest schema', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);

    expect(schema.properties.product.properties.companyName).toMatchObject({
      type: 'string',
    });
    expect(validate({ product: { companyName: 'Example Company' } })).toBe(true);
    expect(validate({ product: { companyName: 1 } })).toBe(false);
  });

  it('requires a non-empty product tray icon in the build manifest schema', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);

    expect(validate({ product: { trayIcon: 'assets/tray.png' } })).toBe(true);
    expect(validate({ product: { trayIcon: '' } })).toBe(false);
    expect(validate({ product: { trayIcon: 1 } })).toBe(false);
  });

  it.each([null, [], 'example'])('rejects invalid product protocols: %j', protocols => {
    expect(() => applyProductMetadata({}, { product: { protocols } })).toThrow(
      'Build manifest product.protocols must be an object'
    );
  });

  it.each([undefined, null, [], 'example', [''], [1], ['example', 2]])(
    'rejects protocols without a usable schemes list: %j',
    schemes => {
      expect(() =>
        applyProductMetadata({}, { product: { protocols: { name: 'example', schemes } } })
      ).toThrow('Build manifest product.protocols.schemes must be a non-empty array of strings');
    }
  );

  it.each([null, [], 'metadata'])(
    'replaces malformed inherited extra metadata: %j',
    extraMetadata => {
      expect(
        applyProductMetadata({ extraMetadata }, { product: { name: 'example-desktop' } })
          .extraMetadata
      ).toEqual({ name: 'example-desktop' });
    }
  );

  it('applies a prerelease product manifest to the Electron Builder configuration', async () => {
    const manifestFile = temporaryFile(
      JSON.stringify({
        product: {
          name: 'example-desktop',
          productName: 'Example Desktop',
          version: '1.2.3-rc.1',
          appId: 'io.example.desktop',
        },
      })
    );
    process.env.HEADLAMP_BUILD_MANIFEST = manifestFile;

    const config = await getConfig(appPath, 'electron-builder.config.ts', {});

    expect(config.appId).toBe('io.example.desktop');
    expect(config.productName).toBe('Example Desktop');
    expect(config.buildVersion).toBe('1.2.3');
    expect(config.mac.bundleVersion).toBe('1.2.3');
    expect(config.mac.bundleShortVersion).toBe('1.2.3');
    expect(config.extraMetadata).toMatchObject({
      name: 'example-desktop',
      productName: 'Example Desktop',
      version: '1.2.3-rc.1',
    });
    expect(config.artifactName).toBe('${productName}-${version}-${os}-${arch}.${ext}');
  });

  it.each(['1.2.3-alpha.1', '1.2.3-beta.1', '1.2.3-rc.1'])(
    'normalizes native installer versions for %s',
    version => {
      const input = {
        artifactName: 'Headlamp-${version}-${os}-${arch}.${ext}',
        mac: { artifactName: 'Headlamp-${version}.${ext}' },
      };

      expect(applyNativeBuildVersion(input, version)).toEqual({
        ...input,
        buildVersion: '1.2.3',
        linux: {
          desktop: {
            entry: {
              'X-AppImage-Version': version,
            },
          },
        },
        mac: {
          artifactName: 'Headlamp-${version}.${ext}',
          bundleShortVersion: '1.2.3',
          bundleVersion: '1.2.3',
        },
      });
    }
  );

  it('preserves stable native build configuration', () => {
    const input = {
      buildVersion: 'custom-build',
      mac: { bundleVersion: '123', bundleShortVersion: '1.2.3' },
    };

    expect(applyNativeBuildVersion(input, '1.2.3')).toBe(input);
  });

  it('preserves explicit native version overrides for a prerelease', () => {
    const input = {
      buildVersion: '123.456',
      mac: { bundleVersion: '456', bundleShortVersion: '1.2.3' },
    };

    expect(applyNativeBuildVersion(input, '1.2.3-rc.1')).toMatchObject(input);
  });
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  nock.cleanAll();
  delete process.env.HEADLAMP_BUILD_MANIFEST;
  temporaryDirectories
    .splice(0)
    .forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
});

function temporaryFile(contents: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-build-manifest-'));
  temporaryDirectories.push(directory);
  const file = path.join(directory, 'manifest.json');
  fs.writeFileSync(file, contents);
  return file;
}

describe('packaged resource verification', () => {
  it('preserves packages when verification is absent', () => {
    expect(() => verifyPackagedResources('/missing', {}, 'linux')).not.toThrow();
  });

  it.each([
    { runtimePlatform: 'darwin', manifestPlatform: 'mac' },
    { runtimePlatform: 'mas', manifestPlatform: 'mac' },
    { runtimePlatform: 'win32', manifestPlatform: 'win' },
    { runtimePlatform: 'linux', manifestPlatform: 'linux' },
  ])(
    'accepts a matching digest for $runtimePlatform packages',
    ({ runtimePlatform, manifestPlatform }) => {
      const file = temporaryFile('bundled tool');
      const digest = crypto.createHash('sha256').update('bundled tool').digest('hex').toUpperCase();

      expect(() =>
        verifyPackagedResources(
          path.dirname(file),
          {
            verify: [{ path: path.basename(file), sha256: digest, platforms: [manifestPlatform] }],
          },
          runtimePlatform
        )
      ).not.toThrow();
    }
  );

  it('skips entries for other packaged platforms', () => {
    expect(() =>
      verifyPackagedResources(
        '/missing',
        { verify: [{ path: 'tool.exe', sha256: '0'.repeat(64), platforms: ['win'] }] },
        'linux'
      )
    ).not.toThrow();
  });

  it.each([null, [], 'manifest'])('rejects an invalid manifest value: %j', manifest => {
    expect(() => verifyPackagedResources('/resources', manifest, 'linux')).toThrow(
      'Build manifest must be an object'
    );
  });

  it.each([null, {}, 'resource'])('rejects an invalid verify value: %j', verify => {
    expect(() => verifyPackagedResources('/resources', { verify }, 'linux')).toThrow(
      'Build manifest verify must be an array'
    );
  });

  it.each([
    null,
    [],
    'resource',
    {},
    { path: '', sha256: '0'.repeat(64) },
    { path: 1, sha256: '0'.repeat(64) },
    { path: 'tool', sha256: 1 },
    { path: 'tool', sha256: '0'.repeat(64), platforms: 'linux' },
    { path: 'tool', sha256: '0'.repeat(64), platforms: ['android'] },
    { path: 'tool', sha256: '0'.repeat(64), unsafe: true },
  ])('rejects an invalid verification entry: %j', verification => {
    expect(() =>
      verifyPackagedResources('/resources', { verify: [verification] }, 'linux')
    ).toThrow('Invalid build manifest verify[0]');
  });

  it.each(['0', 'g'.repeat(64), `${'0'.repeat(64)}00`])(
    'rejects an invalid SHA-256 digest: %s',
    sha256 => {
      expect(() =>
        verifyPackagedResources('/resources', { verify: [{ path: 'tool', sha256 }] }, 'linux')
      ).toThrow('Invalid SHA-256 for packaged resource tool');
    }
  );

  it.each(['../tool', '/outside/tool'])(
    'rejects a resource path outside the package: %s',
    entry => {
      const resourcesDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-resources-'));
      temporaryDirectories.push(resourcesDirectory);

      expect(() =>
        verifyPackagedResources(
          resourcesDirectory,
          { verify: [{ path: entry, sha256: '0'.repeat(64) }] },
          'linux'
        )
      ).toThrow('escapes the resources directory');
    }
  );

  it('rejects resources reached through a parent directory symlink', () => {
    const resourcesDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-resources-'));
    const outsideDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-outside-'));
    temporaryDirectories.push(resourcesDirectory, outsideDirectory);
    const contents = 'bundled tool';
    fs.writeFileSync(path.join(outsideDirectory, 'tool'), contents);
    fs.symlinkSync(
      outsideDirectory,
      path.join(resourcesDirectory, 'tools'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );

    expect(() =>
      verifyPackagedResources(
        resourcesDirectory,
        {
          verify: [
            {
              path: 'tools/tool',
              sha256: crypto.createHash('sha256').update(contents).digest('hex'),
            },
          ],
        },
        'linux'
      )
    ).toThrow('escapes the resources directory');
  });

  it.each([
    { name: 'missing files', prepare: () => undefined },
    { name: 'directories', prepare: (resource: string) => fs.mkdirSync(resource) },
    {
      name: 'symbolic links',
      prepare: (resource: string) => {
        const target = `${resource}-target`;
        fs.writeFileSync(target, 'bundled tool');
        fs.symlinkSync(target, resource);
      },
    },
  ])('rejects $name', ({ prepare }) => {
    const resourcesDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-resources-'));
    temporaryDirectories.push(resourcesDirectory);
    const resource = path.join(resourcesDirectory, 'tool');
    prepare(resource);

    expect(() =>
      verifyPackagedResources(
        resourcesDirectory,
        { verify: [{ path: 'tool', sha256: '0'.repeat(64) }] },
        'linux'
      )
    ).toThrow('Packaged resource is not a regular file: tool');
  });

  it('rejects digest mismatches', () => {
    const file = temporaryFile('bundled tool');

    expect(() =>
      verifyPackagedResources(
        path.dirname(file),
        { verify: [{ path: path.basename(file), sha256: '0'.repeat(64) }] },
        'linux'
      )
    ).toThrow(`SHA-256 mismatch for packaged resource ${path.basename(file)}`);
  });

  it('hashes packaged resources without reading the whole file at once', () => {
    const contents = Buffer.alloc(128 * 1024, 'a');
    const resourcesDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-resources-'));
    temporaryDirectories.push(resourcesDirectory);
    fs.writeFileSync(path.join(resourcesDirectory, 'tool'), contents);
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    try {
      expect(() =>
        verifyPackagedResources(
          resourcesDirectory,
          {
            verify: [
              {
                path: 'tool',
                sha256: crypto.createHash('sha256').update(contents).digest('hex'),
              },
            ],
          },
          'linux'
        )
      ).not.toThrow();
      expect(readFileSync).not.toHaveBeenCalled();
    } finally {
      readFileSync.mockRestore();
    }
  });
});

describe('build manifest selection', () => {
  it('validates the optional GitHub OAuth client configuration', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    const valid = { clientId: 'Iv23liExample', clientSecret: '0123abcd' };
    for (const [githubOAuth, isValid] of [
      [undefined, true],
      [valid, true],
      [null, false],
      [[], false],
      ['client', false],
      [{ clientId: 'Iv23liExample' }, false],
      [{ ...valid, clientSecret: '' }, false],
      [{ ...valid, clientId: 42 }, false],
      [{ ...valid, clientId: 'bad id' }, false],
      [{ ...valid, clientId: 'a'.repeat(257) }, false],
      [{ ...valid, clientSecret: 'a'.repeat(257) }, false],
      [{ ...valid, scope: 'repo' }, false],
    ] as const) {
      const manifest = githubOAuth === undefined ? {} : { githubOAuth };
      expect(validate(manifest)).toBe(isValid);
      if (isValid) expect(() => validateBuildManifest(manifest)).not.toThrow();
      else expect(() => validateBuildManifest(manifest)).toThrow('githubOAuth');
    }
  });

  it('loads an optional GitHub OAuth grant for exact plugin identities', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    const policy = (pluginLocation: string, githubOAuth?: unknown) => ({
      runCommands: [
        {
          environment: 'production',
          pluginLocation,
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
          ...(githubOAuth !== undefined && { githubOAuth }),
        },
      ],
    });

    expect(validate(policy('shipped', true))).toBe(true);
    expect(
      productPluginCommandPolicies(validateBuildManifest(policy('shipped', true)), 'production')
    ).toEqual([expect.objectContaining({ githubOAuth: true })]);
    for (const githubOAuth of [undefined, false]) {
      expect(validate(policy('shipped', githubOAuth))).toBe(true);
      expect(
        productPluginCommandPolicies(
          validateBuildManifest(policy('shipped', githubOAuth)),
          'production'
        )[0]
      ).not.toHaveProperty('githubOAuth');
    }
    expect(validate(policy('shipped', 'yes'))).toBe(false);
    expect(() => validateBuildManifest(policy('shipped', 'yes'))).toThrow(
      'runCommands[0].githubOAuth'
    );
    const userPolicy = {
      runCommands: [
        {
          ...policy('user', true).runCommands[0],
          environment: 'development',
        },
      ],
    };
    expect(validate(userPolicy)).toBe(false);
    expect(() => validateBuildManifest(userPolicy)).toThrow(
      'cannot grant GitHub OAuth to user plugins'
    );
  });

  it('loads named private capabilities for exact shipped plugin identities', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    const manifest = (pluginLocation: string, privateCapabilities: unknown) => ({
      runCommands: [
        {
          environment: 'production',
          pluginLocation,
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
          privateCapabilities,
        },
      ],
    });

    expect(validate(manifest('shipped', ['exampleOAuth', 'requestBroker']))).toBe(true);
    expect(
      productPluginCommandPolicies(
        validateBuildManifest(manifest('shipped', ['exampleOAuth', 'requestBroker'])),
        'production'
      )
    ).toEqual([
      expect.objectContaining({
        privateCapabilities: ['exampleOAuth', 'requestBroker'],
      }),
    ]);
    for (const invalid of [
      'example',
      [''],
      ['Bad Name'],
      ['duplicate', 'duplicate'],
      ['githubOAuth'],
      ['A'.repeat(65)],
    ]) {
      expect(validate(manifest('shipped', invalid))).toBe(false);
    }
    const userPolicy = {
      runCommands: [
        {
          ...manifest('user', ['exampleOAuth']).runCommands[0],
          environment: 'development',
        },
      ],
    };
    expect(validate(userPolicy)).toBe(false);
    expect(() => validateBuildManifest(userPolicy)).toThrow(
      'cannot grant private capabilities to user plugins'
    );
  });

  it('loads with the native TypeScript type-stripping runtime', () => {
    const moduleUrl = pathToFileURL(path.join(appPath, 'scripts/build-manifest.ts')).href;

    expect(() =>
      execFileSync(
        process.execPath,
        [
          '--experimental-strip-types',
          '--input-type=module',
          '--eval',
          `await import('${moduleUrl}')`,
        ],
        { stdio: 'pipe' }
      )
    ).not.toThrow();
  });
  it('loads from Electron-compatible bundled CommonJS', () => {
    const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-manifest-bundle-'));
    temporaryDirectories.push(outputDirectory);
    const outputFile = path.join(outputDirectory, 'build-manifest.cjs');
    buildSync({
      entryPoints: [path.join(appPath, 'scripts/build-manifest.ts')],
      bundle: true,
      format: 'cjs',
      platform: 'node',
      outfile: outputFile,
    });

    expect(() => execFileSync(process.execPath, [outputFile], { stdio: 'pipe' })).not.toThrow();
  });

  it('uses Headlamp defaults when no product manifest is configured', () => {
    expect(resolveBuildManifestPath({}, '/product')).toBe(DEFAULT_MANIFEST_FILE);
  });

  it('keeps production command policies for legacy development inventory installs', () => {
    const policies = productPluginCommandPolicies(
      loadBuildManifest(DEFAULT_MANIFEST_FILE),
      'production'
    );
    const identities = policies.map(
      policy => `${policy.source}:${policy.bundleName}:${policy.packageName}`
    );

    expect(identities).toEqual(
      expect.arrayContaining([
        'development:headlamp_minikube:@headlamp-k8s/minikube',
        'development:headlamp_minikubeprerelease:@headlamp-k8s/minikubeprerelease',
        'user:headlamp_ai-assistant:@headlamp-k8s/ai-assistant',
        'user:headlamp_ai_assistant:@headlamp-k8s/ai-assistant',
        'development:headlamp_ai-assistant:@headlamp-k8s/ai-assistant',
        'development:headlamp_ai_assistant:@headlamp-k8s/ai-assistant',
        'shipped:headlamp_ai-assistant:@headlamp-k8s/ai-assistant',
        'shipped:headlamp_ai_assistant:@headlamp-k8s/ai-assistant',
        'shipped:headlamp_ai-assistantprerelease:@headlamp-k8s/ai-assistantprerelease',
        'shipped:headlamp_ai_assistantprerelease:@headlamp-k8s/ai-assistantprerelease',
      ])
    );
  });

  it('pins immutable Artifact Hub IDs for every default user production policy', () => {
    const policies = productPluginCommandPolicies(
      loadBuildManifest(DEFAULT_MANIFEST_FILE),
      'production'
    ).filter(policy => policy.source === 'user');

    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies) {
      expect(policy.artifactHub?.packageId).toMatch(/^[a-f0-9-]{36}$/i);
      expect(policy.artifactHub?.repositoryId).toMatch(/^[a-f0-9-]{36}$/i);
    }
  });

  it('omits Artifact Hub identity from default development-location policies', () => {
    const policies = productPluginCommandPolicies(
      loadBuildManifest(DEFAULT_MANIFEST_FILE),
      'production'
    ).filter(policy => policy.source === 'development');

    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies) {
      expect(policy.artifactHub).toBeUndefined();
    }
  });

  it('keeps development command policies for catalog and legacy managed installs', () => {
    const policies = productPluginCommandPolicies(
      loadBuildManifest(DEFAULT_MANIFEST_FILE),
      'development'
    );
    const identities = policies.map(
      policy => `${policy.source}:${policy.bundleName}:${policy.packageName}`
    );

    expect(identities).toEqual(
      expect.arrayContaining([
        'user:headlamp_minikube:@headlamp-k8s/minikube',
        'development:headlamp_minikube:@headlamp-k8s/minikube',
        'user:headlamp_minikubeprerelease:@headlamp-k8s/minikubeprerelease',
        'development:headlamp_minikubeprerelease:@headlamp-k8s/minikubeprerelease',
        'user:headlamp_ai-assistant:@headlamp-k8s/ai-assistant',
        'user:headlamp_ai_assistant:@headlamp-k8s/ai-assistant',
        'development:headlamp_ai-assistant:@headlamp-k8s/ai-assistant',
        'development:headlamp_ai_assistant:@headlamp-k8s/ai-assistant',
        'user:headlamp_ai-assistantprerelease:@headlamp-k8s/ai-assistantprerelease',
        'user:headlamp_ai_assistantprerelease:@headlamp-k8s/ai-assistantprerelease',
        'development:headlamp_ai-assistantprerelease:@headlamp-k8s/ai-assistantprerelease',
        'development:headlamp_ai_assistantprerelease:@headlamp-k8s/ai-assistantprerelease',
      ])
    );
  });

  it('does not authorize the obsolete Azure AKS package identity', () => {
    const manifest = loadBuildManifest(DEFAULT_MANIFEST_FILE);
    const identities = (['development', 'production'] as const).flatMap(environment =>
      productPluginCommandPolicies(manifest, environment).map(
        policy => `${policy.source}:${policy.bundleName}:${policy.packageName}`
      )
    );

    expect(identities).not.toContain('development:azure-aks:azure-aks');
  });

  it('validates the optional app-owned command environment module', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    for (const [commandEnvironment, valid] of [
      [undefined, true],
      ['runtime/environment.cjs', true],
      ['runtime.v2/environment.cjs', true],
      ['', false],
      ['.cjs', false],
      [null, false],
      ['/outside.cjs', false],
      ['C:\\outside.cjs', false],
      ['callback.js', false],
      ['runtime.cjs/../outside.cjs', false],
      ['runtime/.plugins/environment.cjs', false],
      ['.plugins/environment.cjs', false],
      ['D:outside.cjs', false],
      ['a\0.cjs', false],
    ] as const) {
      const manifest = commandEnvironment === undefined ? {} : { commandEnvironment };
      expect(validate(manifest)).toBe(valid);
      if (valid) expect(() => validateBuildManifest(manifest)).not.toThrow();
      else expect(() => validateBuildManifest(manifest)).toThrow('commandEnvironment');
    }
  });

  it('requires schema command arguments to contain a non-whitespace character', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const argumentPattern = new RegExp(
      schema.definitions.commandGrant.properties.args.items.pattern
    );

    expect(argumentPattern.test('resource group')).toBe(true);
    expect(argumentPattern.test(' \t\n')).toBe(false);
    expect(argumentPattern.test('list\0all')).toBe(false);
  });

  it('validates explicit approval lists consistently in the schema and runtime', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    for (const pluginLocation of ['development', 'shipped', 'user']) {
      const approval = { tool: 'examplectl', args: ['project', 'list'], allowTrailingArgs: true };
      const exactApproval = { tool: 'examplectl', args: ['project', 'list'] };
      const equivalentApprovals = [exactApproval, { ...exactApproval, allowTrailingArgs: false }];
      for (const [approvedCommands, valid] of [
        [undefined, true],
        [[], true],
        [[approval], true],
        [[{ tool: 'examplectl', args: [] }], true],
        [[{ tool: 'examplectl', args: [], allowTrailingArgs: true }], false],
        [[approval, approval], false],
        [equivalentApprovals, true],
        [Array(65).fill(approval), false],
        [[{ ...approval, executable: { source: 'plugin', path: 'bin/examplectl' } }], false],
        [[{ ...approval, args: [' '] }], false],
        [[{ ...approval, tool: '/bin/sh' }], false],
        [null, false],
        [true, false],
        ['all', false],
      ] as const) {
        const policy = {
          environment: 'development',
          pluginLocation,
          ...(approvedCommands !== undefined && { approvedCommands }),
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands:
            Array.isArray(approvedCommands) &&
            approvedCommands.some(
              command =>
                typeof command === 'object' &&
                command !== null &&
                'args' in command &&
                Array.isArray(command.args) &&
                command.args.length === 0
            )
              ? [{ tool: 'examplectl', args: [] }]
              : [{ tool: 'examplectl', args: ['project', 'list'] }],
        };
        const allowed = valid && (approvedCommands === undefined || pluginLocation !== 'user');
        const manifest = { runCommands: [policy] } as unknown as BuildManifest;
        expect(validate(manifest)).toBe(allowed);
        if (allowed) {
          const [parsed] = productPluginCommandPolicies(manifest, 'development');
          expect(parsed.approvedCommands).toEqual(
            approvedCommands === equivalentApprovals
              ? [exactApproval, exactApproval]
              : approvedCommands
          );
          expect(parsed.source).toBe(pluginLocation);
        } else {
          expect(() => productPluginCommandPolicies(manifest, 'development')).toThrow();
        }
      }
    }
  });

  it('rejects duplicate command grants in the schema', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    const grant = { tool: 'examplectl', args: ['list'] };

    expect(
      validate({
        runCommands: [
          {
            environment: 'development',
            pluginLocation: 'development',
            plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
            commands: [grant, grant],
          },
        ],
      })
    ).toBe(false);
    expect(validate.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ keyword: 'uniqueItems' })])
    );
  });

  it.each(['commands', 'approvedCommands'] as const)(
    'rejects no-argument scriptjs %s in the schema and runtime',
    field => {
      const schema = JSON.parse(
        fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
      );
      const validate = addFormats(new Ajv()).compile(schema);
      const policy = {
        environment: 'development',
        pluginLocation: 'development',
        plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
        commands:
          field === 'commands'
            ? [{ tool: 'scriptjs', args: [] }]
            : [{ tool: 'examplectl', args: ['list'] }],
        ...(field === 'approvedCommands' && {
          approvedCommands: [{ tool: 'scriptjs', args: [] }],
        }),
      };
      const manifest = { runCommands: [policy] } as unknown as BuildManifest;

      expect(validate(manifest)).toBe(false);
      expect(() => productPluginCommandPolicies(manifest, 'development')).toThrow();
    }
  );

  it('matches production identity and plugin executable runtime requirements', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validate = addFormats(new Ajv()).compile(schema);
    const policy = {
      environment: 'production',
      pluginLocation: 'user',
      plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
      pluginExecutables: [{ tool: 'examplectl' }],
      commands: [{ tool: 'examplectl', args: ['list'] }],
    };

    expect(validate({ runCommands: [policy] })).toBe(false);
    expect(
      validate({
        runCommands: [
          {
            ...policy,
            plugins: [
              {
                bundleName: 'example-plugin',
                packageName: '@example/plugin',
                artifactHubPackageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
                artifactHubRepositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
              },
            ],
          },
        ],
      })
    ).toBe(false);
    policy.plugins[0] = {
      ...policy.plugins[0],
      artifactHubPackage: 'headlamp-plugins/headlamp_minikube',
    } as (typeof policy.plugins)[number];
    expect(validate({ runCommands: [policy] })).toBe(true);
    policy.plugins[0] = {
      ...policy.plugins[0],
      artifactHubPackageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
      artifactHubRepositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
    } as (typeof policy.plugins)[number];
    expect(validate({ runCommands: [policy] })).toBe(true);
    for (const bundleName of ['plugins/example-plugin', 'plugins\\example-plugin']) {
      expect(
        validate({
          runCommands: [
            {
              ...policy,
              plugins: [{ ...policy.plugins[0], bundleName }],
            },
          ],
        })
      ).toBe(false);
    }
    expect(
      validate({
        runCommands: [
          {
            ...policy,
            pluginExecutables: [{ tool: 'examplectl', path: 'bin/examplectl' }],
          },
        ],
      })
    ).toBe(false);
    policy.pluginExecutables[0] = { tool: 'scriptjs' };
    expect(validate({ runCommands: [policy] })).toBe(false);
  });

  it('warns when production managed-plugin policies omit recommended UUID pins', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    validateBuildManifest({
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'user',
          plugins: [
            {
              bundleName: 'example-plugin',
              packageName: '@example/plugin',
              artifactHubPackage: 'example-repository/example-plugin',
            },
          ],
          commands: [{ tool: 'examplectl', args: ['list'] }],
        },
      ],
    });

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('artifactHubPackageId'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('artifactHubRepositoryId'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('package_id'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('repository.repository_id'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'https://artifacthub.io/api/v1/packages/headlamp/example-repository/example-plugin'
      )
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('docs/development/plugins/command-capabilities.md')
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('command-capabilities'));
    warn.mockRestore();
  });

  it.each([
    { environment: 'development', pluginLocation: 'user' },
    { environment: 'production', pluginLocation: 'development' },
    { environment: 'production', pluginLocation: 'shipped' },
  ])('warns when $environment $pluginLocation policies include UUID pins', policy => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    validateBuildManifest({
      runCommands: [
        {
          ...policy,
          plugins: [
            {
              bundleName: 'example-plugin',
              packageName: '@example/plugin',
              artifactHubPackage: 'example-repository/example-plugin',
              artifactHubPackageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
              artifactHubRepositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
            },
          ],
          commands: [{ tool: 'examplectl', args: ['list'] }],
        },
      ],
    } as BuildManifest);

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('should omit'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('command-capabilities'));
    warn.mockRestore();
  });

  it('includes UUID recommendations and documentation in schema hovers', () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const pluginIdentity = schema.definitions.pluginIdentity.properties;

    for (const field of ['artifactHubPackage', 'artifactHubPackageId', 'artifactHubRepositoryId']) {
      expect(pluginIdentity[field].description).toContain(
        '../docs/development/plugins/command-capabilities.md'
      );
      expect(pluginIdentity[field].description).toContain('command-capabilities');
      expect(pluginIdentity[field].description).toContain('https://headlamp.dev/');
    }
    expect(pluginIdentity.artifactHubPackageId.description).toContain('Recommended');
    expect(pluginIdentity.artifactHubPackageId.description).toContain('omit');
  });

  it('resolves and loads an external product manifest', () => {
    const manifestFile = temporaryFile('{"plugins":[{"name":"example"}]}');

    expect(
      resolveBuildManifestPath(
        { HEADLAMP_BUILD_MANIFEST: './manifest.json' },
        path.dirname(manifestFile)
      )
    ).toBe(manifestFile);
    expect(loadBuildManifest(manifestFile)).toEqual({ plugins: [{ name: 'example' }] });
  });

  it('loads the default manifest when no path is supplied', () => {
    expect(loadBuildManifest()).toEqual(expect.objectContaining({ plugins: expect.any(Array) }));
  });

  it('loads plugin executables for shipped plugin identities', () => {
    const manifest = {
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          pluginExecutables: [{ tool: 'examplectl' }],
          commands: [{ tool: 'examplectl', args: ['project', 'list'], allowTrailingArgs: true }],
        },
      ],
    };

    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    expect(addFormats(new Ajv()).compile(schema)(manifest)).toBe(true);
    expect(
      productPluginCommandPolicies(
        loadBuildManifest(temporaryFile(JSON.stringify(manifest))),
        'production'
      )
    ).toEqual([
      expect.objectContaining({
        bundleName: 'example-plugin',
        source: 'shipped',
        grants: [
          expect.objectContaining({
            executable: { source: 'plugin', path: 'bin/examplectl' },
          }),
        ],
      }),
    ]);
  });

  it('rejects internal executable provenance in authored command grants', () => {
    expect(() =>
      loadBuildManifest(
        temporaryFile(
          JSON.stringify({
            runCommands: [
              {
                environment: 'production',
                pluginLocation: 'shipped',
                plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
                commands: [
                  {
                    tool: 'examplectl',
                    executable: { source: 'plugin', path: 'bin/examplectl' },
                    args: ['project', 'list'],
                  },
                ],
              },
            ],
          })
        )
      )
    ).toThrow('Invalid build manifest runCommands[0].commands');
  });

  it('selects development permissions independently of production permissions', () => {
    const commands = [{ tool: 'examplectl', args: ['development'] }];
    const manifest = loadBuildManifest(
      temporaryFile(
        JSON.stringify({
          runCommands: [
            {
              environment: 'development',
              pluginLocation: 'development',
              plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
              commands,
            },
            {
              environment: 'production',
              pluginLocation: 'user',
              plugins: [
                {
                  bundleName: 'example_plugin',
                  packageName: '@example/plugin',
                  artifactHubPackage: 'example-repository/example-plugin',
                },
              ],
              commands: [{ tool: 'examplectl', args: ['production'] }],
            },
          ],
        })
      )
    );

    expect(productPluginCommandPolicies(manifest, 'development')).toEqual([
      {
        bundleName: 'example-plugin',
        packageName: '@example/plugin',
        source: 'development',
        grants: commands,
        clusterRegistrationProviders: [],
      },
    ]);
    expect(productPluginCommandPolicies(manifest, 'production')).toEqual([
      {
        bundleName: 'example_plugin',
        packageName: '@example/plugin',
        source: 'user',
        artifactHub: {
          repository: 'example-repository',
          package: 'example-plugin',
        },
        grants: [{ tool: 'examplectl', args: ['production'] }],
        clusterRegistrationProviders: [],
      },
    ]);
  });

  it('loads consumer-owned cluster registration providers', () => {
    const provider = {
      id: 'azure',
      type: 'azure',
      tools: { cli: 'az', python: 'az-python', kubelogin: 'az-kubelogin' },
    };
    const manifest = validateBuildManifest({
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
          clusterRegistrationProviders: [provider],
        },
      ],
    });

    expect(productPluginCommandPolicies(manifest, 'production')).toEqual([
      expect.objectContaining({ clusterRegistrationProviders: [provider] }),
    ]);
  });

  it('allows cluster registration providers without external tools', () => {
    const provider = { id: 'cluster-api', type: 'cluster-api', tools: {} };
    const manifest = validateBuildManifest({
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
          clusterRegistrationProviders: [provider],
        },
      ],
    });

    expect(productPluginCommandPolicies(manifest, 'production')).toEqual([
      expect.objectContaining({ clusterRegistrationProviders: [provider] }),
    ]);
  });

  it('rejects cluster registration grants for user-installed plugins', () => {
    const manifest = {
      runCommands: [
        {
          environment: 'development',
          pluginLocation: 'user',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
          clusterRegistrationProviders: [{ id: 'example', type: 'example', tools: {} }],
        },
      ],
    };
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );

    expect(addFormats(new Ajv()).compile(schema)(manifest)).toBe(false);
    expect(() => validateBuildManifest(manifest)).toThrow(
      'cannot grant cluster registration to user plugins'
    );
  });

  it('validates external-tool platform paths and digests', () => {
    const tool = {
      id: 'examplectl',
      platforms: {
        linux: { path: 'external-tools/examplectl', sha256: 'a'.repeat(64) },
        darwin: { path: 'external-tools/examplectl', sha256: 'b'.repeat(64) },
        win32: { path: 'external-tools/examplectl.exe', sha256: 'c'.repeat(64) },
      },
    };
    const schema = JSON.parse(
      fs.readFileSync(path.join(appPath, 'app-build-manifest.schema.json'), 'utf8')
    );
    const validateSchema = addFormats(new Ajv()).compile(schema);

    expect(validateBuildManifest({ 'external-tools': [tool] })['external-tools']).toEqual([tool]);
    expect(validateSchema({ 'external-tools': [tool] })).toBe(true);
    for (const invalid of [
      { ...tool, id: '../examplectl' },
      { ...tool, platforms: {} },
      { ...tool, platforms: { linux: { path: '../examplectl', sha256: 'a'.repeat(64) } } },
      { ...tool, platforms: { win32: { path: '\\examplectl.exe', sha256: 'a'.repeat(64) } } },
      {
        ...tool,
        platforms: { win32: { path: '\\\\server\\share\\examplectl.exe', sha256: 'a'.repeat(64) } },
      },
      { ...tool, platforms: { linux: { path: 'examplectl', sha256: 'A'.repeat(64) } } },
      { ...tool, platforms: { linux: { path: 'examplectl', sha256: 'invalid' } } },
    ]) {
      expect(() => validateBuildManifest({ 'external-tools': [invalid] })).toThrow(
        'Invalid build manifest external-tools'
      );
    }
    expect(() => validateBuildManifest({ 'external-tools': [tool, tool] })).toThrow(
      'Invalid build manifest external-tools'
    );
  });

  it('rejects malformed cluster registration providers', () => {
    expect(() =>
      validateBuildManifest({
        runCommands: [
          {
            environment: 'production',
            pluginLocation: 'shipped',
            plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
            commands: [{ tool: 'examplectl', args: ['list'] }],
            clusterRegistrationProviders: [
              {
                id: '../azure',
                type: 'azure',
                tools: { cli: 'az', python: 'az-python', kubelogin: 'az-kubelogin' },
              },
            ],
          },
        ],
      })
    ).toThrow('runCommands[0].clusterRegistrationProviders');
  });

  it('composes reusable command sets in declaration order', () => {
    const commands = [
      { tool: 'examplectl', args: ['list'], allowTrailingArgs: true },
      { tool: 'scriptjs', args: ['example-plugin/run.js'] },
    ];
    const manifest = validateBuildManifest({
      commandSets: { executable: [commands[0]], script: [commands[1]] },
      runCommands: [
        {
          environment: 'development',
          pluginLocation: 'development',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commandSets: ['executable', 'script'],
        },
      ],
    });

    expect(productPluginCommandPolicies(manifest, 'development')[0].grants).toEqual(commands);
  });

  it.each([
    { commandSets: ['missing'] },
    { commandSets: ['example'], commands: [] },
    { commandSets: [] },
    { commandSets: ['example', 'example'] },
    {},
  ])('rejects an invalid command-set selection: %j', selection => {
    expect(() =>
      validateBuildManifest({
        commandSets: { example: [{ tool: 'examplectl', args: ['list'] }] },
        runCommands: [
          {
            environment: 'development',
            pluginLocation: 'development',
            plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
            ...selection,
          },
        ],
      })
    ).toThrow(/exactly one|Invalid/);
  });

  it('rejects a malformed command set even when no policy references it', () => {
    expect(() =>
      validateBuildManifest({
        commandSets: { malformed: [{ tool: 'examplectl', executable: '/tmp/examplectl' }] },
        runCommands: [
          {
            environment: 'development',
            pluginLocation: 'development',
            plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
            commands: [{ tool: 'examplectl', args: ['list'] }],
          },
        ],
      })
    ).toThrow('Invalid build manifest commandSets.malformed');
  });

  it('rejects production managed-plugin policy without Artifact Hub provenance', () => {
    expect(() =>
      loadBuildManifest(
        temporaryFile(
          JSON.stringify({
            runCommands: [
              {
                environment: 'production',
                pluginLocation: 'user',
                plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
                commands: [{ tool: 'examplectl', args: ['list'] }],
              },
            ],
          })
        )
      )
    ).toThrow('Missing Artifact Hub identity');
  });

  it.each([
    { bundleName: '', packageName: '@example/plugin' },
    { bundleName: 'example-plugin', packageName: '' },
    { bundleName: ' example-plugin', packageName: '@example/plugin' },
    { bundleName: 'plugins/example-plugin', packageName: '@example/plugin' },
    { bundleName: 'plugins\\example-plugin', packageName: '@example/plugin' },
    { bundleName: 'example-plugin', packageName: '@example/plugin\0' },
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      artifactHubPackageId: 'fbc182b5-eb90-42b7-ace8-62a7576abafd',
    },
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      artifactHubPackageId: 'not-a-uuid',
      artifactHubRepositoryId: '767e1f40-ee09-401b-b8d4-930740da5a8a',
    },
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      artifactHubPackage: 'missing-package-separator',
    },
    {
      bundleName: 'example-plugin',
      packageName: '@example/plugin',
      artifactHubPackage: `${'r'.repeat(256)}/package`,
    },
  ])('rejects malformed plugin identity %#', plugin => {
    expect(() =>
      loadBuildManifest(
        temporaryFile(
          JSON.stringify({
            runCommands: [
              {
                environment: 'development',
                pluginLocation: 'development',
                plugins: [plugin],
                commands: [{ tool: 'examplectl', args: ['list'] }],
              },
            ],
          })
        )
      )
    ).toThrow();
  });

  it.each([
    {
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          commands: [{ command: 'examplectl', args: ['list'] }],
        },
      ],
    },
    {
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
        },
      ],
    },
    {
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'user',
          plugins: [{ bundleName: 'one', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['one'] }],
        },
        {
          environment: 'production',
          pluginLocation: 'user',
          plugins: [{ bundleName: 'one', packageName: '@example/plugin' }],
          commands: [{ tool: 'examplectl', args: ['two'] }],
        },
      ],
    },
    {
      runCommands: [
        {
          environment: 'production',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          pluginExecutables: [{ tool: 'examplectl', path: 'bin/examplectl' }],
          commands: [{ tool: 'examplectl', args: ['list'] }],
        },
      ],
    },
  ])('rejects malformed or ambiguous product command policy', manifest => {
    expect(() => loadBuildManifest(temporaryFile(JSON.stringify(manifest)))).toThrow();
  });

  it('rejects unsafe proxy URL patterns', () => {
    for (const proxyUrls of [
      ['file:///etc/passwd'],
      ['https://example.com/*,https://attacker.example/*'],
      ['https://*.example.com/*'],
      ['https://example.com/['],
      [42],
      'https://example.com/*',
    ]) {
      const manifestFile = temporaryFile(JSON.stringify({ 'proxy-urls': proxyUrls }));
      expect(() => loadBuildManifest(manifestFile)).toThrow('proxy-urls');
    }
  });

  it('packages the selected manifest under the runtime filename', async () => {
    const manifestFile = temporaryFile('{"plugins":[]}');
    process.env.HEADLAMP_BUILD_MANIFEST = manifestFile;

    vi.resetModules();
    const { default: config } = await import('../electron-builder.config.ts');
    expect(config.extraResources).toContainEqual({
      from: manifestFile,
      to: 'app-build-manifest.json',
    });
    expect(config.extraResources).toContainEqual({
      from: '../frontend/build',
      to: 'frontend',
    });
  });

  it('rejects an invalid selected manifest before packaging', async () => {
    const manifestFile = temporaryFile('{"proxy-urls":["file:///etc/passwd"]}');
    process.env.HEADLAMP_BUILD_MANIFEST = manifestFile;

    vi.resetModules();
    await expect(import('../electron-builder.config.ts')).rejects.toThrow('proxy-urls');
  });

  it('pins SHA-256 digests for every bundled plugin archive', () => {
    const bundledManifest = loadBuildManifest(DEFAULT_MANIFEST_FILE) as {
      plugins?: Array<{ archive?: string; sha256?: string }>;
    };
    const bundledArchives = bundledManifest.plugins?.filter(plugin => plugin.archive) ?? [];

    expect(bundledArchives.length).toBeGreaterThan(0);
    for (const plugin of bundledArchives) {
      expect(plugin.sha256).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});

describe('plugin archive integrity', () => {
  it('includes shipped plugin executables required only in development', () => {
    const manifest = {
      plugins: [{ name: 'example-plugin' }],
      runCommands: [
        {
          environment: 'development',
          pluginLocation: 'shipped',
          plugins: [{ bundleName: 'example-plugin', packageName: '@example/plugin' }],
          pluginExecutables: [{ tool: 'examplectl' }],
          commands: [
            {
              tool: 'examplectl',
              args: ['serve'],
            },
          ],
        },
      ],
    } as BuildManifest;

    expect(bundledPluginExecutablePaths(manifest)).toEqual(
      new Map([['example-plugin', ['bin/examplectl']]])
    );
  });

  it('copies and records only declared bundled executables', async () => {
    const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-tar-source-'));
    const extractionDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'headlamp-plugin-extraction-')
    );
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-plugin-root-'));
    temporaryDirectories.push(sourceDirectory, extractionDirectory, pluginRoot);
    const sourcePlugin = path.join(sourceDirectory, 'plugin');
    fs.mkdirSync(path.join(sourcePlugin, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(sourcePlugin, 'main.js'), 'main');
    fs.writeFileSync(
      path.join(sourcePlugin, 'package.json'),
      JSON.stringify({ name: '@example/plugin' })
    );
    fs.writeFileSync(path.join(sourcePlugin, 'bin', 'examplectl'), 'trusted executable');
    fs.writeFileSync(path.join(sourcePlugin, 'bin', 'undeclared'), 'not packaged');
    const archive = path.join(sourceDirectory, 'plugin.tar.gz');
    await tar.c({ cwd: sourceDirectory, file: archive, gzip: true }, ['plugin']);

    await extractArchive('example-plugin', archive, extractionDirectory, pluginRoot, undefined, [
      'bin/examplectl',
    ]);
    const bundlePath = path.join(pluginRoot, 'example-plugin');
    await recordBundledPluginExecutableIntegrity(bundlePath, ['bin/examplectl']);

    expect(fs.readFileSync(path.join(bundlePath, 'bin', 'examplectl'), 'utf8')).toBe(
      'trusted executable'
    );
    expect(fs.existsSync(path.join(bundlePath, 'bin', 'undeclared'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(bundlePath, 'package.json'), 'utf8'))).toEqual(
      expect.objectContaining({
        headlampPluginIntegrity: {
          version: 1,
          executables: {
            'bin/examplectl': crypto
              .createHash('sha256')
              .update('trusted executable')
              .digest('hex'),
          },
        },
      })
    );
  });

  it('rejects a shipped plugin archive missing a declared executable', async () => {
    const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-tar-source-'));
    const extractionDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'headlamp-plugin-extraction-')
    );
    temporaryDirectories.push(sourceDirectory, extractionDirectory);
    const sourcePlugin = path.join(sourceDirectory, 'plugin');
    fs.mkdirSync(sourcePlugin);
    fs.writeFileSync(path.join(sourcePlugin, 'main.js'), 'main');
    fs.writeFileSync(path.join(sourcePlugin, 'package.json'), '{}');
    const archive = path.join(sourceDirectory, 'plugin.tar.gz');
    await tar.c({ cwd: sourceDirectory, file: archive, gzip: true }, ['plugin']);

    await expect(
      extractArchive('example-plugin', archive, extractionDirectory, undefined, undefined, [
        'bin/examplectl',
      ])
    ).rejects.toThrow();
  });

  it('rejects missing and malformed plugin archives', async () => {
    const extractionDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'headlamp-plugin-extraction-')
    );
    temporaryDirectories.push(extractionDirectory);
    const malformedArchive = temporaryFile('not a gzip archive');

    await expect(
      extractArchive('missing', path.join(extractionDirectory, 'missing.tar.gz'))
    ).rejects.toThrow();
    await expect(
      extractArchive('malformed', malformedArchive, extractionDirectory)
    ).rejects.toThrow();
  });

  it.each([
    {
      layout: 'current',
      archiveRoot: 'plugin',
      mainPath: 'plugin/main.js',
      packageJsonPath: 'plugin/package.json',
      translationPath: 'plugin/locales/fr/translation.json',
    },
    {
      layout: 'legacy',
      archiveRoot: 'package',
      mainPath: 'package/dist/main.js',
      packageJsonPath: 'package/package.json',
      translationPath: 'package/dist/locales/fr/translation.json',
    },
  ])('copies plugin locales from the $layout archive layout', async archiveLayout => {
    const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-tar-source-'));
    const extractionDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'headlamp-plugin-extraction-')
    );
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-plugin-root-'));
    temporaryDirectories.push(sourceDirectory, extractionDirectory, pluginRoot);

    for (const [relativePath, contents] of [
      [archiveLayout.mainPath, 'main'],
      [archiveLayout.packageJsonPath, '{}'],
      [archiveLayout.translationPath, '{"hello":"bonjour"}'],
    ]) {
      const filePath = path.join(sourceDirectory, relativePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, contents);
    }
    const archive = path.join(sourceDirectory, `${archiveLayout.layout}.tar.gz`);
    await tar.c({ cwd: sourceDirectory, file: archive, gzip: true }, [archiveLayout.archiveRoot]);

    await extractArchive('localized', archive, extractionDirectory, pluginRoot);

    expect(
      fs.readFileSync(
        path.join(pluginRoot, 'localized', 'locales', 'fr', 'translation.json'),
        'utf8'
      )
    ).toBe('{"hello":"bonjour"}');
  });

  it('limits extracted entries and rejects symbolic links', async () => {
    const sourceDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-tar-source-'));
    const extractionDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'headlamp-plugin-extraction-')
    );
    temporaryDirectories.push(sourceDirectory, extractionDirectory);
    fs.mkdirSync(path.join(sourceDirectory, 'plugin'));
    fs.writeFileSync(path.join(sourceDirectory, 'plugin', 'main.js'), 'main');
    fs.writeFileSync(path.join(sourceDirectory, 'plugin', 'package.json'), '{}');
    const archive = path.join(sourceDirectory, 'plugin.tar.gz');
    await tar.c({ cwd: sourceDirectory, file: archive, gzip: true }, ['plugin']);

    await expect(
      extractArchive('limited', archive, extractionDirectory, undefined, {
        maxEntries: 1,
        maxBytes: 1024,
      })
    ).rejects.toThrow('entry limit');

    fs.symlinkSync('main.js', path.join(sourceDirectory, 'plugin', 'linked-main.js'));
    const linkedArchive = path.join(sourceDirectory, 'linked-plugin.tar.gz');
    await tar.c({ cwd: sourceDirectory, file: linkedArchive, gzip: true }, ['plugin']);
    await expect(extractArchive('linked', linkedArchive, extractionDirectory)).rejects.toThrow(
      'link'
    );
  });

  it('rejects unsafe or empty plugin names', () => {
    for (const name of ['', '   ', '.', '..', '../outside', 'nested/plugin', 'nested\\plugin']) {
      expect(() => validatePluginSource({ name, file: './plugin.tar.gz' }, true)).toThrow(
        'Invalid plugin name'
      );
    }
  });

  it('requires exactly one non-empty plugin source', () => {
    expect(() => validatePluginSource({ name: 'missing' }, true)).toThrow('exactly one source');
    expect(() => validatePluginSource({ name: 'empty', archive: '' }, true)).toThrow(
      'must not be empty'
    );
    expect(() =>
      validatePluginSource(
        {
          name: 'duplicate',
          archive: 'https://plugins.example/plugin.tar.gz',
          file: './plugin.tar.gz',
          sha256: '0'.repeat(64),
        },
        true
      )
    ).toThrow('exactly one source');
  });

  it('requires digests only for remote archives in external manifests', () => {
    expect(() =>
      validatePluginSource(
        { name: 'example', archive: 'https://plugins.example/plugin.tar.gz' },
        true
      )
    ).toThrow('must declare a SHA-256 digest');
    expect(() =>
      validatePluginSource(
        {
          name: 'example',
          packageName: 'example-plugin',
          archive: 'https://plugins.example/plugin.tar.gz',
          sha256: '0'.repeat(64),
        },
        true
      )
    ).not.toThrow();
    expect(() => validatePluginSource({ name: 'local', file: './plugin.tar.gz' }, true)).toThrow(
      'must declare a SHA-256 digest'
    );
    expect(() =>
      validatePluginSource(
        {
          name: 'local',
          packageName: 'local-plugin',
          file: './plugin.tar.gz',
          sha256: '0'.repeat(64),
        },
        true
      )
    ).not.toThrow();
    expect(() =>
      validatePluginSource(
        { name: 'bundled', archive: 'https://plugins.example/plugin.tar.gz' },
        false
      )
    ).not.toThrow();
  });

  it('recognizes equivalent paths to the default manifest', () => {
    expect(
      pathsReferToSameFile(
        DEFAULT_MANIFEST_FILE,
        path.join(path.dirname(DEFAULT_MANIFEST_FILE), '.', path.basename(DEFAULT_MANIFEST_FILE))
      )
    ).toBe(true);
  });

  it('rejects malformed digests before downloading remote archives', () => {
    expect(() =>
      validatePluginSource(
        {
          name: 'example',
          archive: 'https://plugins.example/plugin.tar.gz',
          sha256: 'not-a-digest',
        },
        true
      )
    ).toThrow('Invalid SHA-256');
  });

  it('rejects non-boolean default enabled states', () => {
    expect(() =>
      validatePluginSource(
        {
          name: 'example',
          file: './plugin.tar.gz',
          enabledByDefault: 'false' as unknown as boolean,
        },
        false
      )
    ).toThrow('enabledByDefault must be a boolean');
  });

  it('accepts matching digests and manifests without digests', () => {
    const archive = temporaryFile('plugin archive');
    const digest = crypto.createHash('sha256').update('plugin archive').digest('hex');
    const readFile = vi.spyOn(fs, 'readFileSync');

    expect(() => verifyArchiveDigest(archive, digest.toUpperCase())).not.toThrow();
    expect(readFile).not.toHaveBeenCalled();
    expect(() => verifyArchiveDigest(archive, undefined)).not.toThrow();
  });

  it('verifies files larger than the hashing buffer', () => {
    const archive = temporaryFile('plugin archive'.repeat(10_000));
    const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');

    expect(() => verifyArchiveDigest(archive, digest)).not.toThrow();
  });

  it('rejects mismatched and malformed digests', () => {
    const archive = temporaryFile('plugin archive');

    expect(() => verifyArchiveDigest(archive, '0'.repeat(64))).toThrow('SHA-256 mismatch');
    expect(() => verifyArchiveDigest(archive, 'not-a-digest')).toThrow('Invalid SHA-256');
  });

  it('confines local plugin files to the manifest directory', () => {
    const manifestDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-manifest-'));
    const outsideDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-outside-'));
    temporaryDirectories.push(manifestDirectory, outsideDirectory);
    const manifestFile = path.join(manifestDirectory, 'manifest.json');
    const localArchive = path.join(manifestDirectory, 'plugin.tar.gz');
    const outsideArchive = path.join(outsideDirectory, 'outside.tar.gz');
    fs.writeFileSync(manifestFile, '{}');
    fs.writeFileSync(localArchive, 'local');
    fs.writeFileSync(outsideArchive, 'outside');

    expect(resolveLocalPluginArchive(manifestFile, './plugin.tar.gz')).toBe(
      fs.realpathSync.native(localArchive)
    );
    expect(() => resolveLocalPluginArchive(manifestFile, '../outside.tar.gz')).toThrow(
      'within the manifest directory'
    );
    expect(() => resolveLocalPluginArchive(manifestFile, outsideArchive)).toThrow(
      'must be relative'
    );
    fs.symlinkSync(outsideArchive, path.join(manifestDirectory, 'linked.tar.gz'));
    expect(() => resolveLocalPluginArchive(manifestFile, './linked.tar.gz')).toThrow(
      'within the manifest directory'
    );
  });

  it('requires valid package names only for external manifests', () => {
    const validPlugin = {
      name: 'example',
      packageName: '@example/plugin',
      file: './plugin.tar.gz',
      sha256: '0'.repeat(64),
    };

    expect(() => validatePluginSource(validPlugin, true)).not.toThrow();
    expect(() => validatePluginSource({ ...validPlugin, packageName: undefined }, true)).toThrow(
      'must declare a valid package name'
    );
    expect(() =>
      validatePluginSource({ ...validPlugin, packageName: 'invalid package' }, true)
    ).toThrow('must declare a valid package name');
    expect(() =>
      validatePluginSource({ ...validPlugin, packageName: '@Example/plugin' }, true)
    ).toThrow('must declare a valid package name');
    expect(() =>
      validatePluginSource(
        { name: 'bundled', archive: 'https://plugins.example/plugin.tar.gz' },
        false
      )
    ).not.toThrow();
  });

  it.each(['CON', 'nul.txt', 'COM1', 'lpt9.log', 'plugin.', 'plugin '])(
    'rejects an unsafe external plugin name: %j',
    name => {
      expect(() =>
        validatePluginSource(
          {
            name,
            packageName: 'example-plugin',
            file: './plugin.tar.gz',
            sha256: '0'.repeat(64),
          },
          true
        )
      ).toThrow('Invalid plugin name');
    }
  );
  it('accepts matching package identities and rejects mismatches', () => {
    const packageJson = temporaryFile('{"name":"@example/plugin"}');

    expect(() => verifyPluginIdentity(packageJson, '@example/plugin')).not.toThrow();
    expect(() => verifyPluginIdentity(packageJson, '@other/plugin')).toThrow(
      'Plugin package name mismatch'
    );
    expect(() => verifyPluginIdentity(packageJson, undefined)).not.toThrow();
  });

  it('reports package metadata errors with identity context', () => {
    const malformedPackageJson = temporaryFile('{not-json');
    const missingPackageJson = path.join(path.dirname(malformedPackageJson), 'missing.json');

    expect(() => verifyPluginIdentity(malformedPackageJson, '@example/plugin')).toThrow(
      'Plugin identity verification failed for @example/plugin'
    );
    expect(() => verifyPluginIdentity(missingPackageJson, '@example/plugin')).toThrow(
      'Plugin identity verification failed for @example/plugin'
    );
  });
});

describe('bundled plugin default metadata', () => {
  function pluginPackage(contents: string = '{"name":"example"}') {
    const pluginRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-plugin-default-'));
    temporaryDirectories.push(pluginRoot);
    const pluginDirectory = path.join(pluginRoot, 'example');
    fs.mkdirSync(pluginDirectory);
    const packageJsonPath = path.join(pluginDirectory, 'package.json');
    fs.writeFileSync(packageJsonPath, contents);
    return { pluginRoot, packageJsonPath };
  }

  it('atomically preserves package metadata while applying a disabled default', () => {
    const { pluginRoot, packageJsonPath } = pluginPackage(
      '{"name":"example","headlamp":{"i18n":["en"]}}'
    );
    const rename = vi.spyOn(fs, 'renameSync');

    applyEnabledByDefault(pluginRoot, 'example', false);

    expect(rename).toHaveBeenCalledWith(expect.stringContaining('.tmp-'), packageJsonPath);
    expect(JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))).toEqual({
      name: 'example',
      headlamp: { i18n: ['en'], enabledByDefault: false },
    });
    expect(fs.readdirSync(path.dirname(packageJsonPath))).toEqual(['package.json']);
    rename.mockRestore();
  });

  it('fails closed when an explicit default cannot be applied', () => {
    const missingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'headlamp-plugin-default-'));
    temporaryDirectories.push(missingRoot);
    expect(() => applyEnabledByDefault(missingRoot, 'missing', false)).toThrow(
      'package.json is missing'
    );

    const { pluginRoot, packageJsonPath } = pluginPackage('{invalid json');
    expect(() => applyEnabledByDefault(pluginRoot, 'example', false)).toThrow(
      'Failed to apply enabledByDefault'
    );
    expect(fs.readFileSync(packageJsonPath, 'utf8')).toBe('{invalid json');
    expect(fs.readdirSync(path.dirname(packageJsonPath))).toEqual(['package.json']);
  });

  it('leaves package metadata unchanged when no default is declared', () => {
    const { pluginRoot, packageJsonPath } = pluginPackage();

    applyEnabledByDefault(pluginRoot, 'example');

    expect(fs.readFileSync(packageJsonPath, 'utf8')).toBe('{"name":"example"}');
  });
});

describe('plugin archive download', () => {
  it('derives safe archive names without query strings', () => {
    expect(getArchiveFileName('https://plugins.example/plugin.tar.gz?token=secret')).toBe(
      'plugin.tar.gz'
    );
    expect(() => getArchiveFileName('https://plugins.example/')).toThrow(
      'does not contain a file name'
    );
  });

  it('downloads successful responses', async () => {
    const destination = temporaryFile('');
    nock('https://plugins.example').get('/plugin.tar.gz').reply(200, 'archive');

    await expect(
      downloadFile('https://plugins.example/plugin.tar.gz', destination)
    ).resolves.toBeUndefined();
    expect(fs.readFileSync(destination, 'utf8')).toBe('archive');
  });

  it('follows relative HTTPS redirects', async () => {
    const destination = temporaryFile('');
    nock('https://plugins.example')
      .get('/latest')
      .reply(302, undefined, { Location: '/plugin.tar.gz' });
    nock('https://plugins.example').get('/plugin.tar.gz').reply(200, 'archive');

    await expect(
      downloadFile('https://plugins.example/latest', destination)
    ).resolves.toBeUndefined();
  });

  it('uses one timeout budget across redirects', async () => {
    const destination = temporaryFile('');
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValue(1_000);
    nock('https://plugins.example').get('/latest').reply(302, undefined, {
      Location: '/plugin.tar.gz',
    });

    const download = downloadFile('https://plugins.example/latest', destination, 0, {
      maxBytes: 1024,
      timeoutMs: 10,
    });
    now.mockReturnValue(1_010);

    await expect(download).rejects.toThrow('timed out after 10ms');
    expect(fs.existsSync(destination)).toBe(false);
    now.mockRestore();
  });

  it('follows only 3xx redirects to allowed HTTPS hosts', async () => {
    const destination = temporaryFile('');
    nock('https://plugins.example')
      .get('/not-a-redirect')
      .reply(200, 'archive', { Location: '/other.tar.gz' });
    await downloadFile('https://plugins.example/not-a-redirect', destination);
    expect(fs.readFileSync(destination, 'utf8')).toBe('archive');

    nock('https://plugins.example')
      .get('/cross-host')
      .reply(302, undefined, { Location: 'https://attacker.example/plugin.tar.gz' });
    await expect(downloadFile('https://plugins.example/cross-host', destination)).rejects.toThrow(
      'redirect host'
    );
  });

  it('limits download size and duration and removes partial files', async () => {
    const destination = temporaryFile('');
    nock('https://plugins.example')
      .get('/large.tar.gz')
      .reply(200, 'archive', { 'Content-Length': '7' });
    await expect(
      downloadFile('https://plugins.example/large.tar.gz', destination, 0, {
        maxBytes: 3,
        timeoutMs: 1000,
      })
    ).rejects.toThrow('size limit');
    expect(fs.existsSync(destination)).toBe(false);

    nock('https://plugins.example').get('/slow.tar.gz').delayConnection(50).reply(200, 'archive');
    await expect(
      downloadFile('https://plugins.example/slow.tar.gz', destination, 0, {
        maxBytes: 1024,
        timeoutMs: 10,
      })
    ).rejects.toThrow('timed out');
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('rejects invalid, insecure, and redirect-downgraded URLs', async () => {
    const destination = temporaryFile('');

    await expect(downloadFile('not a URL', destination)).rejects.toThrow(
      'Invalid plugin archive URL'
    );
    await expect(downloadFile('http://plugins.example/plugin.tar.gz', destination)).rejects.toThrow(
      'must use HTTPS'
    );

    nock('https://plugins.example')
      .get('/plugin.tar.gz')
      .reply(302, undefined, { Location: 'http://plugins.example/plugin.tar.gz' });
    await expect(
      downloadFile('https://plugins.example/plugin.tar.gz', destination)
    ).rejects.toThrow('must use HTTPS');

    nock('https://plugins.example')
      .get('/malformed-redirect')
      .reply(302, undefined, { Location: 'https://[' });
    await expect(
      downloadFile('https://plugins.example/malformed-redirect', destination)
    ).rejects.toThrow('Invalid plugin archive redirect URL');
  });

  it('rejects unsuccessful responses and excessive redirects', async () => {
    const destination = temporaryFile('');
    nock('https://plugins.example').get('/missing.tar.gz').reply(404);

    await expect(
      downloadFile('https://plugins.example/missing.tar.gz', destination)
    ).rejects.toThrow('status 404');
    await expect(
      downloadFile('https://plugins.example/plugin.tar.gz', destination, 6)
    ).rejects.toThrow('Too many redirects');
  });
});
