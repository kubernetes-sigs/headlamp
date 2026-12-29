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
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { ApiError } from '../lib/k8s/api/v2/ApiError';
import { clusterFetch } from '../lib/k8s/api/v2/fetch';
import adminSettingsReducer, {
  clearClusterSettings,
  markClusterSettingsReady,
  setAdminSettings,
  setClusterSettings,
} from './adminSettingsSlice';
import { useClusterDefinedSettings } from './fetchClusterSettings';
import { applyAdminSettings, parseAdminSettings } from './parseAdminSettings';

rstest.mock('../lib/k8s/api/v2/fetch', () => ({ clusterFetch: testRunner.fn() }));

const queryClients: QueryClient[] = [];
const response = (data: unknown) =>
  new Response(JSON.stringify({ data: { 'settings.json': JSON.stringify(data) } }));

function renderSettings(
  clusterDefinedSettings: any = ['prod'],
  clusterNames = ['prod', 'dev'],
  statelessClusterNames: string[] = []
) {
  const clusters = Object.fromEntries(clusterNames.map(name => [name, {}]));
  const statelessClusters = Object.fromEntries(statelessClusterNames.map(name => [name, {}]));
  const store = configureStore({
    reducer: {
      adminSettings: adminSettingsReducer,
      config: () => ({ clusters, statelessClusters, allClusters: null }),
    },
    preloadedState: {
      adminSettings: applyAdminSettings(parseAdminSettings({ clusterDefinedSettings })),
    },
  });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClients.push(queryClient);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </Provider>
  );
  const hook = renderHook(() => useClusterDefinedSettings(), { wrapper });
  return { ...hook, store, queryClient };
}

beforeEach(() => {
  testRunner.mocked(clusterFetch).mockReset();
});

afterEach(async () => {
  cleanup();
  for (const client of queryClients.splice(0)) {
    await client.cancelQueries();
    client.clear();
  }
  testRunner.useRealTimers();
});

