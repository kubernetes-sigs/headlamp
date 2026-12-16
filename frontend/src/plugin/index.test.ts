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
import {
  applyPluginPriority,
  beforePluginStartupDeadline,
  fetchAndExecutePlugins,
  initializePlugins,
  loadMonacoEditorForPlugins,
  loadMuiLabForPlugins,
  permissionSecretsFromApp,
} from './index';
import { PluginInfo } from './pluginsSlice';
import Registry from './registry';

describe('private GitHub OAuth loader injection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([true, false])(
    'executes plugins with only the exact grant receiving OAuth (desktop=%s)',
    async desktop => {
      const probes: Record<string, unknown> = {};
      const pending: Promise<unknown>[] = [];
      vi.stubGlobal('oauthLoaderProbes', probes);
      vi.stubGlobal('oauthLoaderPending', pending);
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
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request) => {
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
      vi.stubGlobal(
        'desktopApi',
        desktop
          ? {
              receive: (channel: string, callback: (value: object) => void) => {
                if (channel === 'plugin-permission-secrets') callback({});
              },
              send: vi.fn(),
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

      await fetchAndExecutePlugins([], vi.fn(), vi.fn());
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

describe('beforePluginStartupDeadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects work that does not finish within the remaining startup budget', async () => {
    vi.useFakeTimers();
    const result = beforePluginStartupDeadline(new Promise(() => {}), Date.now() + 100);
    const rejection = expect(result).rejects.toThrow('Plugin startup timed out');

    await vi.advanceTimersByTimeAsync(100);

    await rejection;
  });

  it('rejects an already expired startup budget without scheduling more work', async () => {
    vi.useFakeTimers();

    await expect(beforePluginStartupDeadline(Promise.resolve('late'), Date.now())).rejects.toThrow(
      'Plugin startup timed out'
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the deadline timer when startup completes or rejects early', async () => {
    vi.useFakeTimers();
    await expect(
      beforePluginStartupDeadline(Promise.resolve('ready'), Date.now() + 100)
    ).resolves.toBe('ready');
    const error = new Error('plugin failed');
    await expect(beforePluginStartupDeadline(Promise.reject(error), Date.now() + 100)).rejects.toBe(
      error
    );
    expect(vi.getTimerCount()).toBe(0);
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
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects failed plugin metadata downloads without publishing incomplete settings', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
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
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('desktopApi', undefined);
    const onSettingsChange = vi.fn();
    const onIncompatible = vi.fn();
    window.plugins = {};

    await expect(
      fetchAndExecutePlugins([], onSettingsChange, onIncompatible)
    ).rejects.toMatchObject({ status: 503 });

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(onSettingsChange).not.toHaveBeenCalled();
    expect(onIncompatible).not.toHaveBeenCalled();
  });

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
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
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
      vi.stubGlobal('fetch', fetch);
      vi.stubGlobal('desktopApi', undefined);
      window.plugins = {};

      await expect(fetchAndExecutePlugins([], vi.fn(), vi.fn())).resolves.toBeUndefined();

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(
        requestHeaders.every(headers => headers.get('X-HEADLAMP_BACKEND-TOKEN') === null)
      ).toBe(true);
    }
  );

  it('gives each plugin a registry and continues after one plugin fails', async () => {
    const error = new Error('initialization failed');
    const broken = vi.fn(() => {
      throw error;
    });
    const healthy = vi.fn();
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    window.plugins = { broken: { initialize: broken }, healthy: { initialize: healthy } };

    await initializePlugins();

    expect(broken).toHaveBeenCalledWith(expect.any(Registry));
    expect(healthy).toHaveBeenCalledWith(expect.any(Registry));
    expect(logError).toHaveBeenCalledWith('Plugin initialize() error in broken:', error);
  });
});

describe('monaco-editor for plugins', () => {
  const originalPlugins = window.plugins;
  const originalMonacoEditor = window.pluginLib.MonacoEditor;
  const monacoEditor = { editor: { create: () => {} } };
  let loaderConfigSpy: ReturnType<typeof vi.spyOn>;
  let loaderInitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    loaderConfigSpy = vi.spyOn(loader, 'config').mockImplementation(() => {});
    loaderInitSpy = vi
      .spyOn(loader, 'init')
      .mockResolvedValue(monacoEditor as unknown as Awaited<ReturnType<typeof loader.init>>);
  });

  afterEach(() => {
    window.pluginLib.MonacoEditor = originalMonacoEditor;
    window.plugins = originalPlugins;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubPlugins(...sources: string[]) {
    const report = vi.fn();
    vi.stubGlobal('report', report);
    vi.stubGlobal('desktopApi', undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>().mockImplementation(async input => {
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

    await fetchAndExecutePlugins([], vi.fn(), vi.fn());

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
    vi.useFakeTimers();
    loaderInitSpy.mockReturnValue(
      new Promise(() => {}) as unknown as ReturnType<typeof loader.init>
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const report = stubPlugins(
      'report(typeof pluginLib.MonacoEditor);',
      "pluginLib.Headlamp.registerPlugin('healthy', { initialize: () => report('initialized') });"
    );

    const loading = fetchAndExecutePlugins([], vi.fn(), vi.fn());
    await vi.advanceTimersByTimeAsync(30000);

    await expect(loading).resolves.toBeUndefined();
    expect(report).toHaveBeenCalledWith('initialized');
  });
});

describe('@mui/lab for plugins', () => {
  const originalMuiLab = window.pluginLib.MuiLab;
  const muiLab = { LoadingButton: () => null };

  beforeEach(() => {
    window.pluginLib.MuiLab = undefined;
    vi.doMock('@mui/lab', () => muiLab);
  });

  afterEach(() => {
    window.pluginLib.MuiLab = originalMuiLab;
    vi.doUnmock('@mui/lab');
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    { access: 'dot notation', source: 'pluginLib.MuiLab' },
    { access: 'optional chaining', source: 'pluginLib?.MuiLab' },
    { access: 'bracket notation', source: "pluginLib['MuiLab']" },
    { access: 'an alias of pluginLib', source: 'const lib = window.pluginLib; lib.MuiLab' },
  ])('loads it for a plugin that reads it with $access', async ({ source }) => {
    await loadMuiLabForPlugins([source], Date.now() + 30000);

    expect(window.pluginLib.MuiLab?.LoadingButton).toBe(muiLab.LoadingButton);
  });

  it('does not load it for a plugin that does not read MuiLab', async () => {
    await loadMuiLabForPlugins(['const MuiLab = pluginLib.MuiMaterial;'], Date.now() + 30000);

    expect(window.pluginLib.MuiLab).toBeUndefined();
  });

  it('logs and resolves when loading @mui/lab stalls past half the deadline', async () => {
    vi.useFakeTimers();
    vi.doMock('@mui/lab', () => new Promise(() => {}));
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const loading = loadMuiLabForPlugins(['pluginLib.MuiLab'], Date.now() + 10000);
    await vi.advanceTimersByTimeAsync(10000);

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
    vi.unstubAllGlobals();
  });

  it('registers the response listener before requesting permissions from the desktop bridge', async () => {
    const receive =
      vi.fn<(channel: string, callback: (value: Record<string, number>) => void) => void>();
    const send = vi.fn<(channel: string) => void>();
    vi.stubGlobal('desktopApi', { platform: 'darwin', receive, send });

    const pending = permissionSecretsFromApp();

    expect(receive).toHaveBeenCalledWith('plugin-permission-secrets', expect.any(Function));
    expect(send).toHaveBeenCalledWith('request-plugin-permission-secrets');
    expect(receive.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
    receive.mock.calls[0][1]({ 'runCmd-example': 123 });
    await expect(pending).resolves.toEqual({ 'runCmd-example': 123 });
  });

  it('resolves without permissions in the standalone web app', async () => {
    vi.stubGlobal('desktopApi', undefined);

    await expect(permissionSecretsFromApp()).resolves.toEqual({});
  });
});
