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


import type MultiPluginManagerType from './multi-plugin-management';
import type { PluginConfig } from './multi-plugin-management';

export {};

const fs = require('fs');
const os = require('os');
const path = require('path');
const MultiPluginManager: typeof MultiPluginManagerType =
  require('../dist/src/multi-plugin-management').default;
let directory;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pluginctl-order-'));
});
afterEach(() => {
  testRunner.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});
function setup(
  plugins: Array<Pick<PluginConfig, 'name' | 'dependencies'>>,
  parallel: boolean,
  maxConcurrent = 2
) {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      plugins: plugins.map(plugin => ({
        ...plugin,
        source: `https://artifacthub.io/packages/headlamp/example/${plugin.name}`,
      })),
      installOptions: { parallel, maxConcurrent },
    })
  );
  const manager = new MultiPluginManager(directory);
  const cleanupOwner = manager as unknown as {
    _cleanupUnusedPlugins(plugins: Set<string>): void;
  };
  const cleanup = testRunner.spyOn(cleanupOwner, '_cleanupUnusedPlugins').mockImplementation(() => {});
  return { manager, config, cleanup };
}
for (const parallel of [false, true]) {
  describe(parallel ? 'parallel dependencies' : 'sequential dependencies', () => {
    test('installs reversed dependency chains only after prerequisites finish', async () => {
      const { manager, config } = setup(
        [
          { name: 'leaf', dependencies: ['middle'] },
          { name: 'middle', dependencies: ['base'] },
          { name: 'base' },
        ],
        parallel
      );
      const finished = new Set<string>();
      const order: string[] = [];
      testRunner.spyOn(manager, 'installPlugin').mockImplementation(async plugin => {
        for (const dependency of plugin.dependencies || [])
          expect(finished.has(dependency)).toBe(true);
        await Promise.resolve();
        finished.add(plugin.name);
        order.push(plugin.name);
      });
      expect(await manager.installFromConfig(config)).toEqual({
        total: 3,
        successful: 3,
        failed: 0,
        skipped: 0,
      });
      expect(order).toEqual(['base', 'middle', 'leaf']);
    });
    test('rejects missing dependencies before installs or cleanup', async () => {
      const { manager, config, cleanup } = setup(
        [{ name: 'dependent', dependencies: ['missing'] }],
        parallel
      );
      const install = testRunner.spyOn(manager, 'installPlugin').mockResolvedValue();
      await expect(manager.installFromConfig(config)).rejects.toThrow(/missing/i);
      expect(install).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
    });
    test('rejects cycles before installation', async () => {
      const { manager, config } = setup(
        [
          { name: 'first', dependencies: ['second'] },
          { name: 'second', dependencies: ['first'] },
        ],
        parallel
      );
      const install = testRunner.spyOn(manager, 'installPlugin').mockResolvedValue();
      await expect(manager.installFromConfig(config)).rejects.toThrow(/Circular dependencies/);
      expect(install).not.toHaveBeenCalled();
    });
    test('skips transitive dependents after failure but installs independent plugins', async () => {
      const { manager, config } = setup(
        [
          { name: 'leaf', dependencies: ['middle'] },
          { name: 'middle', dependencies: ['base'] },
          { name: 'base' },
          { name: 'independent' },
        ],
        parallel
      );
      const called: string[] = [];
      testRunner.spyOn(manager, 'installPlugin').mockImplementation(async plugin => {
        called.push(plugin.name);
        if (plugin.name === 'base') throw new Error('Fixture install failure');
      });
      expect(await manager.installFromConfig(config)).toEqual({
        total: 4,
        failed: 1,
        skipped: 2,
        successful: 1,
      });
      expect(called.sort()).toEqual(['base', 'independent']);
    });
    test('accepts an empty configuration', async () => {
      const { manager, config } = setup([], parallel);
      expect(await manager.installFromConfig(config)).toEqual({
        total: 0,
        failed: 0,
        skipped: 0,
        successful: 0,
      });
    });
  });
}

