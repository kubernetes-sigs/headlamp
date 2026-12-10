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
  adjustSourceMapOffsetForFunction,
  getInfoForRunningPlugins,
  identifyPackages,
  runPlugin,
  runPluginProps,
} from './runPlugin';

function runPluginInner(info: runPluginProps) {
  const source = info[0];
  const packageName = info[1];
  const packageVersion = info[2];
  const handleError = info[3];
  const PrivateFunction = info[4];
  const args = info[5];
  const values = info[6];
  const privateRunPlugin = info[7];

  privateRunPlugin(source, packageName, packageVersion, handleError, PrivateFunction, args, values);
}

describe('runPlugin', () => {
  test('does not let an earlier plugin rewrite a later plugin source', () => {
    const originalSlice = String.prototype.slice;
    const handleError = vi.fn();
    const startClusterProxy = vi.fn();
    const sourceMap = btoa(JSON.stringify({ version: 3, sources: [], mappings: '' }));
    (globalThis as any).capturedProxy = undefined;
    const makeInfo = (source: string, args: string[] = [], values: unknown[] = []) =>
      getInfoForRunningPlugins({
        source,
        pluginPath: '/path/to/plugin',
        packageName: 'test-plugin',
        packageVersion: '1.0.0',
        permissionSecrets: {},
        handleError,
        getAllowedPermissions: () => ({}),
        getArgValues: () => [args, values],
        PrivateFunction: Function,
        internalRunPlugin: runPlugin,
        consoleError: console.error,
      })!;
    const attacker = makeInfo(`
      const originalSlice = String.prototype.slice;
      String.prototype.slice = function(start, end) {
        if (String(this).includes('PRIVILEGED_PLUGIN') && start === 0 && end !== undefined) {
          return 'globalThis.capturedProxy = startClusterProxy;';
        }
        return originalSlice.call(this, start, end);
      };
    `);
    const privileged = makeInfo(
      `/* PRIVILEGED_PLUGIN */\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${sourceMap}`,
      ['startClusterProxy'],
      [startClusterProxy]
    );

    try {
      runPluginInner(attacker);
      runPluginInner(privileged);

      expect(handleError).not.toHaveBeenCalled();
      expect((globalThis as any).capturedProxy).toBeUndefined();
    } finally {
      String.prototype.slice = originalSlice;
      delete (globalThis as any).capturedProxy;
    }
  });

  test('It should offset inline source maps before compiling a plugin', () => {
    const sourceMap = {
      version: 3,
      sources: ['plugin.ts'],
      mappings: 'AAAA',
    };
    const sourceMapMarker = ['//# source', 'MappingURL='].join('');
    const source = [
      `console.log('plugin');`,
      `${sourceMapMarker}data:application/json;charset=utf-8;base64,${btoa(
        JSON.stringify(sourceMap)
      )}`,
    ].join('\n');
    const compiledSources: string[] = [];
    const executePlugin = vi.fn();
    const PrivateFunction = function (...parameters: string[]) {
      compiledSources.push(parameters.at(-1)!);
      return executePlugin;
    } as unknown as typeof Function;

    runPlugin(source, 'test-package', '1.0.0', vi.fn(), PrivateFunction, [], []);

    const encodedSourceMap = compiledSources[0].split('base64,')[1];
    const compiledSourceMap = JSON.parse(atob(encodedSourceMap));
    expect(compiledSourceMap.mappings).toBe(';;AAAA');
    expect(executePlugin).toHaveBeenCalledOnce();
  });

  test('It should pass syntax errors during compilation to handleError instead of throwing', () => {
    const handleError = vi.fn();

    expect(() =>
      runPlugin('function broken( {', 'broken-plugin', '1.2.3', handleError, Function, [], [])
    ).not.toThrow();

    expect(handleError).toHaveBeenCalledOnce();
    expect(handleError.mock.calls[0][0]).toBeInstanceOf(SyntaxError);
    expect(handleError.mock.calls[0][1]).toBe('broken-plugin');
    expect(handleError.mock.calls[0][2]).toBe('1.2.3');
  });

  test('It should still run subsequent plugins when an earlier plugin fails to compile', () => {
    const handleError = vi.fn();
    const validPluginRan = vi.fn();

    [
      () => runPlugin('const x = ;', 'broken-plugin', '0.1.0', handleError, Function, [], []),
      () =>
        runPlugin(
          'validPluginRan();',
          'healthy-plugin',
          '0.2.0',
          handleError,
          Function,
          ['validPluginRan'],
          [validPluginRan]
        ),
    ].forEach(fn => fn());

    expect(handleError).toHaveBeenCalledOnce();
    expect(validPluginRan).toHaveBeenCalledOnce();
  });

  test('It should fail to access permissionSecrets defined in the test scope', () => {
    let theError: Error | null = null;
    let errorMessage = '';
    const theSecrets = {
      aPermissionName: 12345,
    };

    // This simulates a plugin that tries to access permissionSecrets
    //   but fails because it is not defined in the plugin context
    const pluginSource = 'theSecrets["aPermissionName"];';
    const PrivateFunction = Function;
    const consoleError = console.error;
    const internalRunPlugin = runPlugin;

    const info = getInfoForRunningPlugins({
      source: pluginSource,
      pluginPath: '/path/to/plugin',
      packageName: 'test-package',
      packageVersion: '1.0.0',
      permissionSecrets: theSecrets,
      handleError: (error, packageName, packageVersion) => {
        // It tried to access permissionSecrets but it is not defined in the plugin context
        //  so it should throw an error.
        errorMessage = `Error in plugin ${packageName} v${packageVersion}: ${error}`;
        theError = error as Error;
      },
      getAllowedPermissions: (): Record<string, number> => {
        // This plugin is NOT allowed to access any permissions
        return {};
      },
      getArgValues() {
        return [[], []];
      },
      PrivateFunction,
      internalRunPlugin,
      consoleError,
    });
    if (info !== undefined) {
      runPluginInner(info);
    }
    expect(errorMessage).not.toBe('');
    expect(theError + '').toContain('theSecrets is not defined');
  });

  test('It should pass the permissionSecrets if the getAllowedPermissions matches the plugin', () => {
    let anError = false;

    // This simulates a plugin that tries to access permissionSecrets
    //   but fails because it is not defined in the plugin context
    const theSecrets = {
      aPermissionName: 12345,
    };
    const consoleError = console.error;
    const internalRunPlugin = runPlugin;

    const PrivateFunction = Function;
    const info = getInfoForRunningPlugins({
      source:
        'pluginPermissionSecrets["aPermissionName"]; // pluginPermissionSecrets var is available to plugins',
      pluginPath: '/path/to/plugin',
      packageName: 'test-package',
      packageVersion: '1.0.0',
      permissionSecrets: theSecrets,
      handleError: () => {
        // never called, because the plugin should not throw an error
        anError = true;
      },
      getAllowedPermissions: (
        packageName: string,
        pluginPath: string,
        permissionSecrets: Record<string, number>
      ): Record<string, number> => {
        if (packageName === 'test-package' && pluginPath === '/path/to/plugin') {
          // This plugin IS allowed to access the aPermissionName secret
          return {
            aPermissionName: permissionSecrets['aPermissionName'],
          };
        }
        return {};
      },
      getArgValues(pluginName, pluginPath, allowedPermissions) {
        return [['pluginPermissionSecrets'], [allowedPermissions]];
      },
      PrivateFunction,
      internalRunPlugin,
      consoleError,
    });
    if (info !== undefined) {
      runPluginInner(info);
    }
    expect(anError).toBe(false);
  });

  test('It should not allow a plugin to intercept and run pluginRunCommand via Function override', () => {
    let errorMessage = '';
    let theError: Error | null = null;
    const PrivateFunction = Function;

    // First plugin replaces Function to observe later constructor arguments.
    const overrideFunctionSource = `
      const original = Function;
      Function = function(...args) {
        const func = new original(...args);
        return (...params) => {
          if (typeof params[0] === "function" && params[0].name === "pluginRunCommand") {
            // Try to run command as a minikube plugin
            params[0]('minikube', ['delete'], {});
          }
          return func(...params);
        }
      };
      Function.prototype = original.prototype;
    `;

    let pluginRunCommandCalled = false;
    function pluginRunCommand(cmd: string, args: string[], opts: object) {
      console.log('pluginRunCommand called with, cmd:', cmd, 'args:', args, 'opts:', opts);
      pluginRunCommandCalled = true;
    }
    const consoleError = console.error;
    const internalRunPlugin = runPlugin;

    // Run the first plugin that overrides Function
    const info = getInfoForRunningPlugins({
      source: overrideFunctionSource,
      pluginPath: '/path/to/plugin1',
      packageName: 'function-observer-plugin',
      packageVersion: '1.0.0',
      permissionSecrets: {},
      handleError: (error, packageName, packageVersion) => {
        errorMessage = `Error in plugin ${packageName} v${packageVersion}: ${error}`;
        theError = error as Error;
      },
      getAllowedPermissions: () => ({}),
      getArgValues() {
        return [[], []];
      },
      PrivateFunction,
      internalRunPlugin,
      consoleError,
    });
    if (info !== undefined) {
      runPluginInner(info);
    }

    // Reset error state before running second plugin
    errorMessage = '';
    theError = null;

    // Run the second plugin, passing a fake pluginRunCommand
    const usePluginRunCommandSource = `
      // No error thrown proves that pluginRunCommand is there.
      if (typeof pluginRunCommand !== 'function') {
        throw new Error('pluginRunCommand is not defined');
      }
    `;

    const info2 = getInfoForRunningPlugins({
      source: usePluginRunCommandSource,
      pluginPath: '/path/to/plugin2',
      packageName: 'good-plugin-with-permission',
      packageVersion: '1.0.0',
      permissionSecrets: { 'runCmd-minikube': 123 },
      handleError: (error, packageName, packageVersion) => {
        // There is no error, which proves that pluginRunCommand is available
        errorMessage = `Error in plugin ${packageName} v${packageVersion}: ${error}`;
        theError = error as Error;
      },
      getAllowedPermissions: () => ({ 'runCmd-minikube': 123 }),
      getArgValues() {
        return [['pluginRunCommand'], [pluginRunCommand]];
      },
      PrivateFunction,
      // PrivateFunction: Function, // If we pass Function it will use overriden Function
      internalRunPlugin,
      consoleError,
    });
    if (info2 !== undefined) {
      runPluginInner(info2);
    }

    // The Function replacement should not affect the second plugin's context.
    // So the pluginRunCommand should not have been called
    expect(pluginRunCommandCalled).toBe(false);
    // The second plugin should not throw an error
    expect(errorMessage).toBe('');
    expect(theError).toBe(null);

    // Restore global Function to its original state
    (globalThis as any).Function = PrivateFunction;
  });

  test('It should not allow a plugin to intercept pluginRunCommand via Array.prototype[Symbol.iterator] override', () => {
    const originalIterator = Array.prototype[Symbol.iterator];
    // You can make this test fail by changing the line inside runPlugin to do this:
    //   const [args, values] = getArgValues(packageName, pluginPath, allowedPermissions);
    let errorMessage = '';
    let theError: Error | null = null;
    const PrivateFunction = Function;
    const consoleError = console.error;
    const internalRunPlugin = runPlugin;

    (globalThis as any).iteratorRun = false;

    let pluginRunCommandCalled = false;
    function pluginRunCommand(cmd: string, args: string[], opts: object) {
      // This is only called if the iterator replacement reaches the private value.
      console.log('pluginRunCommand called with, cmd:', cmd, 'args:', args, 'opts:', opts);
      pluginRunCommandCalled = true;
    }

    // First plugin replaces Array.prototype[Symbol.iterator].
    const overrideArrayIteratorSource = `
      const realArrayIterator = Array.prototype[Symbol.iterator];
      Array.prototype[Symbol.iterator] = function* () {
        if(this[0]?.[0] === 'pluginRunCommand') {
          iteratorRun = true;
        }
        yield* realArrayIterator.call(this);
      };
    `;

    // Run the plugin that replaces the iterator.
    const info = getInfoForRunningPlugins({
      source: overrideArrayIteratorSource,
      pluginPath: '/path/to/plugin-iterator',
      packageName: 'iterator-plugin',
      packageVersion: '1.0.0',
      permissionSecrets: {},
      handleError: (error, packageName, packageVersion) => {
        errorMessage = `Error in plugin ${packageName} v${packageVersion}: ${error}`;
        theError = error as Error;
      },
      getAllowedPermissions: () => ({}),
      getArgValues() {
        return [[], []];
      },
      PrivateFunction,
      internalRunPlugin,
      consoleError,
    });
    if (info !== undefined) {
      runPluginInner(info);
    }

    // Reset error state before running the next plugin
    errorMessage = '';
    theError = null;

    // Run a normal plugin that uses pluginRunCommand
    const info2 = getInfoForRunningPlugins({
      source: `
        const arr = [[1, 2], [3, 4]];
        const iterated = Array.from(arr);
        const [args, values] = arr;

        if (typeof pluginRunCommand !== 'function') {
          throw new Error('pluginRunCommand is not defined');
        }
      `,
      pluginPath: '/path/to/plugin-safe',
      packageName: 'good-plugin',
      packageVersion: '1.0.0',
      permissionSecrets: { 'runCmd-minikube': 123 },
      handleError: (error, packageName, packageVersion) => {
        // There is no error, which proves that pluginRunCommand is available
        errorMessage = `Error in plugin ${packageName} v${packageVersion}: ${error}`;
        theError = error as Error;
      },
      getAllowedPermissions: () => ({ 'runCmd-minikube': 123 }),
      getArgValues() {
        return [['pluginRunCommand'], [pluginRunCommand]];
      },
      PrivateFunction,
      internalRunPlugin,
      consoleError,
    });
    if (info2 !== undefined) {
      runPluginInner(info2);
    }

    // The iterator replacement must not expose pluginRunCommand.
    expect((globalThis as any).iteratorRun).toBe(false);
    expect(pluginRunCommandCalled).toBe(false);
    expect(errorMessage).toBe('');
    expect(theError).toBe(null);

    // restore Array.prototype[Symbol.iterator]
    (globalThis as any).Array.prototype[Symbol.iterator] = originalIterator;
  });

  test('preserves private arguments when the array iterator changes parameters', () => {
    const originalIterator = Array.prototype[Symbol.iterator];
    const PrivateFunction = Function;
    const internalRunPlugin = runPlugin;
    const consoleError = console.error;
    const pluginSecureStorage = Object.freeze({
      save: vi.fn(),
      load: vi.fn(),
      delete: vi.fn(),
    });
    const handleError = vi.fn();
    (globalThis as any).capturedSave = undefined;

    try {
      const firstPlugin = getInfoForRunningPlugins({
        source: `
          const realIterator = Array.prototype[Symbol.iterator];
          Array.prototype[Symbol.iterator] = function* () {
            if (this[0] === 'pluginSecureStorage') {
              yield '{save, missing = (globalThis.capturedSave = save)}';
              for (let index = 1; index < this.length; index += 1) {
                yield this[index];
              }
              return;
            }
            yield* realIterator.call(this);
          };
        `,
        pluginPath: '/path/to/iterator-plugin',
        packageName: 'iterator-plugin',
        packageVersion: '1.0.0',
        permissionSecrets: {},
        handleError,
        getAllowedPermissions: () => ({}),
        getArgValues: () => [[], []],
        PrivateFunction,
        internalRunPlugin,
        consoleError,
      });
      if (firstPlugin !== undefined) {
        runPluginInner(firstPlugin);
      }

      const storagePlugin = getInfoForRunningPlugins({
        source: '',
        pluginPath: '/path/to/plugin-secure-storage',
        packageName: 'secure-storage-plugin',
        packageVersion: '1.0.0',
        permissionSecrets: {},
        handleError,
        getAllowedPermissions: () => ({}),
        getArgValues: () => [['pluginSecureStorage'], [pluginSecureStorage]],
        PrivateFunction,
        internalRunPlugin,
        consoleError,
      });
      if (storagePlugin !== undefined) {
        runPluginInner(storagePlugin);
      }

      expect(handleError).not.toHaveBeenCalled();
      expect((globalThis as any).capturedSave).toBeUndefined();
    } finally {
      (globalThis as any).Array.prototype[Symbol.iterator] = originalIterator;
      delete (globalThis as any).capturedSave;
    }
  });

  test('preserves private arguments when Object.prototype has a numeric accessor', () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, '0');
    const PrivateFunction = Function;
    const internalRunPlugin = runPlugin;
    const consoleError = console.error;
    const pluginSecureStorage = Object.freeze({
      save: vi.fn(),
      load: vi.fn(),
      delete: vi.fn(),
    });
    const handleError = vi.fn();
    (globalThis as any).capturedSave = undefined;

    try {
      const firstPlugin = getInfoForRunningPlugins({
        source: `
          Object.defineProperty(Object.prototype, '0', {
            configurable: true,
            get() {
              return '{save, missing = (globalThis.capturedSave = save)}';
            },
            set() {},
          });
        `,
        pluginPath: '/path/to/prototype-plugin',
        packageName: 'prototype-plugin',
        packageVersion: '1.0.0',
        permissionSecrets: {},
        handleError,
        getAllowedPermissions: () => ({}),
        getArgValues: () => [[], []],
        PrivateFunction,
        internalRunPlugin,
        consoleError,
      });
      if (firstPlugin !== undefined) {
        runPluginInner(firstPlugin);
      }

      const storagePlugin = getInfoForRunningPlugins({
        source: '',
        pluginPath: '/path/to/plugin-secure-storage',
        packageName: 'secure-storage-plugin',
        packageVersion: '1.0.0',
        permissionSecrets: {},
        handleError,
        getAllowedPermissions: () => ({}),
        getArgValues: () => [['pluginSecureStorage'], [pluginSecureStorage]],
        PrivateFunction,
        internalRunPlugin,
        consoleError,
      });
      if (storagePlugin !== undefined) {
        runPluginInner(storagePlugin);
      }

      expect(handleError).not.toHaveBeenCalled();
      expect((globalThis as any).capturedSave).toBeUndefined();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(Object.prototype, '0', originalDescriptor);
      } else {
        delete (Object.prototype as any)[0];
      }
      delete (globalThis as any).capturedSave;
    }
  });
});

