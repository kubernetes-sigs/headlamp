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
import { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { useClusterPreOpen } from '../components/App/useClusterPreOpen';
import { encodeBase64 } from '../helpers/base64';
import { setToken } from '../lib/auth';
import { ApiError } from '../lib/k8s/api/v2/ApiError';
import { backendFetch, clusterFetch } from '../lib/k8s/api/v2/fetch';
import {
  rememberAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
} from '../lib/preparedClusterConnection';
import { resetAccessibleNamespaces } from '../lib/queryClient';
import {
  registerClusterPreOpenHook,
  resetClusterPreOpenHooksForTests,
} from '../plugin/clusterPreOpen';
import { pluginsLoaded, pluginsLoadFailed } from '../plugin/pluginsSlice';
import { ClusterPreOpenContext, clusterPreOpenHooksChanged } from '../redux/clusterProviderSlice';
import { setConfig, setStatelessConfig, setStatelessConfigError } from '../redux/configSlice';
import reducers from '../redux/reducers/reducers';
import { findKubeconfigByClusterName } from '../stateless/findKubeconfigByClusterName';
import { setAdminSettings, SettingsSource } from './adminSettingsSlice';
import { useClusterDefinedSettings } from './fetchClusterSettings';

rstest.mock('../lib/k8s/api/v2/fetch', () => ({
  backendFetch: testRunner.fn(),
  clusterFetch: testRunner.fn(),
}));
rstest.mock('../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn(),
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeStore() {
  return configureStore({ reducer: reducers });
}

describe('cluster-defined settings preparation', () => {
  let client: QueryClient;
  let store: ReturnType<typeof makeStore>;
  let hook: ReturnType<typeof testRunner.fn<(context: ClusterPreOpenContext) => Promise<void>>>;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <QueryClientProvider client={client}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    </Provider>
  );
  const setSources = (sources: Record<string, SettingsSource[]>) =>
    store.dispatch(
      setAdminSettings({
        sources,
        defaults: {},
        display: {},
        clusterDefinedSettings: {},
        clusterDefined: {},
      })
    );
  const acceptedKubeconfig = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: cluster-a
  context:
    cluster: cluster-a
    user: cluster-a
users:
- name: cluster-a
  user:
    token: accepted
`);

  beforeEach(() => {
    testRunner.clearAllMocks();
    resetClusterPreOpenHooksForTests();
    resetPreparedClusterConnections();
    rememberAcceptedStoredKubeconfigs(0, [acceptedKubeconfig]);
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(acceptedKubeconfig);
    store = makeStore();
    store.dispatch(
      setConfig({
        clusters: {
          'cluster-a': { name: 'cluster-a', auth_type: '' },
          'cluster-b': { name: 'cluster-b', auth_type: '' },
        },
      })
    );
    setSources({ 'cluster-a': [{ name: 'settings' }] });
    client = new QueryClient();
    hook = testRunner.fn(async () => {});
    testRunner
      .mocked(clusterFetch)
      .mockImplementation(
        async (_url, { cluster }) =>
          new Response(
            JSON.stringify({ data: { 'settings.json': JSON.stringify({ theme: cluster }) } })
          )
      );
  });

  afterEach(async () => {
    cleanup();
    await client.cancelQueries();
    client.clear();
    resetClusterPreOpenHooksForTests();
    resetPreparedClusterConnections();
    testRunner.restoreAllMocks();
  });

  function register() {
    registerClusterPreOpenHook(hook);
    store.dispatch(clusterPreOpenHooksChanged());
  }

  it('keeps known backend settings gated until failed stored overrides successfully reload', async () => {
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(pluginsLoaded());
    register();
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    expect(hook).not.toHaveBeenCalled();
    expect(clusterFetch).not.toHaveBeenCalled();

    act(() => store.dispatch(setStatelessConfigError('stored contexts unavailable')));
    expect(hook).not.toHaveBeenCalled();
    expect(clusterFetch).not.toHaveBeenCalled();
    expect(store.getState().config.statelessClusters).toBeNull();
    expect(store.getState().config.statelessConfigError).toBe('stored contexts unavailable');

    const stored = { name: 'cluster-a', auth_type: '', meta_data: { connection: 'stored' } };
    act(() => {
      store.dispatch(setStatelessConfig({ statelessClusters: { 'cluster-a': stored } }));
      store.dispatch(setStatelessConfigError(null));
    });
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
    expect(hook).toHaveBeenCalledOnce();
    expect(hook.mock.calls[0][0].clusterConf).toEqual(stored);
  });

  it.each([false, true])(
    'does not read settings after plugin initialization fails (hooks: %s)',
    hasHooks => {
      store.dispatch(pluginsLoaded());
      store.dispatch(pluginsLoadFailed('provider discovery failed'));
      if (hasHooks) register();
      renderHook(() => useClusterDefinedSettings(), { wrapper });
      expect(hook).not.toHaveBeenCalled();
      expect(clusterFetch).not.toHaveBeenCalled();
    }
  );

  it('shares connection identity with navigation and never reuses backend preparation for a stored override', async () => {
    store.dispatch(pluginsLoaded());
    register();
    const gate = renderHook(() => useClusterPreOpen(['cluster-a']), { wrapper });
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());
    expect(hook).toHaveBeenCalledOnce();
    expect(gate.result.current.isSuccess).toBe(true);

    const equivalent = { auth_type: '', name: 'cluster-a' };
    act(() => store.dispatch(setConfig({ clusters: { 'cluster-a': equivalent } })));
    expect(gate.result.current.isSuccess).toBe(true);
    expect(hook).toHaveBeenCalledOnce();
    expect(clusterFetch).toHaveBeenCalledOnce();

    const storedPreparation = deferred();
    hook.mockImplementationOnce(() => storedPreparation.promise);
    act(() =>
      store.dispatch(setStatelessConfig({ statelessClusters: { 'cluster-a': equivalent } }))
    );
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
    expect(gate.result.current.isSuccess).toBe(false);
    expect(clusterFetch).toHaveBeenCalledOnce();
    await act(async () => storedPreparation.resolve());
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(2));
    expect(gate.result.current.isSuccess).toBe(true);
    expect(hook).toHaveBeenCalledTimes(2);

    act(() =>
      store.dispatch(setStatelessConfig({ statelessClusters: { 'cluster-a': { ...equivalent } } }))
    );
    expect(gate.result.current.isSuccess).toBe(true);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(clusterFetch).toHaveBeenCalledTimes(2);

    act(() => {
      store.dispatch(
        setConfig({
          clusters: { 'cluster-a': equivalent },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(setStatelessConfigError('new stored override could not be parsed'));
    });
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['cluster-defined-settings'] });
    });
    expect(gate.result.current.isError).toBe(true);
    expect(gate.result.current.isSuccess).toBe(false);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(clusterFetch).toHaveBeenCalledTimes(2);
    expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
      theme: 'cluster-a',
    });
  });

  it('does not publish a delayed read after a preparation-owned identity reset', async () => {
    store.dispatch(pluginsLoaded());
    register();
    let resolveRead!: (response: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockReturnValueOnce(new Promise(resolve => (resolveRead = resolve)) as Promise<Response>);
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());

    act(() => resetAccessibleNamespaces('cluster-a', { preserveActivePreOpen: true }));
    const parse = testRunner.fn(async () => ({
      data: { 'settings.json': JSON.stringify({ theme: 'stale' }) },
    }));
    resolveRead({
      json: parse,
    } as unknown as Response);

    await testRunner.waitFor(() => expect(parse).toHaveBeenCalledOnce());
    await act(async () => {
      await Promise.resolve();
    });
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
  });

  it('publishes prepared settings for a __proto__ cluster', async () => {
    const clusters = Object.fromEntries([['__proto__', { name: '__proto__', auth_type: '' }]]);
    store.dispatch(setConfig({ clusters }));
    setSources({ '*': [{ name: 'settings' }] });
    store.dispatch(pluginsLoaded());
    register();

    renderHook(() => useClusterDefinedSettings(), { wrapper });

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings.__proto__?.theme).toBe('__proto__')
    );
    expect(Object.hasOwn(store.getState().adminSettings.clusterSettings, '__proto__')).toBe(true);
  });

  it.each(['constructor', 'toString'])(
    'does not publish inherited settings while %s preparation is pending',
    async clusterName => {
      const clusters = Object.fromEntries([[clusterName, { name: clusterName, auth_type: '' }]]);
      store.dispatch(setConfig({ clusters }));
      setSources({ '*': [{ name: 'settings' }] });
      store.dispatch(pluginsLoaded());
      const preparation = deferred();
      hook.mockImplementation(() => preparation.promise);
      register();

      renderHook(() => useClusterDefinedSettings(), { wrapper });
      await waitFor(() => expect(hook).toHaveBeenCalledOnce());

      expect(Object.hasOwn(store.getState().adminSettings.clusterSettings, clusterName)).toBe(
        false
      );
      await act(async () => preparation.resolve());
    }
  );

  it('retains successful settings while a new hook revision waits or fails, replacing only successful reads', async () => {
    store.dispatch(pluginsLoaded());
    register();
    setSources({ '*': [{ name: 'settings' }] });
    const dispatch = testRunner.spyOn(store, 'dispatch');
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        'cluster-a': { theme: 'cluster-a' },
        'cluster-b': { theme: 'cluster-b' },
      })
    );
    const existing = store.getState().adminSettings.clusterSettings;
    const initialReads = testRunner.mocked(clusterFetch).mock.calls.length;
    const preparation = deferred();
    hook.mockImplementation(context =>
      context.cluster === 'cluster-a' ? preparation.promise : Promise.resolve()
    );
    act(() => store.dispatch(clusterPreOpenHooksChanged()));
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(4));
    expect(store.getState().adminSettings.clusterSettings['cluster-a']).toBe(existing['cluster-a']);
    await act(async () => preparation.reject(new Error('replacement proxy failed')));
    await waitFor(() =>
      expect(
        client.getQueryCache().find({
          queryKey: ['cluster-defined-settings', 'cluster-a'],
          exact: false,
          predicate: query => query.state.status === 'error',
        })
      ).toBeDefined()
    );
    expect(store.getState().adminSettings.clusterSettings['cluster-a']).toBe(existing['cluster-a']);
    expect(
      rs
        .mocked(clusterFetch)
        .mock.calls.slice(initialReads)
        .map(([, options]) => options.cluster)
    ).not.toContain('cluster-a');

    act(() =>
      store.dispatch(setConfig({ clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } } }))
    );
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings).toEqual({
        'cluster-a': { theme: 'cluster-a' },
      })
    );

    hook.mockResolvedValue(undefined);
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValue(
        new Response(JSON.stringify({ data: { 'settings.json': '{"theme":"replacement"}' } }))
      );
    act(() => store.dispatch(clusterPreOpenHooksChanged()));
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'replacement',
      })
    );
    const settingsDispatches = () =>
      dispatch.mock.calls.filter(([action]) => action.type === 'adminSettings/setClusterSettings')
        .length;
    const count = settingsDispatches();
    act(() =>
      store.dispatch(setConfig({ clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } } }))
    );
    await act(async () => {});
    expect(settingsDispatches()).toBe(count);
  });

  it('does not start a settings read when discovery fails while a settings-only hook is pending', async () => {
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(pluginsLoaded());
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    const preparation = deferred();
    hook.mockImplementationOnce(() => preparation.promise);
    register();
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(hook).toHaveBeenCalledOnce());

    act(() => store.dispatch(setStatelessConfigError('discovery failed')));
    await act(async () => preparation.resolve());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(clusterFetch).not.toHaveBeenCalled();
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});

    act(() => store.dispatch(setStatelessConfigError(null)));
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBe(true)
    );
  });

  it('does not start a second source or publish a result when discovery fails during a read', async () => {
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(pluginsLoaded());
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    setSources({ 'cluster-a': [{ name: 'first' }, { name: 'second' }] });
    register();
    let finishFirst!: (response: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockImplementationOnce(() => new Promise(resolve => (finishFirst = resolve)));
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());

    act(() => store.dispatch(setStatelessConfigError('discovery failed')));
    await act(async () =>
      finishFirst(Response.json({ data: { 'settings.json': '{"old":true}' } }))
    );
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(clusterFetch).toHaveBeenCalledOnce();
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});

    act(() => store.dispatch(setStatelessConfigError(null)));
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(3));
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
    expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBe(true);
  });

  it('refetches after readiness recovers without publishing an interrupted replacement over good settings', async () => {
    client = new QueryClient({ defaultOptions: { queries: { staleTime: 3 * 60_000 } } });
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(pluginsLoaded());
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    register();
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );

    const preparation = deferred();
    hook.mockImplementationOnce(() => preparation.promise);
    act(() => store.dispatch(clusterPreOpenHooksChanged()));
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
    act(() => store.dispatch(setStatelessConfigError('discovery failed')));
    await act(async () => preparation.resolve());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(clusterFetch).toHaveBeenCalledOnce();
    expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
      theme: 'cluster-a',
    });
    expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBe(true);

    testRunner
      .mocked(clusterFetch)
      .mockResolvedValue(Response.json({ data: { 'settings.json': '{"theme":"recovered"}' } }));
    act(() => store.dispatch(setStatelessConfigError(null)));
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'recovered',
      })
    );
  });

  it('cancels an initial read on readiness loss and ignores its late response after immediate recovery', async () => {
    client = new QueryClient({ defaultOptions: { queries: { staleTime: 3 * 60_000 } } });
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(pluginsLoaded());
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    register();
    let finishOld!: (response: Response) => void;
    let finishFresh!: (response: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockImplementationOnce(() => new Promise(resolve => (finishOld = resolve)))
      .mockImplementationOnce(() => new Promise(resolve => (finishFresh = resolve)));
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());
    const oldSignal = testRunner.mocked(clusterFetch).mock.calls[0][1].signal!;

    act(() => {
      store.dispatch(setStatelessConfigError('discovery failed'));
      expect(oldSignal.aborted).toBe(true);
      store.dispatch(setStatelessConfigError(null));
    });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(2));
    await act(async () =>
      finishOld(Response.json({ data: { 'settings.json': '{"theme":"obsolete"}' } }))
    );
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});

    await act(async () =>
      finishFresh(Response.json({ data: { 'settings.json': '{"theme":"fresh"}' } }))
    );
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'fresh',
      })
    );
    expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBe(true);
  });

  it('does not publish a successful final source when discovery fails during it', async () => {
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': { name: 'cluster-a', auth_type: '' } },
        isDynamicClusterEnabled: true,
      })
    );
    store.dispatch(pluginsLoaded());
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    register();
    let finish!: (response: Response) => void;
    testRunner
      .mocked(clusterFetch)
      .mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());

    act(() => store.dispatch(setStatelessConfigError('discovery failed')));
    await act(async () => finish(Response.json({ data: { 'settings.json': '{"old":true}' } })));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});

    act(() => store.dispatch(setStatelessConfigError(null)));
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
  });

  it('evicts a deleted target so re-adding identical metadata waits for fresh preparation and a read', async () => {
    client = new QueryClient({ defaultOptions: { queries: { staleTime: 3 * 60_000 } } });
    store.dispatch(pluginsLoaded());
    register();
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBe(true)
    );
    expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
      theme: 'cluster-a',
    });

    act(() =>
      store.dispatch(setConfig({ clusters: { 'cluster-b': { name: 'cluster-b', auth_type: '' } } }))
    );
    await waitFor(() => expect(store.getState().adminSettings.clusterSettings).toEqual({}));
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});
    expect(
      client
        .getQueryCache()
        .find({ queryKey: ['cluster-defined-settings', 'cluster-a'], exact: false })
    ).toBeUndefined();

    const preparation = deferred();
    hook.mockImplementationOnce(() => preparation.promise);
    testRunner
      .mocked(clusterFetch)
      .mockResolvedValue(Response.json({ data: { 'settings.json': '{"theme":"new-lifetime"}' } }));
    act(() =>
      store.dispatch(
        setConfig({
          clusters: {
            'cluster-a': { name: 'cluster-a', auth_type: '' },
            'cluster-b': { name: 'cluster-b', auth_type: '' },
          },
        })
      )
    );
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
    expect(clusterFetch).toHaveBeenCalledOnce();
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady).toEqual({});

    await act(async () => preparation.resolve());
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'new-lifetime',
      })
    );
    expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBe(true);
    expect(clusterFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the last successful settings on replacement read failure without disguising query errors', async () => {
    store.dispatch(pluginsLoaded());
    register();
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
    const readError = new Error('settings source unavailable');
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.mocked(clusterFetch).mockRejectedValue(readError);
    act(() => store.dispatch(clusterPreOpenHooksChanged()));
    await waitFor(() =>
      expect(
        client.getQueryCache().find({
          queryKey: ['cluster-defined-settings', 'cluster-a'],
          exact: false,
          predicate: query => query.state.status === 'error',
        })?.state.error
      ).toBe(readError)
    );
    expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
      theme: 'cluster-a',
    });
    expect(consoleError).not.toHaveBeenCalledWith(
      'Error getting cluster settings source:',
      readError
    );

    testRunner
      .mocked(clusterFetch)
      .mockImplementation(async () => new Response(JSON.stringify({ data: {} })));
    act(() => store.dispatch(clusterPreOpenHooksChanged()));
    await waitFor(() => expect(store.getState().adminSettings.clusterSettings).toEqual({}));
  });

  it('fails closed on non-404 source failures without marking production settings ready', async () => {
    store.dispatch(pluginsLoaded());
    register();
    setSources({
      'cluster-a': [
        { name: 'first' },
        { name: 'missing' },
        { name: 'unavailable' },
        { name: 'last' },
      ],
    });
    const readError = new ApiError('Forbidden', { status: 403 });
    const consoleError = testRunner.spyOn(console, 'error').mockImplementation(() => {});
    testRunner.mocked(clusterFetch).mockImplementation(async url => {
      if (String(url).endsWith('/missing')) throw new ApiError('Not found', { status: 404 });
      if (String(url).endsWith('/unavailable')) throw readError;
      return new Response(
        JSON.stringify({
          data: {
            'settings.json': JSON.stringify(
              String(url).endsWith('/first')
                ? { nested: { theme: 'first', inherited: true } }
                : { nested: { theme: 'last' } }
            ),
          },
        })
      );
    });
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledTimes(3));
    expect(consoleError).not.toHaveBeenCalledWith(
      'Error getting cluster settings source:',
      readError
    );
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
    expect(store.getState().adminSettings.clusterSettingsReady['cluster-a']).toBeUndefined();
  });

  it('waits for plugin registration and each target, then reads and merges its sources immediately', async () => {
    setSources({
      '*': [{ name: 'defaults' }],
      'cluster-a': [{ name: 'override', type: 'Secret', namespace: 'custom' }],
    });
    testRunner.mocked(clusterFetch).mockImplementation(
      async url =>
        new Response(
          JSON.stringify({
            data: {
              'settings.json': String(url).includes('/secrets/')
                ? btoa(JSON.stringify({ nested: { theme: 'override' } }))
                : JSON.stringify({ nested: { theme: 'default', inherited: true } }),
            },
          })
        )
    );
    const first = deferred();
    const second = deferred();
    hook.mockImplementation(context =>
      context.cluster === 'cluster-a' ? first.promise : second.promise
    );
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    expect(clusterFetch).not.toHaveBeenCalled();
    act(() => register());
    expect(hook).not.toHaveBeenCalled();

    act(() => store.dispatch(pluginsLoaded()));
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
    expect(clusterFetch).not.toHaveBeenCalled();
    await act(async () => first.resolve());
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        nested: { theme: 'override', inherited: true },
      })
    );
    expect(clusterFetch).toHaveBeenCalledTimes(2);
    expect(clusterFetch).toHaveBeenLastCalledWith(
      '/api/v1/namespaces/custom/secrets/override',
      expect.objectContaining({ cluster: 'cluster-a' })
    );
    expect(store.getState().adminSettings.clusterSettings['cluster-b']).toBeUndefined();

    await act(async () => second.resolve());
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-b']).toEqual({
        nested: { theme: 'default', inherited: true },
      })
    );
    expect(hook).toHaveBeenCalledTimes(2);
    expect(hook.mock.calls.map(([context]) => context.clusterConf)).toEqual([
      expect.objectContaining({ name: 'cluster-a' }),
      expect.objectContaining({ name: 'cluster-b' }),
    ]);
  });

  it('shares an open-cluster run without pinning its success after leaving', async () => {
    store.dispatch(pluginsLoaded());
    register();
    const opening = deferred();
    hook.mockImplementationOnce(() => opening.promise);
    const gate = renderHook(() => useClusterPreOpen(['cluster-a']), { wrapper });
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(hook).toHaveBeenCalledOnce());
    expect(clusterFetch).not.toHaveBeenCalled();
    await act(async () => opening.resolve());
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
    expect(gate.result.current.isSuccess).toBe(true);
    expect(hook).toHaveBeenCalledOnce();
    gate.unmount();
    await waitFor(() =>
      expect(
        client.getQueryCache().find({ queryKey: ['clusterPreOpen', 'cluster-a'], exact: false })
      ).toBeUndefined()
    );
    const reopened = renderHook(() => useClusterPreOpen(['cluster-a']), { wrapper });
    await waitFor(() => expect(reopened.result.current.isSuccess).toBe(true));
    expect(hook).toHaveBeenCalledTimes(2);
  });

  it('keeps a settings-only preparation owner alive across its own token refresh', async () => {
    store.dispatch(pluginsLoaded());
    register();
    testRunner.mocked(backendFetch).mockResolvedValue(new Response('{}', { status: 200 }));
    hook.mockImplementationOnce(async () => {
      await setToken('cluster-a', 'refreshed-token');
    });

    renderHook(() => useClusterDefinedSettings(), { wrapper });

    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
    expect(hook).toHaveBeenCalledOnce();
    expect(clusterFetch).toHaveBeenCalledOnce();
  });

  it('refetches immediately after a gate retry without waiting for the settings poll', async () => {
    store.dispatch(pluginsLoaded());
    register();
    hook.mockRejectedValueOnce(new Error('proxy failed'));
    const gate = renderHook(() => useClusterPreOpen(['cluster-a']), { wrapper });
    renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() =>
      expect(
        client.getQueryCache().find({ queryKey: ['cluster-defined-settings'], exact: false })?.state
          .status
      ).toBe('error')
    );
    expect(gate.result.current.isError).toBe(true);
    expect(clusterFetch).not.toHaveBeenCalled();
    act(() => gate.result.current.retry());
    await waitFor(() =>
      expect(store.getState().adminSettings.clusterSettings['cluster-a']).toEqual({
        theme: 'cluster-a',
      })
    );
    expect(hook).toHaveBeenCalledTimes(2);
    expect(clusterFetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'cancels a settings read without cancelling another preparation owner (gate: %s)',
    async hasGate => {
      store.dispatch(pluginsLoaded());
      register();
      const opening = deferred();
      hook.mockImplementationOnce(() => opening.promise);
      const gate = hasGate ? renderHook(() => useClusterPreOpen(['cluster-a']), { wrapper }) : null;
      const settings = renderHook(() => useClusterDefinedSettings(), { wrapper });
      await waitFor(() => expect(hook).toHaveBeenCalledOnce());
      const signal = hook.mock.calls[0][0].signal!;
      settings.unmount();
      expect(signal.aborted).toBe(!hasGate);
      await act(async () => opening.resolve());
      if (gate) await waitFor(() => expect(gate.result.current.isSuccess).toBe(true));
      expect(clusterFetch).not.toHaveBeenCalled();
      expect(store.getState().adminSettings.clusterSettings).toEqual({});
    }
  );

  it('aborts an in-flight source read and never starts its next source', async () => {
    store.dispatch(pluginsLoaded());
    register();
    setSources({ 'cluster-a': [{ name: 'first' }, { name: 'second' }] });
    let resolveRead!: (response: Response) => void;
    testRunner.mocked(clusterFetch).mockImplementationOnce(
      () =>
        new Promise<Response>(resolve => {
          resolveRead = resolve;
        })
    );
    const settings = renderHook(() => useClusterDefinedSettings(), { wrapper });
    await waitFor(() => expect(clusterFetch).toHaveBeenCalledOnce());
    const signal = testRunner.mocked(clusterFetch).mock.calls[0][1].signal!;
    settings.unmount();
    expect(signal.aborted).toBe(true);
    await act(async () =>
      resolveRead(
        new Response(JSON.stringify({ data: { 'settings.json': '{"theme":"obsolete"}' } }))
      )
    );
    expect(clusterFetch).toHaveBeenCalledOnce();
    expect(store.getState().adminSettings.clusterSettings).toEqual({});
  });
});