test('independent installs overlap without exceeding maxConcurrent', async () => {
  const { manager, config } = setup(
    ['first', 'second', 'third'].map(name => ({ name })),
    true,
    2
  );
  let active = 0;
  let peak = 0;
  let release = () => {};
  const barrier = new Promise<void>(resolve => {
    release = resolve;
  });
  const install = testRunner.spyOn(manager, 'installPlugin').mockImplementation(async () => {
    active++;
    peak = Math.max(peak, active);
    if (active === 2) release();
    await barrier;
    active--;
  });
  expect(await manager.installFromConfig(config)).toEqual({
    total: 3,
    successful: 3,
    failed: 0,
    skipped: 0,
  });
  expect(peak).toBe(2);
  expect(install).toHaveBeenCalledTimes(3);
});

test('serializes overlapping configurations for one inventory', async () => {
  const first = setup([{ name: 'first' }], false);
  const second = setup([{ name: 'second' }], false);
  let releaseFirst = () => {};
  const firstHeld = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  let firstReached = () => {};
  const reachedFirst = new Promise<void>(resolve => {
    firstReached = resolve;
  });
  testRunner.spyOn(first.manager, 'installPlugin').mockImplementation(async () => {
    firstReached();
    await firstHeld;
  });
  const secondInstall = testRunner.spyOn(second.manager, 'installPlugin').mockResolvedValue();

  const firstRun = first.manager.installFromConfig(first.config);
  await reachedFirst;
  const secondRun = second.manager.installFromConfig(second.config);
  await Promise.resolve();
  expect(secondInstall).not.toHaveBeenCalled();
  releaseFirst();
  await Promise.all([firstRun, secondRun]);
  expect(secondInstall).toHaveBeenCalledTimes(1);
});

test('rejects a configuration run cancelled before lock acquisition', async () => {
  const controller = new AbortController();
  controller.abort();
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const manager = new MultiPluginManager(directory, '', null, controller.signal);

  await expect(manager.installFromConfig(config)).rejects.toMatchObject({
    name: 'AbortError',
    message: 'Installation cancelled',
  });
});

test('rejects a queued configuration run without waiting for the active run', async () => {
  const first = setup([{ name: 'first' }], false);
  let releaseFirst = () => {};
  const firstHeld = new Promise<void>(resolve => {
    releaseFirst = resolve;
  });
  let reachedFirst = () => {};
  const firstStarted = new Promise<void>(resolve => {
    reachedFirst = resolve;
  });
  testRunner.spyOn(first.manager, 'installPlugin').mockImplementation(async () => {
    reachedFirst();
    await firstHeld;
  });
  const firstRun = first.manager.installFromConfig(first.config);
  await firstStarted;

  const controller = new AbortController();
  const second = new MultiPluginManager(directory, '', null, controller.signal);
  const secondRun = second.installFromConfig(first.config);
  controller.abort();
  await expect(secondRun).rejects.toMatchObject({ name: 'AbortError' });
  releaseFirst();
  await firstRun;
});

test('falls back to the resolved inventory key after a canonicalization error', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  testRunner.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
  });
  const manager = new MultiPluginManager(directory);

  await expect(manager.installFromConfig(config)).resolves.toMatchObject({
    failed: 0,
  });
});

test('falls back for non-objects and handles a missing canonical root', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const canonical = testRunner.spyOn(fs.realpathSync, 'native');
  canonical.mockImplementationOnce(() => {
    throw 'missing';
  });
  await new MultiPluginManager(directory).installFromConfig(config);

  canonical.mockImplementation(() => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  });
  await new MultiPluginManager(directory).installFromConfig(config);
});

test('emits config progress and accepts omitted install options', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const progress = testRunner.fn();
  const manager = new MultiPluginManager(directory, '', progress);

  await manager.installFromConfig(config);

  expect(progress).toHaveBeenCalledWith({
    message: `Installing plugins from config: ${config}`,
  });
});

