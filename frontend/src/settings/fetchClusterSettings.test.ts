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

import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type PropsWithChildren } from 'react';
import { Provider } from 'react-redux';
import { encodeBase64 } from '../helpers/base64';
import { ApiError } from '../lib/k8s/api/v2/ApiError';
import { clusterFetch } from '../lib/k8s/api/v2/fetch';
import { resetAccessibleNamespaces } from '../lib/queryClient';
import configReducer, { setConfig } from '../redux/configSlice';
import adminSettingsReducer, {
  markClusterSettingsReady,
  setAdminSettings,
  setClusterSettings,
} from './adminSettingsSlice';
import {
  fetchAllClusterSettings,
  fetchSource,
  hasConfiguredClusterSettingsSources,
  useClusterDefinedSettings,
} from './fetchClusterSettings';

rstest.mock('../lib/k8s/api/v2/fetch', () => ({
  clusterFetch: testRunner.fn(),
}));

describe('hasConfiguredClusterSettingsSources', () => {
  it.each(['constructor', 'hasOwnProperty', '__proto__'])(
    'ignores inherited sources for %s',
    clusterName => {
      expect(hasConfiguredClusterSettingsSources({}, clusterName)).toBe(false);
    }
  );

  it('counts explicitly declared own cluster sources', () => {
    expect(
      hasConfiguredClusterSettingsSources(
        { constructor: [{ name: 'settings', type: 'ConfigMap' }] },
        'constructor'
      )
    ).toBe(true);
  });
});

describe('fetchSource', () => {
  const clusterName = 'bravo';

  it('correctly decodes UTF-8 text from Secret data', async () => {
    const jsonString = JSON.stringify({
      plugins: { demo: { label: 'café', desc: '🚀 multi-byte' } },
    });
    const encoded = encodeBase64(jsonString);

    testRunner.mocked(clusterFetch).mockResolvedValueOnce({
      json: async () => ({
        data: {
          'settings.json': encoded,
        },
      }),
    } as any);

    const result = await fetchSource(clusterName, {
      name: 'example-settings',
      type: 'Secret',
      namespace: 'headlamp-tools',
    });

    expect(result).toEqual({
      plugins: {
        demo: {
          label: 'café',
          desc: '🚀 multi-byte',
        },
      },
    });
  });

  it('loads plain UTF-8 text from ConfigMap data', async () => {
    const jsonString = JSON.stringify({ plugins: { demo: { label: 'café' } } });

    testRunner.mocked(clusterFetch).mockResolvedValueOnce({
      json: async () => ({
        data: {
          'settings.json': jsonString,
        },
      }),
    } as any);

    const result = await fetchSource(clusterName, {
      name: 'example-config',
      type: 'ConfigMap',
      namespace: 'headlamp-tools',
    });

    expect(result).toEqual({
      plugins: {
        demo: {
          label: 'café',
        },
      },
    });
  });

  it('handles standard ASCII Secret settings', async () => {
    const jsonString = JSON.stringify({ timezone: 'UTC' });
    const encoded = btoa(jsonString);

    testRunner.mocked(clusterFetch).mockResolvedValueOnce({
      json: async () => ({
        data: {
          'settings.json': encoded,
        },
      }),
    } as any);

    const result = await fetchSource(clusterName, {
      name: 'ascii-settings',
      type: 'Secret',
    });

    expect(result).toEqual({ timezone: 'UTC' });
  });

  it('returns null when secret data is missing settings.json', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValueOnce({
      json: async () => ({
        data: {},
      }),
    } as any);

    const result = await fetchSource(clusterName, {
      name: 'missing-settings',
      type: 'Secret',
    });

    expect(result).toBeNull();
  });

  it('propagates read failures rather than treating them as absent settings', async () => {
    testRunner.mocked(clusterFetch).mockRejectedValueOnce(new Error('Forbidden'));

    await expect(
      fetchSource(clusterName, {
        name: 'forbidden-settings',
        type: 'Secret',
      })
    ).rejects.toThrow('Forbidden');
  });
});

