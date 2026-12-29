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

import { loader } from '@monaco-editor/react';
import * as xtermLoader from '../components/common/loadXterm';
import { eventAction, HeadlampEventType } from '../redux/headlampEventSlice';
import store from '../redux/stores/store';
import {
  getClusterPreOpenFailurePlugin,
  resetClusterPreOpenHooksForTests,
  runClusterPreOpenHooks,
} from './clusterPreOpen';
import {
  applyPluginPriority,
  beforePluginStartupDeadline,
  fetchAndExecutePlugins,
  getPluginInitializationFailure,
  initializePlugins,
  isPluginDevelopmentMode,
  loadMonacoEditorForPlugins,
  loadMuiLabForPlugins,
  permissionSecretsFromApp,
} from './index';
import { PluginInfo } from './pluginsSlice';
import Registry from './registry';

describe('private GitHub OAuth loader injection', () => {
  afterEach(() => {
    testRunner.unstubAllGlobals();
  });

  it.each([true, false])(
    'executes plugins with only the exact grant receiving OAuth (desktop=%s)',
    async desktop => {
      const probes: Record<string, unknown> = {};
      const pending: Promise<unknown>[] = [];
      testRunner.stubGlobal('oauthLoaderProbes', probes);
      testRunner.stubGlobal('oauthLoaderPending', pending);
      const tokens = {
        success: true,
        accessToken: 'ghu_private',
        refreshToken: 'ghr_private',
        expiresAt: '2030-01-01T00:00:00Z',
      };
      const plugins = ['granted', 'other'].map(name => ({
        name,
        source: 'shipped',
        type: 'shipped',
        path: `static-plugins/${name}`,
      }));
      const pluginSource = (name: string) => `
      window.oauthLoaderProbes[${JSON.stringify(name)}] = typeof pluginGitHubOAuth;
      window.oauthLoaderProbes.globalCallback = typeof window.desktopApi?.onGitHubOAuthCallback;
      if (typeof pluginGitHubOAuth !== 'undefined') {
        pluginGitHubOAuth.onGitHubOAuthCallback(result => { window.oauthLoaderProbes.tokens = result; });
        window.oauthLoaderPending.push(pluginGitHubOAuth.startGitHubOAuth().then(status => { window.oauthLoaderProbes.status = status; }));
      }
    `;
      testRunner.stubGlobal(
        'fetch',
        testRunner.fn(async (input: string | URL | Request) => {
          const url = new URL(
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
            'http://localhost'
          );
          if (url.pathname === '/plugins') return new Response(JSON.stringify(plugins));
          const name = url.pathname.includes('/granted/') ? 'granted' : 'other';
          if (url.pathname.endsWith('/main.js')) return new Response(pluginSource(name));
          if (url.pathname.endsWith('/package.json'))
            return new Response(
              JSON.stringify({
                name: `@example/${name}`,
                version: '1.0.0',
                devDependencies: { '@kinvolk/headlamp-plugin': '1.0.0' },
              })
            );
          throw new Error(`Unexpected plugin fixture URL: ${url}`);
        })
      );
      testRunner.stubGlobal(
        'desktopApi',
        desktop
          ? {
              receive: (channel: string, callback: (value: object) => void) => {
                if (channel === 'plugin-permission-secrets') callback({});
              },
              send: testRunner.fn(),
              commandCapabilities: {
                register: async () =>
                  plugins.map(({ name }) => ({
                    bundleName: name,
                    packageName: `@example/${name}`,
                    source: 'shipped',
                    capability: (name === 'granted' ? 'a' : 'b').repeat(64),
                    clusterRegistrationProviders: [],
                    ...(name === 'granted' && { githubOAuth: true }),
                  })),
              },
              githubOAuth: { start: async () => tokens, refresh: async () => tokens },
            }
          : undefined
      );

      await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());
      await Promise.all(pending);

      expect(probes.granted).toBe(desktop ? 'object' : 'undefined');
      expect(probes.other).toBe('undefined');
      expect(probes.globalCallback).toBe('undefined');
      if (desktop) {
        expect(probes.tokens).toEqual(tokens);
        expect(probes.status).toEqual({ success: true });
      } else {
        expect(probes).not.toHaveProperty('tokens');
      }
    }
  );
});

describe('isPluginDevelopmentMode', () => {
  it('uses Electron development mode for a production renderer build', () => {
    expect(isPluginDevelopmentMode(true, 'production')).toBe(true);
  });

  it('does not trust renderer development mode in a packaged Electron host', () => {
    expect(isPluginDevelopmentMode(false, 'development')).toBe(false);
  });

  it('uses renderer development mode outside Electron', () => {
    expect(isPluginDevelopmentMode(undefined, 'development')).toBe(true);
  });
});

describe('beforePluginStartupDeadline', () => {
  afterEach(() => {
    testRunner.useRealTimers();
  });

  it('rejects work that does not finish within the remaining startup budget', async () => {
    testRunner.useFakeTimers();
    const result = beforePluginStartupDeadline(new Promise(() => {}), Date.now() + 100);
    const rejection = expect(result).rejects.toThrow('Plugin startup timed out');

    await testRunner.advanceTimersByTimeAsync(100);

    await rejection;
  });

  it('rejects an already expired startup budget without scheduling more work', async () => {
    testRunner.useFakeTimers();

    await expect(beforePluginStartupDeadline(Promise.resolve('late'), Date.now())).rejects.toThrow(
      'Plugin startup timed out'
    );
    expect(testRunner.getTimerCount()).toBe(0);
  });

  it('clears the deadline timer when startup completes or rejects early', async () => {
    testRunner.useFakeTimers();
    await expect(
      beforePluginStartupDeadline(Promise.resolve('ready'), Date.now() + 100)
    ).resolves.toBe('ready');
    const error = new Error('plugin failed');
    await expect(beforePluginStartupDeadline(Promise.reject(error), Date.now() + 100)).rejects.toBe(
      error
    );
    expect(testRunner.getTimerCount()).toBe(0);
  });
});

