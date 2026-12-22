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

import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';
export {};

import type MultiPluginManagerType from './multi-plugin-management';
import type { BulkProgressCallback } from './multi-plugin-management';
import type { PluginManager as PluginManagerType } from './plugin-management';

const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const tar = require('tar');
const crypto = require('crypto');
const MultiPluginManager: typeof MultiPluginManagerType =
  require('../dist/src/multi-plugin-management').default;
const PluginManager: typeof PluginManagerType =
  require('../dist/src/plugin-management').PluginManager;
const originalFetch = global.fetch;

describe('MultiPluginManagement', () => {
  let tempDir;
  let configPath;
  let installer;
  let installMock;
  const PLUGIN_DATA = [
    {
      name: 'headlamp_minikube',
      source: 'https://artifacthub.io/packages/headlamp/headlamp-plugins/headlamp_minikube',
    },
    {
      name: 'headlamp-kubescape',
      source:
        'https://artifacthub.io/packages/headlamp/headlamp-kubescape-plugin/headlamp-kubescape',
    },
  ];
  beforeEach(async () => {
    // Create temporary directory for tests
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'headlamp-test-'));
    configPath = path.join(tempDir, 'plugins.yaml');

    const mockProgressCallback: BulkProgressCallback = data => {
      const { type = 'info', message, raise = true } = data;
      if (type === 'error' && raise) {
        throw new Error(String(message));
      }
    };
    installer = new MultiPluginManager(tempDir, '', mockProgressCallback);
    installMock = vi
      .spyOn(PluginManager, 'install')
      .mockImplementation(async (source, folder, version, progress) => {
        if (source.endsWith('/invalid-plugin') || !source.startsWith('https://artifacthub.io/')) {
          progress?.({ type: 'error', message: 'Install failed' });
          return;
        }
        await fsp.mkdir(path.join(folder, source.split('/').pop()!), { recursive: true });
        progress?.({ type: 'success', message: 'Plugin Installed' });
      });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    global.fetch = originalFetch;
    // Clean up temporary directory
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  describe('validateConfig', () => {
    describe('name and version rules', () => {
      function config(overrides) {
        const value = {
          plugins: [
            {
              name: 'example',
              source: 'https://artifacthub.io/packages/headlamp/example/example',
              ...overrides,
            },
          ],
        };
        fs.writeFileSync(configPath, JSON.stringify(value));
        return value;
      }
      const validNames = ['a', '0', 'ab', 'plugin-name', 'plugin_name', 'plugin-_name'];
      const invalidNames = [
        '',
        '-a',
        '_a',
        'a-',
        'a_',
        'A',
        'a.b',
        'a/b',
        'a b',
        'a:b',
        'a\nb',
        'a\n',
        'a\r',
        ' a',
        'a ',
      ];
      for (const dependency of [false, true]) {
        const label = dependency ? 'dependency name' : 'plugin name';
        test.each(validNames)(`accepts ${label} %j`, async name => {
          const value = config(dependency ? { dependencies: [name] } : { name });
          if (dependency) {
            value.plugins.push({
              name,
              source: `https://artifacthub.io/packages/headlamp/other/${name}`,
            });
            fs.writeFileSync(configPath, JSON.stringify(value));
          }
          await expect(installer.validateConfig(configPath)).resolves.toEqual(value);
        });
        test.each(invalidNames)(`rejects ${label} %j`, async name => {
          config(dependency ? { dependencies: [name] } : { name });
          await expect(installer.validateConfig(configPath)).rejects.toThrow(
            /Configuration validation failed/
          );
        });
      }
      test.each([
        '0.0.0',
        '1.2.3',
        '12.34.56',
        '1.2.3-alpha',
        '1.2.3-alpha.1',
        '1.2.3-0',
        '1.2.3+build.001',
        '1.2.3-rc.1+build.42',
      ])('accepts complete SemVer %j', async version => {
        const value = config({ version });
        await expect(installer.validateConfig(configPath)).resolves.toEqual(value);
      });
      test.each([
        '1.2.3junk',
        '1.2.3.4',
        '1.2',
        '1',
        '01.2.3',
        '1.02.3',
        '1.2.03',
        '1.2.3-01',
        '1.2.3-',
        '1.2.3+',
        '1.2.3-alpha..1',
        '1.2.3+build..1',
        'v1.2.3',
        '=1.2.3',
        '^1.2.3',
        '~1.2.3',
        '>=1.2.3',
        '1.2.x',
        ' 1.2.3',
        '1.2.3 ',
        '1.2.3\n',
        '1.2.3\njunk',
        '',
        123,
        null,
      ])('rejects incomplete or noncanonical version %j', async version => {
        config({ version });
        await expect(installer.validateConfig(configPath)).rejects.toThrow(
          /Configuration validation failed/
        );
      });
      test('allows an omitted version', async () => {
        const value = config({});
        await expect(installer.validateConfig(configPath)).resolves.toEqual(value);
      });
    });

    it('should validate a valid configuration', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
`;
      await fsp.writeFile(configPath, config);

      const result = await installer.validateConfig(configPath);
      expect(result).toBeDefined();
      expect(result.plugins).toHaveLength(1);
      expect(result.plugins[0].name).toBe(PLUGIN_DATA[1].name);
    });

    it('should preserve plugin settings in a valid configuration', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
    settingsName: "@example/${PLUGIN_DATA[1].name}"
    settings:
      endpoint:
        $value: https://example.com
        $display: disabled
`;
      await fsp.writeFile(configPath, config);

      const result = await installer.validateConfig(configPath);

      expect(result.plugins[0].settings).toEqual({
        endpoint: {
          $value: 'https://example.com',
          $display: 'disabled',
        },
      });
      expect(result.plugins[0].settingsName).toBe(`@example/${PLUGIN_DATA[1].name}`);
    });

    it('should reject non-object plugin settings', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
    settings: invalid
`;
      await fsp.writeFile(configPath, config);

      await expect(installer.validateConfig(configPath)).rejects.toThrow(
        'Configuration validation failed'
      );
    });

    it('should reject invalid configuration', async () => {
      const config = `
plugins:
  - source: https://example.com/plugin.tar.gz
`;
      await fsp.writeFile(configPath, config);

      await expect(installer.validateConfig(configPath)).rejects.toThrow(
        'Configuration validation failed'
      );
    });

    it('should reject duplicate plugin names', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
`;
      await fsp.writeFile(configPath, config);

      await expect(installer.validateConfig(configPath)).rejects.toThrow(
        `Duplicate plugin names found: ${PLUGIN_DATA[1].name}`
      );
    });

    it('should reject duplicate plugin sources', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
  - name: different-plugin-name
    source: ${PLUGIN_DATA[1].source}
`;
      await fsp.writeFile(configPath, config);

      await expect(installer.validateConfig(configPath)).rejects.toThrow(
        `Duplicate plugin sources found: ${PLUGIN_DATA[1].source}`
      );
    });
  });

  describe('dependency handling', () => {
    it('should detect circular dependencies', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[0].name}
    source: ${PLUGIN_DATA[0].source}
    dependencies:
      - ${PLUGIN_DATA[1].name}
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
    dependencies:
      - ${PLUGIN_DATA[0].name}
`;
      await fsp.writeFile(configPath, config);

      await expect(installer.installFromConfig(configPath)).rejects.toThrow(
        `Circular dependencies found for plugin ${PLUGIN_DATA[0].name}`
      );
    });

    it('should skip plugins with failed dependencies', async () => {
      const config = `
plugins:
  - name: invalid-plugin
    source: https://artifacthub.io/packages/headlamp/headlamp-plugins/invalid-plugin
  - name: ${PLUGIN_DATA[0].name}
    source: ${PLUGIN_DATA[0].source}
    dependencies:
      - invalid-plugin
installOptions:
  parallel: false
`;
      await fsp.writeFile(configPath, config);

      const result = await installer.installFromConfig(configPath);
      console.log('Result:', result);
      expect(result.failed).toBe(1);
      expect(result.skipped).toBe(1);
      expect(result.successful).toBe(0);
    }, 10000);
  });

  describe('parallel installation', () => {
    it('should respect maxConcurrent setting', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[0].name}
    source: ${PLUGIN_DATA[0].source}
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
installOptions:
  parallel: true
  maxConcurrent: 2
`;
      await fsp.writeFile(configPath, config);

      // Mock installer._createOptimalChunks to verify chunk sizes
      const createOptimalChunksSpy = vi.spyOn(installer, '_createOptimalChunks');
      await installer.installFromConfig(configPath);

      const chunks = createOptimalChunksSpy.mock.results[0].value;
      expect(chunks.every(chunk => chunk.length <= 2)).toBe(true);
    }, 10000);
    it('should not install dependent plugins in parallel', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[0].name}
    source: ${PLUGIN_DATA[0].source}
  - name: ${PLUGIN_DATA[1].name}
    source: ${PLUGIN_DATA[1].source}
    dependencies:
      - ${PLUGIN_DATA[0].name}
installOptions:
  parallel: true
  maxConcurrent: 3
`;
      await fsp.writeFile(configPath, config);

      const createOptimalChunksSpy = vi.spyOn(installer, '_createOptimalChunks');
      await installer.installFromConfig(configPath);

      const chunks = createOptimalChunksSpy.mock.results[0].value;

      // Verify that base-plugin and dependent-plugin are not in the same chunk
      const hasInvalidChunk = chunks.some(
        chunk => chunk.includes(PLUGIN_DATA[0].name) && chunk.includes(PLUGIN_DATA[1].name)
      );
      expect(hasInvalidChunk).toBe(false);
    }, 10000); // Increase timeout to 10 seconds
  });

  describe('installFromConfig', () => {
    it('should installs plugins from a configuration file', async () => {
      const config = `
plugins:
  - name: ${PLUGIN_DATA[0].name}
    source: ${PLUGIN_DATA[0].source}
`;
      await fsp.writeFile(configPath, config);

      const result = await installer.installFromConfig(configPath);
      expect(result.successful).toEqual(1);
      expect(result.failed).toEqual(0);
      const expectedFolderName = PLUGIN_DATA[0].name;
      expect(fs.existsSync(path.join(tempDir, expectedFolderName))).toBe(true);
    }, 10000);

    it('installs and extracts a requested version with the real installer', async () => {
      installMock.mockRestore();
      const sourceFolder = path.join(tempDir, 'package-bulk');
      await fsp.mkdir(sourceFolder);
      await fsp.writeFile(path.join(sourceFolder, 'main.js'), '// real plugin');
      await fsp.writeFile(
        path.join(sourceFolder, 'package.json'),
        JSON.stringify({ name: 'bulk-plugin', version: '1.0.0' })
      );
      const archivePath = path.join(tempDir, 'plugin.tar.gz');
      await tar.c({ gzip: true, cwd: tempDir, file: archivePath }, ['package-bulk']);
      const archive = await fsp.readFile(archivePath);
      const archiveURL = 'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz';
      const apiURL = 'https://artifacthub.io/api/v1/packages/headlamp/example/bulk-plugin';
      const checksum = crypto.createHash('sha256').update(archive).digest('hex');
      global.fetch = vi.fn(async url => {
        if (url === apiURL) {
          return new Response(
            JSON.stringify({
              name: 'bulk-plugin',
              version: '2.0.0',
              available_versions: [{ version: '1.0.0' }],
            }),
            { status: 200 }
          );
        }
        if (url === `${apiURL}/1.0.0`) {
          return new Response(
            JSON.stringify({
              name: 'bulk-plugin',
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
        if (url === archiveURL) return new Response(archive, { status: 200 });
        throw new Error(`Unexpected fetch: ${url}`);
      });

      await fsp.writeFile(
        configPath,
        `
plugins:
  - name: bulk-plugin
    source: https://artifacthub.io/packages/headlamp/example/bulk-plugin
    version: 1.0.0
`
      );

      const result = await installer.installFromConfig(configPath);

      expect(result.successful).toBe(1);
      expect(result.failed).toBe(0);
      expect(await fsp.readFile(path.join(tempDir, 'bulk-plugin/main.js'), 'utf8')).toBe(
        '// real plugin'
      );
      expect(global.fetch).toHaveBeenCalledWith(
        `${apiURL}/1.0.0`,
        expect.objectContaining({ redirect: 'follow' })
      );
    });

    test.each([
      {
        label: 'versioned URL without version field',
        source: 'https://artifacthub.io/packages/headlamp/example/bulk-plugin/1.0.0',
        version: undefined,
        pkgName: 'bulk-plugin',
      },
      {
        label: 'versioned URL with matching version field',
        source: 'https://artifacthub.io/packages/headlamp/example/bulk-plugin/1.0.0',
        version: '1.0.0',
        pkgName: 'bulk-plugin',
      },
      {
        label: 'query-string URL',
        source: 'https://artifacthub.io/packages/headlamp/example/bulk-plugin?modal=install',
        version: undefined,
        pkgName: 'bulk-plugin',
      },
      {
        label: 'fragment URL',
        source: 'https://artifacthub.io/packages/headlamp/example/bulk-plugin#readme',
        version: undefined,
        pkgName: 'bulk-plugin',
      },
      {
        label: 'API name differs from URL slug',
        source: 'https://artifacthub.io/packages/headlamp/example/url-slug',
        version: undefined,
        pkgName: 'bulk-plugin',
      },
    ])(
      'keeps installed bundle and removes stale plugins for $label',
      async ({ source, version, pkgName }) => {
        installMock.mockRestore();
        const pluginsDir = path.join(tempDir, 'installed');
        const staleDir = path.join(pluginsDir, 'stale-plugin');
        const sourceFolder = path.join(tempDir, 'package-src');
        await fsp.mkdir(staleDir, { recursive: true });
        await fsp.writeFile(path.join(staleDir, 'main.js'), '// stale');
        await fsp.mkdir(sourceFolder, { recursive: true });
        await fsp.writeFile(path.join(sourceFolder, 'main.js'), '// real plugin');
        await fsp.writeFile(
          path.join(sourceFolder, 'package.json'),
          JSON.stringify({ name: pkgName, version: '1.0.0' })
        );
        const archivePath = path.join(tempDir, 'plugin.tar.gz');
        await tar.c({ gzip: true, cwd: tempDir, file: archivePath }, ['package-src']);
        const archive = await fsp.readFile(archivePath);
        const archiveURL = 'https://github.com/example/plugin/releases/download/v1/plugin.tar.gz';
        const apiURL = source.replace(
          'https://artifacthub.io/packages/headlamp/',
          'https://artifacthub.io/api/v1/packages/headlamp/'
        );
        const checksum = crypto.createHash('sha256').update(archive).digest('hex');

        global.fetch = vi.fn(async url => {
          if (url === apiURL) {
            return new Response(
              JSON.stringify({
                name: pkgName,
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
          if (url === archiveURL) return new Response(archive, { status: 200 });
          throw new Error(`Unexpected fetch: ${url}`);
        });

        await fsp.writeFile(
          configPath,
          `
plugins:
  - name: ${pkgName}
    source: ${source}${version ? `\n    version: ${version}` : ''}
`
        );

        const manager = new MultiPluginManager(pluginsDir);
        const result = await manager.installFromConfig(configPath);

        expect(result).toEqual({ total: 1, failed: 0, skipped: 0, successful: 1 });
        expect(await fsp.readFile(path.join(pluginsDir, pkgName, 'main.js'), 'utf8')).toBe(
          '// real plugin'
        );
        expect(fs.existsSync(staleDir)).toBe(false);
      }
    );

    it('keeps all installed bundles in parallel mode when source URLs differ from package names', async () => {
      installMock.mockRestore();
      const pluginsDir = path.join(tempDir, 'installed-parallel');
      const staleDir = path.join(pluginsDir, 'stale-plugin');
      await fsp.mkdir(staleDir, { recursive: true });
      await fsp.writeFile(path.join(staleDir, 'main.js'), '// stale');

      const packages = [
        {
          pkgName: 'alpha-plugin',
          source: 'https://artifacthub.io/packages/headlamp/example/alpha-plugin/1.0.0',
          archiveURL: 'https://github.com/example/alpha/releases/download/v1/alpha.tar.gz',
        },
        {
          pkgName: 'beta-plugin',
          source: 'https://artifacthub.io/packages/headlamp/example/beta-slug',
          archiveURL: 'https://github.com/example/beta/releases/download/v1/beta.tar.gz',
        },
      ];

      const responses = new Map<string, () => Response>();
      for (const pkg of packages) {
        const srcDir = path.join(tempDir, `src-${pkg.pkgName}`);
        await fsp.mkdir(srcDir, { recursive: true });
        await fsp.writeFile(path.join(srcDir, 'main.js'), `// ${pkg.pkgName}`);
        await fsp.writeFile(
          path.join(srcDir, 'package.json'),
          JSON.stringify({ name: pkg.pkgName, version: '1.0.0' })
        );
        const archivePath = path.join(tempDir, `${pkg.pkgName}.tar.gz`);
        await tar.c({ gzip: true, cwd: tempDir, file: archivePath }, [`src-${pkg.pkgName}`]);
        const archive = await fsp.readFile(archivePath);
        const checksum = crypto.createHash('sha256').update(archive).digest('hex');
        const apiURL = pkg.source.replace(
          'https://artifacthub.io/packages/headlamp/',
          'https://artifacthub.io/api/v1/packages/headlamp/'
        );
        responses.set(
          apiURL,
          () =>
            new Response(
              JSON.stringify({
                name: pkg.pkgName,
                version: '1.0.0',
                repository: { name: 'example' },
                data: {
                  'headlamp/plugin/archive-url': pkg.archiveURL,
                  'headlamp/plugin/archive-checksum': checksum,
                },
              }),
              { status: 200 }
            )
        );
        responses.set(pkg.archiveURL, () => new Response(archive, { status: 200 }));
      }

      global.fetch = vi.fn(async url => {
        const responder = responses.get(String(url));
        if (!responder) throw new Error(`Unexpected fetch: ${url}`);
        return responder();
      });

      await fsp.writeFile(
        configPath,
        `
plugins:
  - name: alpha-plugin
    source: ${packages[0].source}
  - name: beta-plugin
    source: ${packages[1].source}
installOptions:
  parallel: true
  maxConcurrent: 2
`
      );

      const manager = new MultiPluginManager(pluginsDir);
      const result = await manager.installFromConfig(configPath);

      expect(result).toEqual({ total: 2, failed: 0, skipped: 0, successful: 2 });
      expect(await fsp.readFile(path.join(pluginsDir, 'alpha-plugin/main.js'), 'utf8')).toBe(
        '// alpha-plugin'
      );
      expect(await fsp.readFile(path.join(pluginsDir, 'beta-plugin/main.js'), 'utf8')).toBe(
        '// beta-plugin'
      );
      expect(fs.existsSync(staleDir)).toBe(false);
    });

    it('skips cleanup when an installation fails so existing plugins are preserved', async () => {
      const pluginsDir = path.join(tempDir, 'installed-partial');
      const existingDir = path.join(pluginsDir, 'existing-plugin');
      await fsp.mkdir(existingDir, { recursive: true });
      await fsp.writeFile(path.join(existingDir, 'main.js'), '// existing');

      await fsp.writeFile(
        configPath,
        `
plugins:
  - name: valid-plugin
    source: https://artifacthub.io/packages/headlamp/example/valid-plugin
  - name: invalid-plugin
    source: https://artifacthub.io/packages/headlamp/example/invalid-plugin
`
      );

      const manager = new MultiPluginManager(pluginsDir);
      const result = await manager.installFromConfig(configPath);

      expect(result).toEqual({ total: 2, failed: 1, skipped: 0, successful: 1 });
      expect(fs.existsSync(existingDir)).toBe(true);
      expect(fs.existsSync(path.join(pluginsDir, 'valid-plugin'))).toBe(true);
    });

    it('should handle missing configuration file', async () => {
      await expect(installer.installFromConfig('/nonexistent/config.yaml')).rejects.toThrow(
        'Configuration file not found'
      );
    });

    it('should handle invalid source URLs', async () => {
      const config = `
plugins:
  - name: test-plugin
    source: invalid-url
`;
      await fsp.writeFile(configPath, config);
      await expect(installer.installFromConfig(configPath)).rejects.toThrow(
        'Configuration validation failed'
      );
    });
  });

  describe('installPlugin', () => {
    it('should handle plugin installation errors', async () => {
      const plugin = {
        name: 'test-plugin',
        source: 'https://example.com/nonexistent.tar.gz',
      };

      await expect(installer.installPlugin(plugin)).rejects.toThrow();
    });
  });

  describe('error handling', () => {
    it('should handle YAML parsing errors', async () => {
      const invalidYaml = `
plugins:
  - name: test-plugin
    source: [invalid yaml
`;
      await fsp.writeFile(configPath, invalidYaml);

      await expect(installer.installFromConfig(configPath)).rejects.toThrow();
    });

    it('should handle file system errors', async () => {
      const plugin = {
        name: 'test-plugin',
        source: 'https://example.com/plugin.tar.gz',
      };

      // Make plugins directory read-only
      await fsp.chmod(tempDir, 0o444);

      await expect(installer.installPlugin(plugin)).rejects.toThrow();
    });
  });

  it('rejects non-string settingsName aliases', async () => {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        plugins: [
          {
            name: PLUGIN_DATA[1].name,
            source: PLUGIN_DATA[1].source,
            settingsName: 42,
          },
        ],
      })
    );

    await expect(installer.validateConfig(configPath)).rejects.toThrow(
      'Configuration validation failed'
    );
  });

  it('accepts object settings with package-name aliases at the type boundary', async () => {
    const value = {
      plugins: [
        {
          name: PLUGIN_DATA[1].name,
          source: PLUGIN_DATA[1].source,
          settingsName: '@example/plugin',
          settings: { endpoint: 'https://example.com' },
        },
      ],
    };
    fs.writeFileSync(configPath, JSON.stringify(value));
    await expect(installer.validateConfig(configPath)).resolves.toEqual(value);
  });
});