describe('fetchAllClusterSettings', () => {
  it('preserves prototype-named values while merging multiple sources', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValueOnce(
        Response.json({
          data: {
            'settings.json': JSON.stringify(
              JSON.parse(
                '{"plugins":{"example":{"constructor":"first","__proto__":{"first":true}}}}'
              )
            ),
          },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          data: {
            'settings.json': JSON.stringify(
              JSON.parse('{"plugins":{"example":{"prototype":"last","__proto__":{"second":true}}}}')
            ),
          },
        })
      );

    const result = await fetchAllClusterSettings(
      { prod: [{ name: 'first' }, { name: 'second' }] },
      ['prod']
    );
    const settings = result.settings.prod.plugins.example;

    expect(settings.constructor).toBe('first');
    expect(settings.prototype).toBe('last');
    expect(Object.hasOwn(settings, '__proto__')).toBe(true);
    expect(settings.__proto__).toEqual({ first: true, second: true });
  });

  it('stores settings for a cluster named __proto__ as an own property', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValueOnce(
      Response.json({
        data: { 'settings.json': JSON.stringify({ retained: true }) },
      })
    );
    const sources = Object.fromEntries([['__proto__', [{ name: 'settings', type: 'ConfigMap' }]]]);

    const result = await fetchAllClusterSettings(sources, ['__proto__']);

    expect(Object.hasOwn(result.settings, '__proto__')).toBe(true);
    expect(result.settings.__proto__).toEqual({ retained: true });
    expect(result.completeClusters).toEqual(['__proto__']);
  });

  it('ignores inherited source properties for browser context names', async () => {
    testRunner.mocked(clusterFetch).mockClear();

    await expect(fetchAllClusterSettings({}, ['constructor', 'toString'])).resolves.toEqual({
      settings: {},
      completeClusters: [],
    });
    expect(clusterFetch).not.toHaveBeenCalled();
  });

  it('keeps wildcard settings for a __proto__ cluster as an own key', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValueOnce(
        Response.json({ data: { 'settings.json': JSON.stringify({ retained: true }) } })
      );

    const result = await fetchAllClusterSettings(
      { '*': [{ name: 'settings', type: 'ConfigMap' }] },
      ['__proto__']
    );

    expect(Object.hasOwn(result.settings, '__proto__')).toBe(true);
    expect(result.settings.__proto__).toEqual({ retained: true });
    expect(result.completeClusters).toEqual(['__proto__']);
  });

  it('continues past authoritative missing sources while retaining later settings', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockRejectedValueOnce(new ApiError('not found', { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({ data: { 'settings.json': JSON.stringify({ retained: true }) } })
      );

    await expect(
      fetchAllClusterSettings(
        {
          prod: [
            { name: 'missing', type: 'ConfigMap' },
            { name: 'present', type: 'ConfigMap' },
          ],
        },
        ['prod']
      )
    ).resolves.toEqual({ settings: { prod: { retained: true } }, completeClusters: ['prod'] });
  });

  it('does not publish a partial merge or continue to later sources after an RBAC denial', async () => {
    testRunner.mocked(clusterFetch).mockClear();
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValueOnce(Response.json({ data: { 'settings.json': '{"wildcard":true}' } }))
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));

    await expect(
      fetchAllClusterSettings(
        {
          '*': [{ name: 'wildcard' }],
          prod: [{ name: 'override', type: 'Secret' }, { name: 'later' }],
        },
        ['prod']
      )
    ).resolves.toEqual({ settings: {}, completeClusters: [] });
    expect(clusterFetch).toHaveBeenCalledTimes(2);
  });

  it('loads UTF-8 Secret settings for an explicitly named cluster', async () => {
    const bravoSettings = { plugins: { demo: { label: 'café' } } };
    const encoded = encodeBase64(JSON.stringify(bravoSettings));

    testRunner.mocked(clusterFetch).mockResolvedValueOnce({
      json: async () => ({
        data: {
          'settings.json': encoded,
        },
      }),
    } as any);

    const result = await fetchAllClusterSettings(
      {
        bravo: [{ name: 'example-settings', type: 'Secret', namespace: 'headlamp-tools' }],
      },
      ['bravo']
    );

    expect(result).toEqual({
      settings: {
        bravo: {
          plugins: {
            demo: {
              label: 'café',
            },
          },
        },
      },
      completeClusters: ['bravo'],
    });
  });

  describe('useClusterDefinedSettings', () => {
    it('clears stale settings in a custom provider while replacement fetches are pending', async () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      const sources = {
        prod: [{ name: 'private-settings', type: 'ConfigMap', namespace: 'headlamp-tools' }],
      };
      customStore.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
          sources,
        })
      );
      customStore.dispatch(setConfig({ clusters: { prod: {} as any } }));
      customStore.dispatch(setClusterSettings({ prod: { private: true } }));
      const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
      const initialRevision = customStore.getState().adminSettings.clusterSettingsRevision;
      client.setQueryData(['cluster-defined-settings', 'prod', sources.prod, initialRevision], {
        clusterName: 'prod',
        data: { private: true },
        failed: false,
        identityCurrent: true,
      });
      let resolveNext!: (value: Response) => void;
      testRunner
        .mocked(clusterFetch)
        .mockReturnValueOnce(new Promise(resolve => (resolveNext = resolve)) as Promise<Response>);
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });
      renderHook(() => useClusterDefinedSettings(), { wrapper });
      await waitFor(() =>
        expect(customStore.getState().adminSettings.clusterSettings).toEqual({
          prod: { private: true },
        })
      );

      const fetchCountBeforeReset = testRunner.mocked(clusterFetch).mock.calls.length;
      resetAccessibleNamespaces('prod');

      await waitFor(() => expect(customStore.getState().adminSettings.clusterSettings).toEqual({}));
      await waitFor(() =>
        expect(testRunner.mocked(clusterFetch).mock.calls.length).toBeGreaterThan(
          fetchCountBeforeReset
        )
      );

      resolveNext({
        json: async () => ({
          data: { 'settings.json': JSON.stringify({ private: false }) },
        }),
      } as Response);
      await waitFor(() =>
        expect(customStore.getState().adminSettings.clusterSettings).toEqual({
          prod: { private: false },
        })
      );
    });

    it('applies consecutive cluster resets to the current provider state', async () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      customStore.dispatch(setClusterSettings({ prod: { private: true }, dev: { private: true } }));
      const client = new QueryClient();
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });
      renderHook(() => useClusterDefinedSettings(), { wrapper });

      act(() => {
        resetAccessibleNamespaces('prod');
        resetAccessibleNamespaces('dev');
      });

      expect(customStore.getState().adminSettings.clusterSettings).toEqual({});
    });

    it('keeps a retained provider store cleared after unmount, reset, and remount', () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      customStore.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
          sources: {
            prod: [{ name: 'settings', type: 'ConfigMap' }],
            dev: [{ name: 'settings', type: 'ConfigMap' }],
          },
        })
      );
      customStore.dispatch(setConfig({ clusters: { prod: {} as any, dev: {} as any } }));
      customStore.dispatch(
        setClusterSettings({ prod: { private: true }, dev: { retained: true } })
      );
      const client = new QueryClient();
      testRunner.mocked(clusterFetch).mockReturnValue(new Promise(() => {}) as Promise<Response>);
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });
      const { unmount } = renderHook(() => useClusterDefinedSettings(), { wrapper });

      unmount();
      act(() => resetAccessibleNamespaces('prod'));

      expect(customStore.getState().adminSettings.clusterSettings).toEqual({
        dev: { retained: true },
      });

      const remounted = renderHook(() => useClusterDefinedSettings(), { wrapper });
      expect(customStore.getState().adminSettings.clusterSettings).toEqual({
        dev: { retained: true },
      });
      remounted.unmount();
    });

    it('clears readiness when a cluster disappears from the inventory', async () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      const sources = {
        prod: [{ name: 'settings', type: 'ConfigMap' }],
      };
      customStore.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
          sources,
        })
      );
      customStore.dispatch(setConfig({ clusters: { prod: {} as any } }));
      customStore.dispatch(setClusterSettings({}));
      customStore.dispatch(markClusterSettingsReady(['prod']));
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });
      testRunner.mocked(clusterFetch).mockResolvedValue(Response.json({ data: {} }));
      const view = renderHook(() => useClusterDefinedSettings(), { wrapper });

      await waitFor(() =>
        expect(customStore.getState().adminSettings.clusterSettingsReady.prod).toBe(true)
      );
      act(() => customStore.dispatch(setConfig({ clusters: {} })));
      await waitFor(() =>
        expect(
          Object.hasOwn(customStore.getState().adminSettings.clusterSettingsReady, 'prod')
        ).toBe(false)
      );
      view.unmount();
    });

    it('clears a removed settings entry on a consecutive identical refetch', async () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      const sources = {
        prod: [{ name: 'settings', type: 'ConfigMap' }],
      };
      customStore.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
          sources,
        })
      );
      customStore.dispatch(setConfig({ clusters: { prod: {} as any } }));
      testRunner
        .mocked(clusterFetch)
        .mockResolvedValueOnce(
          Response.json({
            data: { 'settings.json': JSON.stringify({ private: true }) },
          })
        )
        .mockResolvedValueOnce(Response.json({ data: {} }));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });

      renderHook(() => useClusterDefinedSettings(), { wrapper });
      await waitFor(() =>
        expect(customStore.getState().adminSettings.clusterSettings).toEqual({
          prod: { private: true },
        })
      );

      await act(async () => {
        await client.refetchQueries({
          queryKey: [
            'cluster-defined-settings',
            'prod',
            sources.prod,
            customStore.getState().adminSettings.clusterSettingsRevision,
          ],
          exact: true,
        });
      });
      await waitFor(() => expect(customStore.getState().adminSettings.clusterSettings).toEqual({}));
    });

    it('removes authoritative missing settings while preserving failed clusters', async () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      customStore.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
          sources: {
            prod: [{ name: 'settings', type: 'ConfigMap' }],
            dev: [{ name: 'settings', type: 'ConfigMap' }],
          },
        })
      );
      customStore.dispatch(setConfig({ clusters: { prod: {} as any, dev: {} as any } }));
      customStore.dispatch(setClusterSettings({ prod: { stale: true }, dev: { retained: true } }));
      testRunner.mocked(clusterFetch).mockImplementation(async (_url, init) => {
        if ((init as RequestInit & { cluster?: string }).cluster === 'dev') {
          throw new Error('denied');
        }
        return Response.json({ data: {} });
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });

      renderHook(() => useClusterDefinedSettings(), { wrapper });

      await waitFor(() =>
        expect(customStore.getState().adminSettings.clusterSettings).toEqual({
          dev: { retained: true },
        })
      );
    });

    it('prunes settings for clusters outside the configured source set', async () => {
      const customStore = configureStore({
        reducer: { adminSettings: adminSettingsReducer, config: configReducer },
      });
      customStore.dispatch(
        setAdminSettings({
          defaults: {},
          display: {},
          clusterDefinedSettings: {},
          clusterDefined: {},
          sources: { prod: [{ name: 'settings', type: 'ConfigMap' }] },
        })
      );
      customStore.dispatch(setConfig({ clusters: { prod: {} as any } }));
      customStore.dispatch(
        setClusterSettings({ prod: { current: true }, removed: { stale: true } })
      );
      const client = new QueryClient();
      const wrapper = ({ children }: PropsWithChildren) =>
        createElement(Provider, {
          store: customStore,
          children: createElement(QueryClientProvider, { client, children }),
        });

      renderHook(() => useClusterDefinedSettings(), { wrapper });

      await waitFor(() =>
        expect(customStore.getState().adminSettings.clusterSettings).toEqual({
          prod: { current: true },
        })
      );
    });
  });

  it('discards settings resolved for a previous identity', async () => {
    let resolveOld!: (value: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockReturnValueOnce(new Promise(resolve => (resolveOld = resolve)) as Promise<Response>);
    const pending = fetchAllClusterSettings(
      { bravo: [{ name: 'private-settings', type: 'ConfigMap' }] },
      ['bravo']
    );

    resetAccessibleNamespaces('bravo');
    resolveOld({
      json: async () => ({
        data: { 'settings.json': JSON.stringify({ private: true }) },
      }),
    } as Response);

    await expect(pending).resolves.toEqual({ settings: {}, completeClusters: [] });
  });

  it('rechecks the first cluster after another cluster finishes', async () => {
    testRunner.mocked(clusterFetch).mockClear();
    let resolveBravo!: (value: Response) => void;
    let resolveCharlie!: (value: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockReturnValueOnce(new Promise(resolve => (resolveBravo = resolve)) as Promise<Response>)
      .mockReturnValueOnce(new Promise(resolve => (resolveCharlie = resolve)) as Promise<Response>);
    const pending = fetchAllClusterSettings(
      {
        bravo: [{ name: 'bravo-settings', type: 'ConfigMap' }],
        charlie: [{ name: 'charlie-settings', type: 'ConfigMap' }],
      },
      ['bravo', 'charlie']
    );

    resolveBravo({
      json: async () => ({
        data: { 'settings.json': JSON.stringify({ user: 'old-bravo' }) },
      }),
    } as Response);
    await testRunner.waitFor(() =>
      expect(testRunner.mocked(clusterFetch)).toHaveBeenCalledTimes(2)
    );
    resetAccessibleNamespaces('bravo');
    resolveCharlie({
      json: async () => ({
        data: { 'settings.json': JSON.stringify({ user: 'new-charlie' }) },
      }),
    } as Response);

    await expect(pending).resolves.toEqual({
      settings: { charlie: { user: 'new-charlie' } },
      completeClusters: ['charlie'],
    });
  });
});