describe('plugin precedence', () => {
  function plugin(type?: PluginInfo['type'], isEnabled = true): PluginInfo {
    return { name: 'example', description: 'Example plugin', homepage: '', type, isEnabled };
  }

  it.each([
    [true, true, true, 'development'],
    [false, true, true, 'user'],
    [false, false, true, 'shipped'],
    [false, false, false, undefined],
  ] as const)(
    'loads only the highest-priority enabled copy (%s, %s, %s)',
    (dev, user, shipped, winner) => {
      const plugins = [
        plugin('shipped', shipped),
        plugin('development', dev),
        plugin('user', user),
      ];

      const result = applyPluginPriority(plugins);

      expect(result.filter(item => item.isLoaded).map(item => item.type)).toEqual(
        winner ? [winner] : []
      );
      for (const item of result.filter(item => !item.isLoaded)) {
        expect(item.overriddenBy).toBe(winner);
      }
      expect(plugins.every(item => item.isLoaded === undefined)).toBe(true);
    }
  );

  it('treats a legacy copy without a type as shipped and handles unrelated plugins independently', () => {
    const result = applyPluginPriority([
      plugin(),
      plugin('user'),
      { ...plugin('development'), name: 'standalone', isEnabled: undefined },
      { ...plugin('user', false), name: 'disabled' },
    ]);

    expect(result.find(item => item.name === 'example' && !item.type)).toMatchObject({
      isLoaded: false,
      overriddenBy: 'user',
    });
    expect(result.find(item => item.name === 'standalone')).toMatchObject({ isLoaded: true });
    expect(result.find(item => item.name === 'disabled')).toMatchObject({ isLoaded: false });
  });
});