describe('cluster settings sources', () => {
  it('clears one or all cluster settings and updates readiness explicitly', () => {
    const initial = adminSettingsReducer(
      undefined,
      setClusterSettings({ prod: { timezone: 'UTC' }, dev: { timezone: 'Asia/Tokyo' } })
    );
    const ready = adminSettingsReducer(initial, markClusterSettingsReady(['prod', 'dev']));
    expect(ready.clusterSettingsReady).toEqual({ prod: true, dev: true });

    const oneCleared = adminSettingsReducer(ready, clearClusterSettings('prod'));
    expect(oneCleared.clusterSettings).toEqual({ dev: { timezone: 'Asia/Tokyo' } });
    expect(oneCleared.clusterSettingsReady).toEqual({ dev: true });

    const allCleared = adminSettingsReducer(oneCleared, clearClusterSettings());
    expect(allCleared.clusterSettings).toEqual({});
    expect(allCleared.clusterSettingsReady).toEqual({});
  });

  it('fetches declared ConfigMaps with cluster credentials and the conventional namespace', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(response({ timezone: 'UTC' }));
    const { store } = renderSettings();

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        prod: { timezone: 'UTC' },
      })
    );
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({ prod: true });
    expect(clusterFetch).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/namespaces/headlamp-tools/configmaps/headlamp-settings',
      { cluster: 'prod', method: 'GET' }
    );
  });

  it('fetches settings for a browser-imported cluster', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(response({ timezone: 'UTC' }));
    const { store } = renderSettings(['*'], [], ['browser-cluster']);

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        'browser-cluster': { timezone: 'UTC' },
      })
    );
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({
      'browser-cluster': true,
    });
    expect(clusterFetch).toHaveBeenCalledExactlyOnceWith(
      '/api/v1/namespaces/headlamp-tools/configmaps/headlamp-settings',
      { cluster: 'browser-cluster', method: 'GET' }
    );
  });

  it('decodes UTF-8 Secret settings', async () => {
    const settings = { plugins: { example: { message: '你好 🌍' } } };
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { 'settings.json': Buffer.from(JSON.stringify(settings)).toString('base64') },
        })
      )
    );
    const { store } = renderSettings({
      prod: [{ name: 'policy', namespace: 'platform', type: 'Secret' }],
    });

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({ prod: settings })
    );
    expect(clusterFetch).toHaveBeenCalledWith('/api/v1/namespaces/platform/secrets/policy', {
      cluster: 'prod',
      method: 'GET',
    });
  });

  it('merges wildcard sources before cluster-specific sources without modifying another cluster', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockImplementation(async url =>
        String(url).endsWith('/specific')
          ? response({ plugins: { example: { endpoint: 'prod', list: [2] } } })
          : response({ plugins: { example: { endpoint: 'shared', keep: true, list: [1] } } })
      );
    const { store } = renderSettings({
      '*': [{ name: 'shared' }],
      prod: [{ name: 'specific' }],
    });

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        prod: { plugins: { example: { endpoint: 'prod', keep: true, list: [2] } } },
        dev: { plugins: { example: { endpoint: 'shared', keep: true, list: [1] } } },
      })
    );
  });

  it.each([null, [], ['not-settings'], 'not-settings', 42, true])(
    'treats non-object JSON (%j) as a failed source',
    async invalid => {
      testRunner
        .mocked(clusterFetch)
        .mockResolvedValueOnce(response(invalid))
        .mockResolvedValueOnce(response({ timezone: 'UTC' }));
      const { store, queryClient } = renderSettings({
        prod: [{ name: 'invalid' }, { name: 'valid' }],
      });

      await waitFor(() => expect(queryClient.isFetching()).toBe(0));
      expect(store.getState().adminSettings.clusterSettings).toEqual({});
      expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});
      expect(clusterFetch).toHaveBeenCalledTimes(1);
    }
  );

  it.each([
    new Response(JSON.stringify({ data: {} })),
    new Response(JSON.stringify({ data: { 'settings.json': '{invalid' } })),
  ])('falls back when a ConfigMap has missing or malformed settings', async invalidResponse => {
    testRunner.mocked(clusterFetch).mockResolvedValue(invalidResponse);
    const { store, queryClient } = renderSettings();

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
  });

  it('falls back when Secret data is not base64', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValue(
        new Response(JSON.stringify({ data: { 'settings.json': '!!!invalid!!!' } }))
      );
    const { store, queryClient } = renderSettings({ prod: [{ name: 'policy', type: 'Secret' }] });

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
  });

  it('rejects malformed UTF-8 Secret data', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { 'settings.json': Buffer.from([0xc3, 0x28]).toString('base64') },
        })
      )
    );
    const { store, queryClient } = renderSettings({
      prod: [{ name: 'policy', type: 'Secret' }],
    });

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).not.toHaveProperty('prod');
  });

  it('marks an authoritative empty source result ready without creating settings', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(new Response(JSON.stringify({ data: {} })));
    const { store, queryClient } = renderSettings();

    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({ prod: true });
  });

  it('does not become ready after the initial configured source fetch fails', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValue(
        new Response(JSON.stringify({ data: { 'settings.json': '!!!invalid!!!' } }))
      );
    const { store, queryClient } = renderSettings({
      prod: [{ name: 'policy', type: 'Secret' }],
    });

    await waitFor(() => expect(clusterFetch).toHaveBeenCalled());
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});
  });

  it.each(['constructor', '__proto__'])(
    'marks the prototype-named configured cluster %s as ready',
    async clusterName => {
      testRunner.mocked(clusterFetch).mockResolvedValue(response({ timezone: 'UTC' }));
      const sources = Object.fromEntries([[clusterName, [{ name: 'policy' }]]]);
      const { store } = renderSettings(sources, [clusterName]);

      await waitFor(() =>
        expect(
          Object.hasOwn(store.getState().adminSettings.clusterSettingsReady, clusterName)
        ).toBe(true)
      );
      expect(store.getState().adminSettings.clusterSettingsReady[clusterName]).toBe(true);
      expect(Object.hasOwn(store.getState().adminSettings.clusterSettings, clusterName)).toBe(true);
      expect(store.getState().adminSettings.clusterSettings[clusterName]).toEqual({
        timezone: 'UTC',
      });
    }
  );

  it('publishes a healthy cluster without waiting for an unrelated hanging fetch', async () => {
    testRunner.mocked(clusterFetch).mockImplementation((_url, init) => {
      const cluster = (init as (RequestInit & { cluster?: string }) | undefined)?.cluster;
      return cluster === 'slow'
        ? (new Promise(() => {}) as Promise<Response>)
        : Promise.resolve(response({ timezone: 'UTC' }));
    });
    const { store } = renderSettings({ '*': [{ name: 'policy' }] }, ['fast', 'slow']);

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettingsReady.fast).toBe(true)
    );
    expect(store.getState().adminSettings.clusterSettings).toEqual({
      fast: { timezone: 'UTC' },
    });
    expect(store.getState().adminSettings.clusterSettingsReady.slow).toBeUndefined();
  });

  it('does not apply partial settings after an RBAC denial', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }))
      .mockResolvedValueOnce(response({ timezone: 'UTC' }));
    const { store } = renderSettings({
      prod: [{ name: 'forbidden' }, { name: 'allowed' }],
    });

    await waitFor(() => expect(store.getState().adminSettings.clusterSettings).toEqual({}));
    expect(clusterFetch).toHaveBeenCalledTimes(1);
  });

  it('polls updates and removes settings when a source is deleted', async () => {
    testRunner.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValueOnce(response({ timezone: 'UTC' }))
      .mockResolvedValueOnce(response({ timezone: 'Asia/Tokyo' }))
      .mockRejectedValueOnce(new ApiError('Not Found', { status: 404 }));
    const { store } = renderSettings();

    await act(() => testRunner.advanceTimersByTimeAsync(100));
    expect(store.getState().adminSettings.clusterSettings).toEqual({ prod: { timezone: 'UTC' } });
    await act(() => testRunner.advanceTimersByTimeAsync(60_000));
    expect(store.getState().adminSettings.clusterSettings).toEqual({
      prod: { timezone: 'Asia/Tokyo' },
    });
    await act(() => testRunner.advanceTimersByTimeAsync(60_000));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
  });

  it('clears fetched values when sources are removed', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(response({ timezone: 'UTC' }));
    const { store } = renderSettings();

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        prod: { timezone: 'UTC' },
      })
    );
    act(() => store.dispatch(setAdminSettings(parseAdminSettings({}))));
    await waitFor(() => expect(store.getState().adminSettings.clusterSettings).toEqual({}));
    expect(clusterFetch).toHaveBeenCalledTimes(1);
  });

  it('clears stale cluster settings when a cluster source changes and the new source fails', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValueOnce(response({ timezone: 'UTC' }))
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));
    const { store } = renderSettings({ prod: [{ name: 'source-a' }] });

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({ prod: { timezone: 'UTC' } })
    );

    act(() =>
      store.dispatch(
        setAdminSettings(
          parseAdminSettings({
            clusterDefinedSettings: { prod: [{ name: 'source-b' }] },
          })
        )
      )
    );

    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(2));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
  });

  it('does not fetch clusters without configured sources', () => {
    renderSettings([]);
    expect(clusterFetch).not.toHaveBeenCalled();
  });

  it('retains cached values when an equivalent effective source list is re-applied', async () => {
    testRunner.mocked(clusterFetch).mockResolvedValue(response({ timezone: 'UTC' }));
    const { store } = renderSettings({ prod: [{ name: 'source-a' }] });

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({ prod: { timezone: 'UTC' } })
    );

    act(() =>
      store.dispatch(
        setAdminSettings(
          parseAdminSettings({
            clusterDefinedSettings: { prod: [{ name: 'source-a' }] },
          })
        )
      )
    );

    expect(store.getState().adminSettings.clusterSettings).toEqual({
      prod: { timezone: 'UTC' },
    });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(2));
  });

  it('clears cached values when a wildcard source changes', async () => {
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValueOnce(response({ timezone: 'UTC' }))
      .mockResolvedValueOnce(response({ locale: 'en-US' }))
      .mockRejectedValueOnce(new ApiError('Forbidden', { status: 403 }));
    const { store } = renderSettings(
      {
        '*': [{ name: 'global-a' }],
        prod: [{ name: 'source-a' }],
      },
      ['prod']
    );

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        prod: { timezone: 'UTC', locale: 'en-US' },
      })
    );

    act(() =>
      store.dispatch(
        setAdminSettings(
          parseAdminSettings({
            clusterDefinedSettings: {
              '*': [{ name: 'global-b' }],
              prod: [{ name: 'source-a' }],
            },
          })
        )
      )
    );

    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(3));
  });
});