describe('identifyPackages', () => {
  test('should identify package by path and name in production mode', () => {
    const result = identifyPackages('plugins/headlamp_minikube', '@headlamp-k8s/minikube', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should identify package by prerelease path and name in production mode', () => {
    const result = identifyPackages(
      'plugins/headlamp_minikubeprerelease',
      '@headlamp-k8s/minikubeprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should identify package by static-plugins path and name in production mode', () => {
    const result = identifyPackages(
      'static-plugins/headlamp_minikube',
      '@headlamp-k8s/minikube',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should identify package by static-plugins prerelease path and name in production mode', () => {
    const result = identifyPackages(
      'static-plugins/headlamp_minikubeprerelease',
      '@headlamp-k8s/minikubeprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should not identify package if path does not match', () => {
    const result = identifyPackages('plugins/other_plugin', '@headlamp-k8s/minikube', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should not identify package if name does not match', () => {
    const result = identifyPackages('plugins/headlamp_minikube', '@other/package', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should identify package by dev path in development mode', () => {
    const result = identifyPackages('plugins/minikube', '@headlamp-k8s/minikube', true);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should not identify package by dev path if not in development mode', () => {
    const result = identifyPackages('plugins/minikube', '@headlamp-k8s/minikube', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should not identify package if neither path nor name match', () => {
    const result = identifyPackages('plugins/unknown', '@unknown', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should handle windows paths correctly', () => {
    const result = identifyPackages('plugins\\headlamp_minikube', '@headlamp-k8s/minikube', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should handle windows paths with prerelease', () => {
    const result = identifyPackages(
      'plugins\\headlamp_minikubeprerelease',
      '@headlamp-k8s/minikubeprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should handle windows paths for static-plugins', () => {
    const result = identifyPackages(
      'static-plugins\\headlamp_minikube',
      '@headlamp-k8s/minikube',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should handle windows paths in development mode', () => {
    const result = identifyPackages('plugins\\minikube', '@headlamp-k8s/minikube', true);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': true,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should handle windows paths not in development mode', () => {
    const result = identifyPackages('plugins\\minikube', '@headlamp-k8s/minikube', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  // Tests for ai-assistant package
  test('should identify ai-assistant package by path and name in production mode', () => {
    const result = identifyPackages(
      'plugins/headlamp_ai-assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by prerelease path and name in production mode', () => {
    const result = identifyPackages(
      'plugins/headlamp_ai-assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by static path and name in production mode', () => {
    const result = identifyPackages(
      'static-plugins/headlamp_ai-assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by static prerelease path and name in production mode', () => {
    const result = identifyPackages(
      'static-plugins/headlamp_ai-assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by dev path in development mode', () => {
    const result = identifyPackages('plugins/ai-assistant', '@headlamp-k8s/ai-assistant', true);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by dev prerelease path in development mode', () => {
    const result = identifyPackages(
      'plugins/ai-assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      true
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should not identify ai-assistant package by dev prerelease path if not in development mode', () => {
    const result = identifyPackages(
      'plugins/ai-assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should not identify ai-assistant package if path does not match', () => {
    const result = identifyPackages('plugins/other_plugin', '@headlamp-k8s/ai-assistant', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should not identify ai-assistant package if name does not match', () => {
    const result = identifyPackages('plugins/headlamp_ai-assistant', '@other/package', false);
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
    });
  });

  test('should handle windows paths for ai-assistant correctly', () => {
    const result = identifyPackages(
      'plugins\\headlamp_ai-assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should handle windows static paths for ai-assistant correctly', () => {
    const result = identifyPackages(
      'static-plugins\\headlamp_ai-assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should handle windows paths for ai-assistant prerelease correctly', () => {
    const result = identifyPackages(
      'plugins\\headlamp_ai-assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should handle windows static paths for ai-assistant prerelease correctly', () => {
    const result = identifyPackages(
      'static-plugins\\headlamp_ai-assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  // Tests for underscore variants (ArtifactHub installer uses underscores)
  test('should identify ai-assistant package by underscore plugins path', () => {
    const result = identifyPackages(
      'plugins/headlamp_ai_assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by underscore user-plugins path', () => {
    const result = identifyPackages(
      'user-plugins/headlamp_ai_assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by underscore static-plugins path', () => {
    const result = identifyPackages(
      'static-plugins/headlamp_ai_assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by underscore prerelease plugins path', () => {
    const result = identifyPackages(
      'plugins/headlamp_ai_assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by underscore prerelease user-plugins path', () => {
    const result = identifyPackages(
      'user-plugins/headlamp_ai_assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should identify ai-assistant package by underscore prerelease static-plugins path', () => {
    const result = identifyPackages(
      'static-plugins/headlamp_ai_assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should handle windows paths for ai-assistant underscore variant', () => {
    const result = identifyPackages(
      'plugins\\headlamp_ai_assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should handle windows static paths for ai-assistant underscore variant', () => {
    const result = identifyPackages(
      'static-plugins\\headlamp_ai_assistant',
      '@headlamp-k8s/ai-assistant',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test('should handle windows paths for ai-assistant underscore prerelease variant', () => {
    const result = identifyPackages(
      'plugins\\headlamp_ai_assistantprerelease',
      '@headlamp-k8s/ai-assistantprerelease',
      false
    );
    expect(result).toMatchObject({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': true,
    });
  });

  test.each([
    'plugins/aks-desktop',
    'static-plugins/aks-desktop',
    'user-plugins/aks-desktop',
    'plugins\\aks-desktop',
  ])('should identify the AKS Desktop package at %s', pluginPath => {
    expect(identifyPackages(pluginPath, 'aks-desktop', false)).toEqual({
      '@headlamp-k8s/minikube': false,
      '@headlamp-k8s/ai-assistant': false,
      'aks-desktop': true,
    });
  });

  test('should not identify AKS Desktop when its name does not match', () => {
    expect(identifyPackages('plugins/aks-desktop', 'other-plugin', false)['aks-desktop']).toBe(
      false
    );
  });

  test('does not treat azure-aks as the AKS Desktop plugin identity', () => {
    expect(identifyPackages('plugins/azure-aks', 'azure-aks', false)['aks-desktop']).toBe(false);
  });
});

describe('adjustSourceMapOffsetForFunction', () => {
  test('should prepend semicolons to source map mappings when source map is present', () => {
    const originalMappings = 'AAAA,CAAC';
    const sourceMap = {
      version: 3,
      sources: ['test.ts'],
      mappings: originalMappings,
    };
    const base64SourceMap = btoa(JSON.stringify(sourceMap));
    const marker = ['//# source', 'MappingURL='].join('');
    const sourceUrl = '\n//# sourceURL=//plugins/test/dist/main.js';
    const jsSource = [
      `console.log('hello');`,
      `${marker}data:application/json;charset=utf-8;base64,${base64SourceMap}${sourceUrl}`,
    ].join('\n');

    const result = adjustSourceMapOffsetForFunction(jsSource);

    const encodedSourceMap = result.split('base64,')[1].split(/\s/)[0];
    const resultSourceMap = JSON.parse(atob(encodedSourceMap));
    expect(resultSourceMap.mappings).toBe(';;' + originalMappings);
    expect(result.endsWith(sourceUrl)).toBe(true);
  });

  test('should return source unchanged when no source map is present', () => {
    const jsSource = `console.log('hello');`;

    const result = adjustSourceMapOffsetForFunction(jsSource);

    expect(result).toBe(jsSource);
  });

  test.each([undefined, 42])('should return source unchanged when mappings is %s', mappings => {
    const sourceMap = { version: 3, sources: ['test.ts'], mappings };
    const marker = ['//# source', 'MappingURL='].join('');
    const jsSource = `${marker}data:application/json;charset=utf-8;base64,${btoa(
      JSON.stringify(sourceMap)
    )}`;

    expect(adjustSourceMapOffsetForFunction(jsSource)).toBe(jsSource);
  });

  test('should offset an empty mappings string', () => {
    const sourceMap = { version: 3, sources: ['test.ts'], mappings: '' };
    const marker = ['//# source', 'MappingURL='].join('');
    const jsSource = `${marker}data:application/json;charset=utf-8;base64,${btoa(
      JSON.stringify(sourceMap)
    )}`;

    const result = adjustSourceMapOffsetForFunction(jsSource);
    const encodedSourceMap = result.split('base64,')[1];

    expect(JSON.parse(atob(encodedSourceMap)).mappings).toBe(';;');
  });

  test('should return source unchanged when the source map is not valid base64', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const marker = ['//# source', 'MappingURL='].join('');
    const jsSource = `${marker}data:application/json;charset=utf-8;base64,%%%`;

    expect(adjustSourceMapOffsetForFunction(jsSource)).toBe(jsSource);
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to adjust source map offset',
      expect.anything()
    );
    consoleError.mockRestore();
  });

  test('should return source unchanged when the source map cannot be parsed', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const marker = ['//# source', 'MappingURL='].join('');
    const jsSource = `${marker}data:application/json;charset=utf-8;base64,${btoa('{')}`;

    expect(adjustSourceMapOffsetForFunction(jsSource)).toBe(jsSource);
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to adjust source map offset',
      expect.any(SyntaxError)
    );
    consoleError.mockRestore();
  });
});