describe('plugin initialization', () => {
  const originalPlugins = window.plugins;

  afterEach(() => {
    window.plugins = originalPlugins;
    resetClusterPreOpenHooksForTests();
    testRunner.useRealTimers();
    testRunner.unstubAllGlobals();
    testRunner.unstubAllEnvs();
    testRunner.restoreAllMocks();
  });

  it('rejects discovery failure instead of treating it as a successful zero-plugin load', async () => {
    testRunner.useFakeTimers();
    testRunner.stubGlobal('desktopApi', undefined);
    testRunner.stubGlobal(
      'fetch',
      testRunner.fn().mockResolvedValue(new Response('', { status: 503 }))
    );
    window.plugins = {};
    const onSettingsChange = testRunner.fn();
    const rejection = expect(
      fetchAndExecutePlugins([], onSettingsChange, testRunner.fn())
    ).rejects.toThrow('HTTP error: 503');

    await testRunner.advanceTimersByTimeAsync(30_000);
    await rejection;
    expect(onSettingsChange).not.toHaveBeenCalled();
  });

  it.each(['source download', 'execution', 'initialization'])(
    'rejects an actual %s failure before a provider can register a hook',
    async failure => {
      testRunner.stubGlobal('desktopApi', undefined);
      testRunner.spyOn(console, 'error').mockImplementation(() => {});
      testRunner.stubGlobal(
        'fetch',
        testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
          const url = String(input);
          if (url.endsWith('/plugins')) {
            return new Response(
              JSON.stringify([
                { path: 'plugins/example', name: 'example', type: 'user', source: 'user' },
              ])
            );
          }
          if (url.endsWith('/main.js')) {
            if (failure === 'source download') return new Response('', { status: 503 });
            if (failure === 'execution') return new Response('throw new Error("module failed")');
            if (failure === 'initialization') {
              return new Response(`pluginLib.Headlamp.registerPlugin('example', {
                initialize() { throw new Error('module failed'); }
              });`);
            }
            return new Response('');
          }
          if (url.endsWith('/package.json')) {
            return new Response(
              JSON.stringify({
                name: 'example',
                version: '1.0.0',
                devDependencies: { '@kinvolk/headlamp-plugin': '0.13.0' },
              })
            );
          }
          throw new Error(`Unexpected plugin request: ${url}`);
        })
      );
      window.plugins = {};
      const result = fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());
      if (failure === 'source download') {
        await expect(result).rejects.toMatchObject({ status: 503 });
      } else {
        const error = await result.catch(reason => reason);
        expect(error).toHaveProperty('message', 'module failed');
        expect(getPluginInitializationFailure(error)).toBe('example');
      }
    }
  );

  function stubPackages(
    packages: Array<{ name: string; folder: string; source: string; sdk?: string }>
  ) {
    testRunner.stubGlobal('desktopApi', undefined);
    const fetch = testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith('/plugins')) {
        return Response.json(
          packages.map(({ folder }) => ({
            name: folder,
            path: `plugins/${folder}`,
            type: 'user',
            source: 'user',
          }))
        );
      }
      const plugin = packages.find(({ folder }) => url.includes(`/plugins/${folder}/`));
      if (plugin && url.endsWith('/package.json')) {
        return Response.json({
          name: plugin.name,
          version: '1.0.0',
          devDependencies: { '@kinvolk/headlamp-plugin': plugin.sdk ?? '0.30.0' },
        });
      }
      if (plugin && url.endsWith('/main.js')) return new Response(plugin.source);
      throw new Error(`Unexpected plugin request: ${url}`);
    });
    testRunner.stubGlobal('fetch', fetch);
    window.plugins = {};
    return fetch;
  }

  it('loads xterm before running a plugin that uses LogViewer', async () => {
    const ran = testRunner.fn();
    testRunner.stubGlobal('ran', ran);
    testRunner.spyOn(xtermLoader, 'getLoadedXtermWithSearch').mockReturnValue(null);
    const loading = Promise.withResolvers<xtermLoader.XtermWithSearchModules>();
    const load = testRunner
      .spyOn(xtermLoader, 'loadXtermWithSearch')
      .mockReturnValue(loading.promise);
    stubPackages([
      { name: 'logs', folder: 'logs', source: 'ran(pluginLib.CommonComponents.LogViewer);' },
    ]);

    const result = fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());
    await testRunner.waitFor(() => expect(load).toHaveBeenCalled());
    expect(ran).not.toHaveBeenCalled();

    loading.reject(new Error('chunk failed'));
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    await result;
    expect(ran).toHaveBeenCalled();
  });

  it('does not load xterm for plugins that do not use LogViewer', async () => {
    const load = testRunner.spyOn(xtermLoader, 'loadXtermWithSearch');
    stubPackages([{ name: 'other', folder: 'other', source: 'const PodLogViewer = 1;' }]);

    await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());

    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ['arbitrary-registration', 'pluginLib.Headlamp.registerPlugin'],
    ['other-pkg', 'window.registerPlugin'],
  ])(
    'attributes registration ID %s to its package, including hooks',
    async (registrationId, api) => {
      testRunner.spyOn(console, 'error').mockImplementation(() => {});
      stubPackages([
        {
          name: 'source-pkg',
          folder: 'source-folder',
          source: `${api}(${JSON.stringify(registrationId)}, {
          initialize() {
            pluginLib.registerClusterProviderPreOpen(async () => { throw new Error('hook failed'); });
            throw new Error('initialization failed');
          }
        });`,
        },
        { name: 'other-pkg', folder: 'other-folder', source: '' },
      ]);
      const onSettingsChange = testRunner.fn();
      const error = await fetchAndExecutePlugins([], onSettingsChange, testRunner.fn()).catch(
        reason => reason
      );

      expect(error).toMatchObject({ message: 'initialization failed' });
      const owner = getPluginInitializationFailure(error);
      expect(owner).toBe('source-pkg');
      const settings = onSettingsChange.mock.lastCall?.[0] as PluginInfo[];
      const selected = settings.find(
        plugin => plugin.name === owner || plugin.folderName === owner
      );
      expect(selected).toMatchObject({ name: 'source-pkg', folderName: 'source-folder' });
      expect(selected?.name).not.toBe('other-pkg');

      const hookError = await runClusterPreOpenHooks(
        { cluster: 'test', clusterConf: null },
        () => {}
      ).catch(reason => reason);
      expect(getClusterPreOpenFailurePlugin(hookError)).toBe('source-pkg');
    }
  );

  it('keeps independent async initializer registrations out of another awaiting package', async () => {
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const behaviors: Record<string, () => void | Promise<void>> = {};
    testRunner.stubGlobal('registrationBehaviors', behaviors);
    stubPackages(
      ['b', 'a'].map(name => ({
        name: `package-${name}`,
        folder: `folder-${name}`,
        source: `pluginLib.Headlamp.registerPlugin('registration-${name}', {
        initialize() { return globalThis.registrationBehaviors['${name}']?.(); }
      });`,
      }))
    );
    await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());
    const original = window.plugins;
    let releaseA!: () => void;
    let releaseB!: () => void;
    let releaseAfterA!: () => void;
    const aGate = new Promise<void>(resolve => {
      releaseA = resolve;
    });
    const bGate = new Promise<void>(resolve => {
      releaseB = resolve;
    });
    const afterAGate = new Promise<void>(resolve => {
      releaseAfterA = resolve;
    });
    const lateError = new Error('late registration from A');
    const afterAError = new Error('registration from A after it resolved');
    const syncError = new Error('synchronous registration from A');
    const bError = new Error('registration from B');
    const lateHookError = new Error('late hook from A');
    behaviors.b = () => {
      window.registerPlugin('sync-b', {
        initialize() {
          throw bError;
        },
      });
      return bGate;
    };
    behaviors.a = async () => {
      window.registerPlugin('sync-a', {
        initialize() {
          throw syncError;
        },
      });
      await aGate;
      window.registerPlugin('late-a', {
        initialize() {
          throw lateError;
        },
      });
      window.pluginLib.registerClusterProviderPreOpen(() => {
        throw lateHookError;
      });
      void afterAGate.then(() => {
        window.registerPlugin('after-a', {
          initialize() {
            throw afterAError;
          },
        });
      });
    };

    const bPlugins: typeof window.plugins = { 'registration-b': original['registration-b'] };
    const aPlugins: typeof window.plugins = { 'registration-a': original['registration-a'] };
    window.plugins = bPlugins;
    const b = initializePlugins(false);
    window.plugins = aPlugins;
    const a = initializePlugins(false);
    releaseA();
    await a;
    releaseAfterA();
    await afterAGate;

    for (const [id, error, owner] of [
      ['sync-b', bError, 'package-b'],
      ['sync-a', syncError, 'package-a'],
      ['late-a', lateError, undefined],
      ['after-a', afterAError, undefined],
    ] as const) {
      const plugin = (id === 'sync-b' ? bPlugins : aPlugins)[id];
      window.plugins = { [id]: plugin };
      await expect(initializePlugins(false)).rejects.toBe(error);
      expect(getPluginInitializationFailure(error)).toBe(owner);
    }
    const hookError = await runClusterPreOpenHooks(
      { cluster: 'test', clusterConf: null },
      () => {}
    ).catch(reason => reason);
    expect(hookError).toBe(lateHookError);
    expect(getClusterPreOpenFailurePlugin(hookError)).toBeUndefined();

    releaseB();
    await b;
  });

  it('does not offer an untracked registration ID as a package name', async () => {
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    stubPackages([
      {
        name: 'source-pkg',
        folder: 'source-folder',
        source: `window.plugins['other-pkg'] = {
          initialize() { throw new Error('untracked initialization'); }
        };`,
      },
      { name: 'other-pkg', folder: 'other-folder', source: '' },
    ]);

    const error = await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn()).catch(
      reason => reason
    );

    expect(error).toMatchObject({ message: 'untracked initialization' });
    expect(getPluginInitializationFailure(error)).toBeUndefined();
  });

  it('does not announce a failed module as loaded while retaining a healthy module', async () => {
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = testRunner.spyOn(store, 'dispatch');
    const healthy = testRunner.fn();
    testRunner.stubGlobal('healthyPluginInitialized', healthy);
    stubPackages([
      { name: 'broken', folder: 'broken-folder', source: 'throw new Error("module failed");' },
      {
        name: 'healthy',
        folder: 'healthy-folder',
        source: `pluginLib.Headlamp.registerPlugin('healthy-registration', {
          initialize() { globalThis.healthyPluginInitialized(); }
        });`,
      },
    ]);

    const error = await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn()).catch(
      reason => reason
    );

    expect(error).toMatchObject({ message: 'module failed' });
    expect(getPluginInitializationFailure(error)).toBe('broken');
    expect(healthy).toHaveBeenCalledOnce();
    const loadedEvents = dispatch.mock.calls
      .map(([action]) => action)
      .filter(
        action =>
          eventAction.match(action) && action.payload.type === HeadlampEventType.PLUGINS_LOADED
      );
    expect(loadedEvents).toEqual([
      expect.objectContaining({
        payload: {
          type: HeadlampEventType.PLUGINS_LOADED,
          data: {
            plugins: [{ name: 'healthy', version: '1.0.0', isEnabled: true, type: 'user' }],
          },
        },
      }),
    ]);
  });

  it.each([false, true])(
    'excludes incompatible SDK packages from fetched and announced modules (failed control: %s)',
    async includeFailed => {
      testRunner.spyOn(console, 'error').mockImplementation(() => {});
      const dispatch = testRunner.spyOn(store, 'dispatch');
      const healthy = testRunner.fn();
      const incompatible = testRunner.fn();
      testRunner.stubGlobal('healthyPluginInitialized', healthy);
      testRunner.stubGlobal('incompatiblePluginExecuted', incompatible);
      const fetch = stubPackages([
        {
          name: 'incompatible',
          folder: 'incompatible-folder',
          sdk: '0.1.0',
          source: 'globalThis.incompatiblePluginExecuted();',
        },
        {
          name: 'healthy',
          folder: 'healthy-folder',
          source: `pluginLib.Headlamp.registerPlugin('healthy-registration', {
            initialize() { globalThis.healthyPluginInitialized(); }
          });`,
        },
        ...(includeFailed
          ? [
              {
                name: 'broken',
                folder: 'broken-folder',
                source: 'throw new Error("module failed");',
              },
            ]
          : []),
      ]);
      const onSettingsChange = testRunner.fn();
      const onIncompatible = testRunner.fn();

      const result = fetchAndExecutePlugins([], onSettingsChange, onIncompatible);
      if (includeFailed) {
        const error = await result.catch(reason => reason);
        expect(error).toMatchObject({ message: 'module failed' });
        expect(getPluginInitializationFailure(error)).toBe('broken');
      } else {
        await expect(result).resolves.toBeUndefined();
      }

      const requested = fetch.mock.calls.map(([url]) => String(url));
      expect(requested.filter(url => url.endsWith('/package.json'))).toHaveLength(
        includeFailed ? 3 : 2
      );
      expect(requested.filter(url => url.endsWith('/main.js'))).toEqual(
        includeFailed
          ? [
              expect.stringContaining('/healthy-folder/main.js'),
              expect.stringContaining('/broken-folder/main.js'),
            ]
          : [expect.stringContaining('/healthy-folder/main.js')]
      );
      expect(healthy).toHaveBeenCalledOnce();
      expect(incompatible).not.toHaveBeenCalled();
      expect(onIncompatible).toHaveBeenCalledExactlyOnceWith({
        'incompatible@user': expect.objectContaining({ name: 'incompatible', isLoaded: true }),
      });
      expect(onSettingsChange).toHaveBeenLastCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ name: 'incompatible', isLoaded: true, isCompatible: false }),
          expect.objectContaining({ name: 'healthy', isLoaded: true, isCompatible: true }),
        ])
      );
      const loadedEvents = dispatch.mock.calls
        .map(([action]) => action)
        .filter(
          action =>
            eventAction.match(action) && action.payload.type === HeadlampEventType.PLUGINS_LOADED
        );
      expect(loadedEvents).toEqual([
        expect.objectContaining({
          payload: {
            type: HeadlampEventType.PLUGINS_LOADED,
            data: {
              plugins: [{ name: 'healthy', version: '1.0.0', isEnabled: true, type: 'user' }],
            },
          },
        }),
      ]);
    }
  );

  it('retains the known enabled desktop package when its main.js download returns 404', async () => {
    testRunner.stubGlobal('process', {
      type: 'renderer',
      env: process.env,
      versions: process.versions,
    });
    testRunner.stubGlobal('desktopApi', undefined);
    testRunner.stubGlobal(
      'fetch',
      testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith('/plugins')) {
          return Response.json([
            {
              path: 'plugins/provider-folder',
              name: 'provider-folder',
              type: 'user',
              source: 'user',
            },
          ]);
        }
        if (url.endsWith('/package.json')) {
          return Response.json({
            name: '@example/provider',
            version: '1.0.0',
            devDependencies: { '@kinvolk/headlamp-plugin': '0.30.0' },
          });
        }
        if (url.endsWith('/main.js')) return new Response('', { status: 404 });
        throw new Error(`Unexpected plugin request: ${url}`);
      })
    );
    window.plugins = {};
    const onSettingsChange = testRunner.fn();
    const onIncompatible = testRunner.fn();
    const error = await fetchAndExecutePlugins(
      [
        {
          name: '@example/provider',
          folderName: 'provider-folder',
          description: '',
          homepage: '',
          type: 'user',
          source: 'user',
          isEnabled: true,
        },
      ],
      onSettingsChange,
      onIncompatible
    ).catch(reason => reason);

    expect(error).toMatchObject({ status: 404 });
    expect(getPluginInitializationFailure(error)).toBe('@example/provider');
    expect(onSettingsChange).toHaveBeenLastCalledWith([
      expect.objectContaining({
        name: '@example/provider',
        folderName: 'provider-folder',
        isEnabled: true,
        isCompatible: true,
      }),
    ]);
    expect(onIncompatible).not.toHaveBeenCalled();
  });

  it('allows a successful empty discovery without any registered modules', async () => {
    testRunner.stubGlobal('desktopApi', undefined);
    testRunner.stubGlobal('fetch', testRunner.fn().mockResolvedValue(new Response('[]')));
    window.plugins = {};
    await expect(
      fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn())
    ).resolves.toBeUndefined();
  });

  it('rejects failed plugin metadata downloads without publishing incomplete settings', async () => {
    const fetch = testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith('/plugins')) {
        return new Response(
          JSON.stringify([
            { path: 'plugins/example', name: 'example', type: 'user', source: 'user' },
          ])
        );
      }
      if (url.endsWith('/main.js')) return new Response('');
      if (url.endsWith('/package.json')) return new Response('', { status: 503 });
      throw new Error(`Unexpected plugin request: ${url}`);
    });
    testRunner.stubGlobal('fetch', fetch);
    testRunner.stubGlobal('desktopApi', undefined);
    const onSettingsChange = testRunner.fn();
    const onIncompatible = testRunner.fn();
    window.plugins = {};

    await expect(
      fetchAndExecutePlugins([], onSettingsChange, onIncompatible)
    ).rejects.toMatchObject({ status: 503 });

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onSettingsChange).not.toHaveBeenCalled();
    expect(onIncompatible).not.toHaveBeenCalled();
  });

  it('does not require sources for disabled, incompatible, or lower-priority plugins', async () => {
    testRunner.stubGlobal('process', {
      type: 'renderer',
      env: process.env,
      versions: process.versions,
    });
    testRunner.stubGlobal('desktopApi', undefined);
    const metadata = [
      { path: 'plugins/disabled', name: 'disabled', type: 'user', source: 'user' },
      { path: 'plugins/incompatible', name: 'incompatible', type: 'user', source: 'user' },
      { path: 'plugins/duplicate', name: 'duplicate', type: 'shipped', source: 'shipped' },
      { path: 'user-plugins/duplicate', name: 'duplicate', type: 'user', source: 'user' },
    ];
    const fetchedSources: string[] = [];
    testRunner.stubGlobal(
      'fetch',
      testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith('/plugins')) return Response.json(metadata);
        if (url.endsWith('/main.js')) {
          fetchedSources.push(url);
          return url.includes('user-plugins/duplicate')
            ? new Response('')
            : new Response('', { status: 404 });
        }
        if (url.endsWith('/package.json')) {
          const name = metadata.find(item => url.endsWith(`${item.path}/package.json`))!.name;
          const incompatible = name === 'incompatible';
          return Response.json({
            name,
            version: '1.0.0',
            devDependencies: {
              '@kinvolk/headlamp-plugin': incompatible ? '0.1.0' : '0.30.0',
            },
          });
        }
        throw new Error(`Unexpected plugin request: ${url}`);
      })
    );
    window.plugins = {};
    await fetchAndExecutePlugins(
      [
        {
          name: 'disabled',
          description: '',
          homepage: '',
          type: 'user',
          source: 'user',
          isEnabled: false,
          isCompatible: true,
        },
      ],
      testRunner.fn(),
      testRunner.fn()
    );

    expect(fetchedSources).toEqual([expect.stringContaining('user-plugins/duplicate/main.js')]);
  });

  it('does not read a corrupt manifest for an identified disabled desktop plugin', async () => {
    testRunner.stubGlobal('process', {
      type: 'renderer',
      env: process.env,
      versions: process.versions,
    });
    const disabled = {
      path: 'plugins/disabled',
      name: 'disabled-folder',
      type: 'user',
      source: 'user',
    };
    const fetch = testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
      const url = String(input);
      if (url.endsWith('/plugins')) return Response.json([disabled]);
      throw new SyntaxError(`Corrupt manifest request: ${url}`);
    });
    testRunner.stubGlobal('fetch', fetch);
    testRunner.stubGlobal('desktopApi', undefined);
    window.plugins = {};
    const onSettingsChange = testRunner.fn();

    await expect(
      fetchAndExecutePlugins(
        [
          {
            name: 'disabled-package',
            folderName: 'disabled-folder',
            description: '',
            homepage: '',
            type: 'user',
            source: 'user',
            isEnabled: false,
            isCompatible: true,
          },
        ],
        onSettingsChange,
        testRunner.fn()
      )
    ).resolves.toBeUndefined();

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onSettingsChange).toHaveBeenLastCalledWith([
      expect.objectContaining({
        name: 'disabled-package',
        folderName: 'disabled-folder',
        isEnabled: false,
        isLoaded: false,
        isCompatible: true,
      }),
    ]);
  });

  it.each([false, true])(
    'clears a stale global development block without changing individual enablement (%s)',
    async isEnabled => {
      testRunner.stubGlobal('process', {
        type: 'renderer',
        env: process.env,
        versions: process.versions,
      });
      let globallyEnabled = false;
      testRunner.stubGlobal('desktopApi', {
        isDevelopment: false,
        getDevelopmentPluginsEnabled: async () => globallyEnabled,
        receive: (channel: string, callback: (value: object) => void) => {
          if (channel === 'plugin-permission-secrets') callback({});
        },
        send: testRunner.fn(),
      });
      const fetch = testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith('/plugins')) {
          return Response.json([
            {
              path: 'plugins/dev-folder',
              name: 'dev-folder',
              type: 'development',
              source: 'development',
            },
          ]);
        }
        if (url.endsWith('/package.json')) {
          return Response.json({
            name: '@example/dev',
            version: '1.0.0',
            devDependencies: { '@kinvolk/headlamp-plugin': '0.30.0' },
          });
        }
        if (url.endsWith('/main.js')) return new Response('');
        throw new Error(`Unexpected plugin request: ${url}`);
      });
      testRunner.stubGlobal('fetch', fetch);
      window.plugins = {};
      let settings: PluginInfo[] = [
        {
          name: '@example/dev',
          folderName: 'dev-folder',
          type: 'development',
          source: 'development',
          description: '',
          homepage: '',
          version: '1.0.0',
          isEnabled,
        },
      ];
      const reload = async () => {
        const onSettingsChange = testRunner.fn();
        await fetchAndExecutePlugins(settings, onSettingsChange, testRunner.fn());
        settings = onSettingsChange.mock.lastCall?.[0] as PluginInfo[];
        return settings[0];
      };

      expect(await reload()).toMatchObject({
        isEnabled,
        isLoaded: false,
        isDevelopmentModeBlocked: true,
      });
      expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
        expect.stringContaining('/plugins'),
      ]);

      globallyEnabled = true;
      const available = await reload();
      expect(available).toMatchObject({ isEnabled, isLoaded: isEnabled });
      expect(available).not.toHaveProperty('isDevelopmentModeBlocked');
      expect(
        fetch.mock.calls.filter(([url]) => String(url).endsWith('/package.json'))
      ).toHaveLength(isEnabled ? 1 : 0);
      expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/main.js'))).toHaveLength(
        isEnabled ? 1 : 0
      );

      globallyEnabled = false;
      expect(await reload()).toMatchObject({
        isEnabled,
        isLoaded: false,
        isDevelopmentModeBlocked: true,
      });
    }
  );

  it.each([
    {
      mode: 'browser development',
      pluginPath: 'plugins/browser-development',
      source: 'development',
      type: 'development',
      name: 'browser-development',
    },
    {
      mode: 'desktop headless',
      pluginPath: 'static-plugins/desktop-headless',
      source: 'shipped',
      type: 'shipped',
      name: 'desktop-headless',
    },
  ] as const)(
    'loads $mode plugins without a backend token header',
    async ({ pluginPath, source, type, name }) => {
      const requestHeaders: Headers[] = [];
      const fetch = testRunner
        .fn<typeof globalThis.fetch>()
        .mockImplementation(async (input, init) => {
          requestHeaders.push(new Headers(init?.headers));
          const url = String(input);
          if (url.endsWith('/plugins')) {
            return new Response(JSON.stringify([{ path: pluginPath, name, source, type }]));
          }
          if (url.endsWith('/main.js')) return new Response('');
          if (url.endsWith('/package.json')) {
            return Response.json({
              name: `example-${name}`,
              version: '1.0.0',
              devDependencies: { '@kinvolk/headlamp-plugin': '0.30.0' },
            });
          }
          throw new Error(`Unexpected plugin request: ${url}`);
        });
      testRunner.stubGlobal('fetch', fetch);
      testRunner.stubGlobal('desktopApi', undefined);
      window.plugins = {};

      await expect(
        fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn())
      ).resolves.toBeUndefined();

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(
        requestHeaders.every(headers => headers.get('X-HEADLAMP_BACKEND-TOKEN') === null)
      ).toBe(true);
    }
  );

  it.each([
    ['development', 'development', 'function'],
    ['shipped', 'shipped', 'function'],
    ['user', 'development', 'undefined'],
    ['user', 'shipped', 'undefined'],
  ] as const)(
    'grants proxy arguments only for matching %s/%s metadata',
    async (type, source, expected) => {
      const callbacks = new Map<string, (value: Record<string, unknown>) => void>();
      testRunner.stubGlobal('desktopApi', {
        platform: 'darwin',
        isDevelopment: true,
        startClusterProxy: testRunner.fn(),
        getDevelopmentPluginsEnabled: async () => true,
        receive: (channel: string, callback: (value: Record<string, unknown>) => void) =>
          callbacks.set(channel, callback),
        send: () =>
          callbacks.get('plugin-permission-secrets')?.({
            startClusterProxy: '0123456789abcdef0123456789abcdef',
          }),
      });
      testRunner.stubEnv('NODE_ENV', 'development');
      testRunner.stubGlobal('__proxyCapabilityKind', 'not-run');
      testRunner.stubGlobal(
        'fetch',
        testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
          const url = String(input);
          if (url.endsWith('/plugins')) {
            return new Response(
              JSON.stringify([{ path: 'plugins/aks-desktop', name: 'aks-desktop', type, source }])
            );
          }
          if (url.endsWith('/main.js')) {
            return new Response('globalThis.__proxyCapabilityKind = typeof startClusterProxy;');
          }
          if (url.endsWith('/package.json')) {
            return new Response(
              JSON.stringify({
                name: 'aks-desktop',
                version: '1.0.0',
                type: 'development',
                devDependencies: { '@kinvolk/headlamp-plugin': '0.13.0' },
              })
            );
          }
          throw new Error(`Unexpected plugin request: ${url}`);
        })
      );
      window.plugins = {};
      await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());
      expect(Reflect.get(globalThis, '__proxyCapabilityKind')).toBe(expected);
    }
  );

  it('gives each plugin a registry and continues after one plugin fails', async () => {
    const error = new Error('initialization failed');
    const broken = testRunner.fn(() => {
      throw error;
    });
    const healthy = testRunner.fn();
    const logError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    window.plugins = { broken: { initialize: broken }, healthy: { initialize: healthy } };

    await expect(initializePlugins()).rejects.toBe(error);

    expect(broken).toHaveBeenCalledWith(expect.any(Registry));
    expect(healthy).toHaveBeenCalledWith(expect.any(Registry));
    expect(getPluginInitializationFailure(error)).toBe('broken');
    expect(logError).toHaveBeenCalledWith('Plugin initialize() error in broken:', error);
  });
});