test('wraps progress for a configured bulk manager', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      plugins: [
        { name: 'example', source: 'https://artifacthub.io/packages/headlamp/example/example' },
      ],
    })
  );
  const progress = testRunner.fn();
  const manager = new MultiPluginManager(directory, '1.2.3', progress);
  testRunner.spyOn(manager, 'installPlugin').mockImplementation(async (_plugin, report) => {
    report!({ message: 'Installed fixture' });
  });

  await manager.installFromConfig(config);

  expect(progress).toHaveBeenCalledWith(
    expect.objectContaining({ plugin: 'example', current: 1, total: 1, percentage: 100 })
  );
});

test('passes explicit plugin versions and Headlamp versions to the package installer', async () => {
  const PluginManager = require('../dist/src/plugin-management').PluginManager;
  const install = testRunner.spyOn(PluginManager, 'install').mockResolvedValue(undefined);
  const manager = new MultiPluginManager(directory, '1.2.3');

  await manager.installPlugin({
    name: 'example',
    version: '4.5.6',
    source: 'https://artifacthub.io/packages/headlamp/example/example',
  });

  expect(install).toHaveBeenCalledWith(
    'https://artifacthub.io/packages/headlamp/example/example',
    directory,
    '1.2.3',
    expect.any(Function),
    null,
    '4.5.6'
  );
});

test('supports an omitted inventory without cleaning a default directory', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const manager = new MultiPluginManager();

  await expect(manager.installFromConfig(config)).resolves.toMatchObject({ failed: 0 });
});

test('stops a configuration after cancellation during validation', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(config, JSON.stringify({ plugins: [] }));
  const controller = new AbortController();
  const manager = new MultiPluginManager(directory, '', null, controller.signal);
  const internals = manager as unknown as {
    validateConfig(path: string): Promise<{ plugins: []; installOptions?: object }>;
  };
  testRunner.spyOn(internals, 'validateConfig').mockImplementation(async () => {
    controller.abort();
    return { plugins: [] };
  });

  await expect(manager.installFromConfig(config)).rejects.toThrow('Installation cancelled');
});

test('stops a parallel configuration before an aborted chunk starts', async () => {
  const config = path.join(directory, 'plugins.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      plugins: [
        { name: 'example', source: 'https://artifacthub.io/packages/headlamp/example/example' },
      ],
      installOptions: { parallel: true },
    })
  );
  const controller = new AbortController();
  const manager = new MultiPluginManager(directory, '', null, controller.signal);
  const internals = manager as unknown as {
    _createOptimalChunks(graph: Map<string, string[]>, maxConcurrent: number): string[][];
  };
  const chunks = testRunner.spyOn(internals, '_createOptimalChunks').mockImplementation(() => {
    controller.abort();
    return [['example']];
  });

  await expect(manager.installFromConfig(config)).rejects.toThrow('Installation cancelled');
  expect(chunks).toHaveBeenCalled();
});

test('siblings sharing a prerequisite can run in the same batch', () => {
  const manager = new MultiPluginManager();
  const internals = manager as unknown as {
    _createDependencyGraph(plugins: PluginConfig[]): Map<string, string[]>;
    _createOptimalChunks(graph: Map<string, string[]>, maxConcurrent: number): string[][];
  };
  const graph = internals._createDependencyGraph([
    { name: 'leaf', dependencies: ['left', 'right'], source: 'leaf' },
    { name: 'left', dependencies: ['base'], source: 'left' },
    { name: 'right', dependencies: ['base'], source: 'right' },
    { name: 'base', source: 'base' },
  ]);
  expect(internals._createOptimalChunks(graph, 2)).toEqual([['base'], ['left', 'right'], ['leaf']]);
});

test('scheduler fails instead of looping when no plugin is ready', () => {
  const manager = new MultiPluginManager();
  const internals = manager as unknown as {
    _createOptimalChunks(graph: Map<string, string[]>, maxConcurrent: number): string[][];
  };
  expect(() =>
    internals._createOptimalChunks(
      new Map([
        ['first', ['second']],
        ['second', ['first']],
      ]),
      2
    )
  ).toThrow(/unresolved dependencies/);
});