describe('monaco-editor for plugins', () => {
  const originalPlugins = window.plugins;
  const originalMonacoEditor = window.pluginLib.MonacoEditor;
  const monacoEditor = { editor: { create: () => {} } };
  let loaderConfigSpy: ReturnType<typeof testRunner.spyOn>;
  let loaderInitSpy: ReturnType<typeof testRunner.spyOn>;

  beforeEach(() => {
    loaderConfigSpy = testRunner.spyOn(loader, 'config').mockImplementation(() => {});
    loaderInitSpy = testRunner
      .spyOn(loader, 'init')
      .mockResolvedValue(monacoEditor as unknown as Awaited<ReturnType<typeof loader.init>>);
  });

  afterEach(() => {
    window.pluginLib.MonacoEditor = originalMonacoEditor;
    window.plugins = originalPlugins;
    testRunner.useRealTimers();
    testRunner.unstubAllGlobals();
    testRunner.restoreAllMocks();
  });

  function stubPlugins(...sources: string[]) {
    const report = testRunner.fn();
    testRunner.stubGlobal('report', report);
    testRunner.stubGlobal('desktopApi', undefined);
    testRunner.stubGlobal(
      'fetch',
      testRunner.fn<typeof globalThis.fetch>().mockImplementation(async input => {
        const url = String(input);
        if (url.endsWith('/plugins')) {
          return Response.json(
            sources.map((_, index) => ({
              path: `plugins/example-${index}`,
              name: `example-${index}`,
              source: 'user',
              type: 'user',
            }))
          );
        }
        const index = Number(url.match(/\/example-(\d+)\//)?.[1]);
        if (url.endsWith('/main.js')) return new Response(sources[index]);
        if (url.endsWith('/package.json')) {
          return Response.json({
            name: `example-${index}`,
            version: '1.0.0',
            devDependencies: { '@kinvolk/headlamp-plugin': '0.30.0' },
          });
        }
        throw new Error(`Unexpected plugin request: ${url}`);
      })
    );
    window.plugins = {};

    return report;
  }

  it('loads it via local assets/vs before running a plugin that uses it', async () => {
    const report = stubPlugins('report(typeof pluginLib.MonacoEditor.editor.create);');

    await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());

    expect(report).toHaveBeenCalledWith('function');
    expect(loaderConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        paths: { vs: expect.stringMatching(/\/assets\/vs$/) },
      })
    );
    expect(loaderConfigSpy.mock.invocationCallOrder[0]).toBeLessThan(
      loaderInitSpy.mock.invocationCallOrder[0]
    );
  });

  it('runs UMD plugins after Monaco has installed a global AMD define', async () => {
    const amdDefine = Object.assign(testRunner.fn(), { amd: {} });
    loaderInitSpy.mockImplementation(async () => {
      testRunner.stubGlobal('define', amdDefine);
      return monacoEditor as unknown as Awaited<ReturnType<typeof loader.init>>;
    });
    // headlamp-plugin wraps every plugin it builds like this.
    const umd = (body: string) => `(function (global, factory) {
      typeof define === 'function' && define.amd ? define([], factory) : factory(global.pluginLib);
    })(this, function (pluginLib) { ${body} });`;
    const report = stubPlugins(
      umd('report(typeof pluginLib.MonacoEditor.editor.create);'),
      umd("report('another plugin');")
    );

    await fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());

    expect(report.mock.calls).toEqual([['function'], ['another plugin']]);
    // Monaco still needs it for the modules it loads later.
    expect(Reflect.get(window, 'define')).toBe(amdDefine);
  });

  it.each([
    { access: 'optional chaining', source: 'pluginLib?.MonacoEditor' },
    { access: 'bracket notation', source: "pluginLib['MonacoEditor']" },
    { access: 'an alias of pluginLib', source: 'const lib = window.pluginLib; lib.MonacoEditor' },
  ])('loads it for a plugin that reads it with $access', async ({ source }) => {
    await loadMonacoEditorForPlugins([source], Date.now() + 30000);

    expect(window.pluginLib.MonacoEditor?.editor).toBe(monacoEditor.editor);
  });

  it.each([
    { use: 'the React wrapper', source: 'pluginLib.ReactMonacoEditor' },
    {
      use: 'a variable named MonacoEditor',
      source: 'const MonacoEditor = pluginLib.ReactMonacoEditor.default',
    },
  ])('does not load it for a plugin that only uses $use', async ({ source }) => {
    await loadMonacoEditorForPlugins([source], Date.now() + 30000);

    expect(window.pluginLib.MonacoEditor).toBeUndefined();
    expect(loaderInitSpy).not.toHaveBeenCalled();
  });

  it('leaves time to initialize other plugins when it stalls', async () => {
    testRunner.useFakeTimers();
    loaderInitSpy.mockReturnValue(
      new Promise(() => {}) as unknown as ReturnType<typeof loader.init>
    );
    testRunner.spyOn(console, 'error').mockImplementation(() => {});
    const report = stubPlugins(
      'report(typeof pluginLib.MonacoEditor);',
      "pluginLib.Headlamp.registerPlugin('healthy', { initialize: () => report('initialized') });"
    );

    const loading = fetchAndExecutePlugins([], testRunner.fn(), testRunner.fn());
    await testRunner.advanceTimersByTimeAsync(30000);

    await expect(loading).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledWith('initialized');
  });
});

describe('@mui/lab for plugins', () => {
  const originalMuiLab = window.pluginLib.MuiLab;
  const muiLab = { LoadingButton: () => null };

  beforeEach(() => {
    window.pluginLib.MuiLab = undefined;
    rstest.doMock('@mui/lab', () => muiLab);
  });

  afterEach(() => {
    window.pluginLib.MuiLab = originalMuiLab;
    rstest.doUnmock('@mui/lab');
    testRunner.useRealTimers();
    testRunner.restoreAllMocks();
  });

  it.each([
    { access: 'dot notation', source: 'pluginLib.MuiLab' },
    { access: 'optional chaining', source: 'pluginLib?.MuiLab' },
    { access: 'bracket notation', source: "pluginLib['MuiLab']" },
    { access: 'an alias of pluginLib', source: 'const lib = window.pluginLib; lib.MuiLab' },
    { access: 'destructuring', source: 'const { MuiLab } = window.pluginLib;' },
    { access: 'renamed destructuring', source: 'const { React, MuiLab: Lab } = pluginLib;' },
    { access: 'quoted destructuring', source: 'const {"MuiLab":Lab}=window.pluginLib;' },
  ])('loads it for a plugin that reads it with $access', async ({ source }) => {
    await loadMuiLabForPlugins([source], Date.now() + 30000);

    expect(window.pluginLib.MuiLab?.LoadingButton).toBe(muiLab.LoadingButton);
  });

  it('does not load it for a plugin that does not read MuiLab', async () => {
    await loadMuiLabForPlugins(['const MuiLab = pluginLib.MuiMaterial;'], Date.now() + 30000);

    expect(window.pluginLib.MuiLab).toBeUndefined();
  });

  it('logs and resolves when loading @mui/lab stalls past half the deadline', async () => {
    testRunner.useFakeTimers();
    rstest.doMock('@mui/lab', () => new Promise(() => {}));
    const logError = testRunner.spyOn(console, 'error').mockImplementation(() => {});

    const loading = loadMuiLabForPlugins(['pluginLib.MuiLab'], Date.now() + 10000);
    await testRunner.advanceTimersByTimeAsync(10000);

    await expect(loading).resolves.toBeUndefined();
    expect(window.pluginLib.MuiLab).toBeUndefined();
    expect(logError).toHaveBeenCalledWith(
      'Failed to load @mui/lab for plugins:',
      expect.any(Error)
    );
  });
});

describe('desktop plugin permission exchange', () => {
  afterEach(() => {
    testRunner.unstubAllGlobals();
  });

  it('registers the response listener before requesting permissions from the desktop bridge', async () => {
    const receive =
      testRunner.fn<(channel: string, callback: (value: Record<string, number>) => void) => void>();
    const send = testRunner.fn<(channel: string) => void>();
    testRunner.stubGlobal('desktopApi', { platform: 'darwin', receive, send });

    const pending = permissionSecretsFromApp();

    expect(receive).toHaveBeenCalledWith('plugin-permission-secrets', expect.any(Function));
    expect(send).toHaveBeenCalledWith('request-plugin-permission-secrets');
    expect(receive.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    receive.mock.calls[0][1]({ 'runCmd-example': 123 });
    await expect(pending).resolves.toEqual({ 'runCmd-example': 123 });
  });

  it('resolves without permissions in the standalone web app', async () => {
    testRunner.stubGlobal('desktopApi', undefined);

    await expect(permissionSecretsFromApp()).resolves.toEqual({});
  });
});
