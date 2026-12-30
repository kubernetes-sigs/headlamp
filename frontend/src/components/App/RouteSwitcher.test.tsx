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

import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Switch, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '../../helpers/base64';
import { getCluster } from '../../lib/cluster';
import { useCluster, useClustersConf, useSelectedClusters } from '../../lib/k8s';
import {
  rememberAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
} from '../../lib/preparedClusterConnection';
import {
  registerClusterPreOpenHook,
  resetClusterPreOpenHooksForTests,
} from '../../plugin/clusterPreOpen';
import { pluginsLoaded } from '../../plugin/pluginsSlice';
import { ClusterPreOpenHook, clusterPreOpenHooksChanged } from '../../redux/clusterProviderSlice';
import { setConfig, setStatelessConfig } from '../../redux/configSlice';
import reducers from '../../redux/reducers/reducers';
import { setRoute } from '../../redux/routesSlice';
import store from '../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../stateless/findKubeconfigByClusterName';
import { TestContext } from '../../test';

vi.mock('../../lib/k8s', () => ({
  useCluster: vi.fn(() => null),
  useClustersConf: vi.fn(() => ({})),
  useClustersVersion: vi.fn(() => [{}, {}]),
  useConnectApi: vi.fn(),
  useSelectedClusters: vi.fn(() => []),
}));

vi.mock('../../lib/cluster', async importOriginal => ({
  ...((await importOriginal()) as typeof import('../../lib/cluster')),
  getCluster: vi.fn(() => null),
  getSelectedClusters: vi.fn(() => []),
}));
vi.mock('../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: vi.fn(),
}));

vi.mock('../authchooser/testAuthWithRetry', () => ({
  testAuthWithRetry: vi.fn(() => Promise.resolve(true)),
}));

vi.mock('../../lib/k8s/event', () => ({
  default: class Event {},
  useEventWarningList: vi.fn(() => ({})),
}));
vi.mock('../common/AlertNotification', () => ({ default: () => null }));
vi.mock('../common/ObjectEventList', () => ({ default: () => null }));
vi.mock('./Home', () => ({ default: () => null }));

import '../../lib/router/index';
import { testAuthWithRetry } from '../authchooser/testAuthWithRetry';
import ClusterPreOpenGate from './ClusterPreOpenGate';
import RouteSwitcher, { AuthRoute, getAuthRedirectRoute } from './RouteSwitcher';

// Verify RouteSwitcher renders stable route keys and handles an unset cluster.

function CurrentPath() {
  return <div data-testid="current-route">{useLocation().pathname}</div>;
}

describe('RouteSwitcher', () => {
  afterEach(() => {
    vi.mocked(useCluster).mockReturnValue(null);
    vi.mocked(useClustersConf).mockReturnValue({});
    vi.mocked(getCluster).mockReturnValue(null);
    vi.mocked(testAuthWithRetry).mockReset();
    vi.unstubAllEnvs();
    window.history.pushState({}, '', '/');
    resetPreparedClusterConnections();
  });

  it('assigns unique keys to all rendered AuthRoute components', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <RouteSwitcher requiresToken={() => false} />
          </TestContext>
        </QueryClientProvider>
      );

      const duplicateKeyWarnings = consoleError.mock.calls.filter(args => {
        if (typeof args[0] !== 'string') {
          return false;
        }

        return (
          args[0].includes('Each child in a list should have a unique "key" prop') ||
          args[0].includes('Encountered two children with the same key')
        );
      });

      expect(duplicateKeyWarnings).toHaveLength(0);
    } finally {
      consoleError.mockRestore();
    }
  });

  describe('AuthRoute selected config lifecycle', () => {
    let client: QueryClient;
    const config = (auth_type = 'oidc', server = 'https://one.example', useToken = false) => ({
      sample: { name: 'sample', auth_type, server, useToken },
    });
    function deferred() {
      return Promise.withResolvers<unknown>();
    }
    function replace(clusters: ReturnType<typeof config> | null, stateless = false) {
      act(() =>
        store.dispatch(
          stateless ? setStatelessConfig({ statelessClusters: clusters }) : setConfig({ clusters })
        )
      );
    }
    beforeEach(() => {
      client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 180_000 } },
      });
      vi.mocked(useCluster).mockReturnValue('sample');
      vi.mocked(getCluster).mockReturnValue('sample');
      vi.mocked(testAuthWithRetry).mockReset().mockResolvedValue({ current: true });
      store.dispatch(setConfig({ clusters: config() }));
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
      store.dispatch(
        setRoute({
          path: '/protected',
          name: 'Protected test',
          sidebar: null,
          component: () => <div>Protected content</div>,
        })
      );
      sessionStorage.clear();
    });
    afterEach(() => {
      cleanup();
      client.clear();
      vi.mocked(useCluster).mockReturnValue(null);
    });

    function mount(fetchConfig?: () => Promise<unknown>) {
      function FetchConfig() {
        useQuery({ queryKey: ['cluster-fetch'], queryFn: fetchConfig!, retry: false });
        return null;
      }
      return render(
        <Provider store={store}>
          <QueryClientProvider client={client}>
            <MemoryRouter initialEntries={['/c/sample/protected']}>
              <CurrentPath />
              {fetchConfig && <FetchConfig />}
              <Switch>
                <Route exact path="/">
                  <div>Login page</div>
                </Route>
                <Route>
                  <RouteSwitcher requiresToken={() => false} />
                </Route>
              </Switch>
            </MemoryRouter>
          </QueryClientProvider>
        </Provider>
      );
    }

    it.each(['auth', 'server', 'source'])(
      '%s replacement invalidates old success and late work',
      async changed => {
        mount();
        await screen.findByText('Protected content');
        const finishes: ReturnType<typeof deferred>[] = [];
        vi.mocked(testAuthWithRetry).mockImplementation(() => {
          const pending = deferred();
          finishes.push(pending);
          return pending.promise;
        });
        void client.refetchQueries({ queryKey: ['auth'] });
        await waitFor(() => expect(finishes).toHaveLength(1));
        sessionStorage.setItem('oidc-login-attempted.sample', 'true');
        const replacements: Record<string, ReturnType<typeof config>> = {
          auth: config(''),
          server: config('oidc', 'https://two.example'),
          source: config(),
        };
        replace(replacements[changed], changed === 'source');
        await waitFor(() => expect(finishes).toHaveLength(2));
        expect(screen.queryByText('Protected content')).not.toBeInTheDocument();
        await act(async () => finishes[0].resolve({ old: true }));
        expect(screen.queryByText('Protected content')).not.toBeInTheDocument();
        expect(sessionStorage.getItem('oidc-login-attempted.sample')).toBe('true');
        await act(async () => finishes[1].resolve({ current: true }));
        await screen.findByText('Protected content');
        expect(sessionStorage.getItem('oidc-login-attempted.sample')).toBe(
          changed === 'auth' ? 'true' : null
        );
      }
    );

    it('equal polls, unrelated entries and useToken changes do not churn auth', async () => {
      mount();
      await screen.findByText('Protected content');
      const keys = () =>
        client
          .getQueryCache()
          .findAll({ queryKey: ['auth'] })
          .map(query => query.queryHash);
      const originalKeys = keys();
      replace(config());
      replace({ ...config(), other: { name: 'other' } } as ReturnType<typeof config>);
      replace(config('oidc', 'https://one.example', true));
      await act(async () => {});
      expect(keys()).toEqual(originalKeys);
      expect(testAuthWithRetry).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
      'server-null readiness distinguishes resolved stateless from pending parse (%s)',
      async ready => {
        replace(null);
        if (ready) replace(config(), true);
        const parsing = deferred();
        mount(() => parsing.promise);
        if (!ready) {
          await act(async () => {});
          expect(testAuthWithRetry).not.toHaveBeenCalled();
          expect(screen.queryByText('Login page')).not.toBeInTheDocument();
          act(() => store.dispatch(setStatelessConfig({ statelessClusters: config() })));
          await act(async () => {
            parsing.resolve({});
          });
        }
        await screen.findByText('Protected content');
        expect(testAuthWithRetry).toHaveBeenCalledTimes(1);
      }
    );

    it('failed config settles via ordinary 503 routing, preserves attempt and recovers', async () => {
      store.dispatch(setConfig({ clusters: null }));
      sessionStorage.setItem('oidc-login-attempted.sample', 'true');
      const loading = deferred();
      vi.mocked(testAuthWithRetry).mockRejectedValueOnce(
        Object.assign(new Error('Unavailable'), { status: 503 })
      );
      const first = mount(() => loading.promise);
      await act(async () => {});
      expect(testAuthWithRetry).not.toHaveBeenCalled();
      await act(async () => {
        loading.reject(new Error('parse failed'));
      });
      await waitFor(() => expect(testAuthWithRetry).toHaveBeenCalledTimes(1));
      await screen.findByText('Login page');
      expect(sessionStorage.getItem('oidc-login-attempted.sample')).toBe('true');
      first.unmount();
      act(() => store.dispatch(setConfig({ clusters: config() })));
      mount();
      await screen.findByText('Protected content');
      expect(testAuthWithRetry).toHaveBeenCalledTimes(2);
      expect(sessionStorage.getItem('oidc-login-attempted.sample')).toBeNull();
    });
  });

  it('does not throw when rendering with no cluster set', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    expect(() =>
      render(
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <RouteSwitcher requiresToken={() => false} />
          </TestContext>
        </QueryClientProvider>
      )
    ).not.toThrow();
  });

  it('includes the configured product name in the document title', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.stubEnv('REACT_APP_HEADLAMP_PRODUCT_NAME', 'AKS Desktop');

    render(
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <RouteSwitcher requiresToken={() => false} />
        </TestContext>
      </QueryClientProvider>
    );

    await waitFor(() => expect(document.title).toBe('Choose a cluster - AKS Desktop'));
  });

  it('includes the cluster and fallback product names in the document title', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.mocked(useCluster).mockReturnValue('cluster-a');
    vi.stubEnv('REACT_APP_HEADLAMP_PRODUCT_NAME', '');

    render(
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <RouteSwitcher requiresToken={() => false} />
        </TestContext>
      </QueryClientProvider>
    );

    await waitFor(() => expect(document.title).toBe('cluster-a - Choose a cluster - Headlamp'));
  });

  it.each(['', 'oidc'])(
    'does not send service-account %s auth failures to the token route',
    authType => {
      expect(
        getAuthRedirectRoute(
          'cluster-a',
          { auth_type: authType, uses_service_account_token: true },
          true,
          true
        )
      ).toBe('login');
    }
  );

  it.each([
    [401, true, '/login'],
    [401, false, '/token'],
    [403, true, '/login'],
    [403, false, '/token'],
  ])(
    'routes %i with service-account mode %s to %s',
    async (status, usesServiceAccountToken, expectedSuffix) => {
      const error: any = new Error(`HTTP ${status}`);
      error.status = status;
      vi.mocked(useCluster).mockReturnValue('cluster-a');
      vi.mocked(getCluster).mockReturnValue('cluster-a');
      vi.mocked(useClustersConf).mockReturnValue({
        'cluster-a': {
          auth_type: '',
          uses_service_account_token: usesServiceAccountToken,
        } as any,
      });
      vi.mocked(testAuthWithRetry).mockRejectedValue(error);
      window.history.pushState({}, '', '/c/cluster-a/workloads');
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <Provider store={store}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/c/cluster-a/workloads']}>
              <CurrentPath />
              <AuthRoute
                path="/c/:cluster/workloads"
                sidebar={null}
                requiresAuth
                requiresCluster={false}
                requiresToken={() => true}
              >
                <div>Protected content</div>
              </AuthRoute>
            </MemoryRouter>
          </QueryClientProvider>
        </Provider>
      );

      await waitFor(() => {
        expect(screen.getByTestId('current-route')).toHaveTextContent(
          new RegExp(`${expectedSuffix}$`)
        );
      });
    }
  );

  it('routes exec auth failures to login instead of token even when auth_type is empty', async () => {
    expect(getAuthRedirectRoute('cluster-a', { auth_type: '' }, true, true, false)).toBe('token');
    expect(
      getAuthRedirectRoute(
        'cluster-a',
        { auth_type: '', meta_data: { hasExecAuth: true } },
        true,
        true,
        false
      )
    ).toBe('login');
    expect(getAuthRedirectRoute('cluster-a', { auth_type: '' }, true, true, true)).toBe('login');

    const error = Object.assign(new Error('exec plugin failed'), {
      status: 401,
      isExecAuthError: true,
    });
    store.dispatch({
      type: 'config/setConfig',
      payload: {
        clusters: {
          'cluster-a': {
            name: 'cluster-a',
            auth_type: '',
            meta_data: { hasExecAuth: true },
          } as any,
        },
      },
    });
    vi.mocked(getCluster).mockReturnValue('cluster-a');
    vi.mocked(useCluster).mockReturnValue('cluster-a');
    vi.mocked(useClustersConf).mockReturnValue({
      'cluster-a': {
        name: 'cluster-a',
        auth_type: '',
        meta_data: { hasExecAuth: true },
      } as any,
    });
    vi.mocked(testAuthWithRetry).mockRejectedValue(error);
    window.history.pushState({}, '', '/c/cluster-a/workloads');

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={['/c/cluster-a/workloads']}>
            <CurrentPath />
            <AuthRoute
              path="/c/:cluster/workloads"
              sidebar={null}
              requiresAuth
              requiresCluster={false}
              requiresToken={() => true}
            >
              <div>Protected content</div>
            </AuthRoute>
          </MemoryRouter>
        </QueryClientProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('current-route')).toHaveTextContent(/\/login$/);
    });
  });
});

describe('AuthRoute pre-open hooks', () => {
  const createTestStore = () => {
    const store = configureStore({ reducer: reducers });
    store.dispatch(pluginsLoaded());
    return store;
  };
  type TestStore = ReturnType<typeof createTestStore>;

  beforeEach(() => {
    resetClusterPreOpenHooksForTests();
    vi.mocked(useCluster).mockReturnValue('test-cluster');
    vi.mocked(useClustersConf).mockReturnValue({ 'test-cluster': {} } as any);
    vi.mocked(useSelectedClusters).mockReturnValue(['test-cluster']);
    vi.mocked(testAuthWithRetry)
      .mockClear()
      .mockResolvedValue(true as any);
  });

  afterEach(() => {
    resetClusterPreOpenHooksForTests();
    vi.mocked(useCluster).mockReturnValue(null);
  });

  /**
   * Stands in for RouteSwitcher: owns the pre-open state above the route, the
   * way the real tree does, and renders one AuthRoute below it. `routeKey`
   * remounts just the route, so a test can navigate without disturbing the
   * observer above.
   */
  function PreOpenHost({
    routeKey = 'a',
    showRoute = true,
  }: {
    routeKey?: string;
    showRoute?: boolean;
  }) {
    return (
      <ClusterPreOpenGate>
        {showRoute && (
          <AuthRoute
            key={routeKey}
            path="/"
            exact
            sidebar={null}
            requiresAuth
            requiresCluster
            requiresToken={() => false}
          >
            <div>cluster-content</div>
          </AuthRoute>
        )}
      </ClusterPreOpenGate>
    );
  }

  // Renders that host for 'test-cluster' with one registered pre-open hook whose
  // promise the test controls, so we can assert each preparation state.
  function renderAuthRoute(hook: ClusterPreOpenHook, routeKey?: string, existingStore?: TestStore) {
    const store = existingStore ?? createTestStore();
    if (!existingStore) {
      registerClusterPreOpenHook(hook);
      store.dispatch(clusterPreOpenHooksChanged());
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const ui = (key?: string, showRoute = true) => (
      <QueryClientProvider client={queryClient}>
        <TestContext store={store}>
          <PreOpenHost routeKey={key} showRoute={showRoute} />
        </TestContext>
      </QueryClientProvider>
    );
    const view = render(ui(routeKey));
    return {
      ...view,
      store,
      navigate: (key: string) => view.rerender(ui(key)),
      /** Unmounts the route, waits, then mounts the next one — what a suspended
       *  route does, and what a same-commit remount does not exercise. */
      navigateWithGap: async (key: string) => {
        view.rerender(ui(routeKey, false));
        await new Promise(resolve => setTimeout(resolve, 20));
        view.rerender(ui(key, true));
      },
    };
  }

  it('shows the connecting dialog while a pre-open hook is pending', async () => {
    const hook = vi.fn(() => new Promise<void>(() => {})); // never settles
    renderAuthRoute(hook);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText(/Preparing cluster/)).toBeInTheDocument();
    // The cluster's views and the auth probe are gated while preparing.
    expect(screen.queryByText('cluster-content')).not.toBeInTheDocument();
    expect(testAuthWithRetry).not.toHaveBeenCalled();
  });

  it('waits for cluster config before running and caching pre-open hooks', async () => {
    vi.mocked(useClustersConf).mockReturnValue(null as any);
    const hook = vi.fn<ClusterPreOpenHook>(() => Promise.resolve());
    const { navigate } = renderAuthRoute(hook);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(hook).not.toHaveBeenCalled();
    expect(testAuthWithRetry).not.toHaveBeenCalled();

    vi.mocked(useClustersConf).mockReturnValue({ 'test-cluster': { source: 'loaded' } } as any);
    navigate('config-loaded');

    await waitFor(() => expect(hook).toHaveBeenCalledTimes(1));
    expect(hook.mock.calls[0][0]).toMatchObject({
      cluster: 'test-cluster',
      clusterConf: { source: 'loaded' },
    });
  });

  it('waits for enabled stateless cluster config before running hooks', async () => {
    const store = createTestStore();
    store.dispatch(
      setConfig({
        clusters: { 'normal-cluster': { name: 'normal-cluster' } } as any,
        isDynamicClusterEnabled: true,
      })
    );
    vi.mocked(useClustersConf).mockReturnValue({ 'normal-cluster': {} } as any);
    const hook = vi.fn<ClusterPreOpenHook>(() => Promise.resolve());
    registerClusterPreOpenHook(hook);
    store.dispatch(clusterPreOpenHooksChanged());
    const { navigate } = renderAuthRoute(hook, undefined, store);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(hook).not.toHaveBeenCalled();

    store.dispatch(
      setStatelessConfig({
        statelessClusters: { 'test-cluster': { name: 'test-cluster', source: 'stateless' } } as any,
      })
    );
    const kubeconfig = encodeBase64(`apiVersion: v1
kind: Config
contexts:
- name: test-cluster
  context:
    cluster: test-cluster
    user: test-cluster
users:
- name: test-cluster
  user:
    token: accepted
`);
    rememberAcceptedStoredKubeconfigs(0, [kubeconfig]);
    vi.mocked(findKubeconfigByClusterName).mockResolvedValue(kubeconfig);
    vi.mocked(useClustersConf).mockReturnValue({
      'normal-cluster': {},
      'test-cluster': { source: 'stateless' },
    } as any);
    navigate('stateless-config-loaded');

    await waitFor(() => expect(hook).toHaveBeenCalledTimes(1));
    expect(hook.mock.calls[0][0]).toMatchObject({
      cluster: 'test-cluster',
      clusterConf: { source: 'stateless' },
    });
  });

  it('shows an error with a Retry that refetches when a hook rejects', async () => {
    let reject!: (err: Error) => void;
    const hook = vi.fn(() => new Promise<void>((_resolve, rej) => (reject = rej)));
    renderAuthRoute(hook);

    await screen.findByRole('dialog');
    reject(new Error('proxy failed'));

    // Error UI: the message is shown and a Retry button appears (Retry only
    // renders in the error state).
    const retry = await screen.findByRole('button', { name: /Retry/i });
    expect((await screen.findAllByText(/proxy failed/)).length).toBeGreaterThan(0);

    fireEvent.click(retry);
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
  });

  it('shows the connecting dialog while a Retry is in flight, not the stale error', async () => {
    // React Query v5 resets an errored query to `pending` when it refetches with
    // no cached data (`fetchState` in query-core), so the Retry lands back on the
    // connecting dialog rather than sitting on the error page. Locked down here
    // because the branch order below reads as if the error would win.
    let reject!: (err: Error) => void;
    const hook = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_resolve, rej) => (reject = rej)))
      .mockImplementationOnce(() => new Promise<void>(() => {})); // the retry stays pending
    renderAuthRoute(hook);

    await screen.findByRole('dialog');
    reject(new Error('proxy failed'));

    fireEvent.click(await screen.findByRole('button', { name: /Retry/i }));
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));

    expect(await screen.findByText(/Preparing cluster/)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Retry/i })).not.toBeInTheDocument()
    );
  });

  it('runs hooks once per cluster open, not per route', async () => {
    // The contract is "once, before a cluster's views are rendered". Preparation
    // is therefore observed above the route switch: a route unmounting — including
    // with a gap before the next one mounts, as a suspended route gives — must not
    // evict the result and re-run every hook.
    const hook = vi.fn(() => Promise.resolve());
    const { navigate, navigateWithGap } = renderAuthRoute(hook, 'pods');
    await screen.findByText('cluster-content');
    expect(hook).toHaveBeenCalledTimes(1);

    // Same-commit navigation.
    navigate('services');
    await screen.findByText('cluster-content');
    expect(hook).toHaveBeenCalledTimes(1);

    // And navigation with a gap between unmount and mount, which is what a
    // suspended route produces — this is the case that evicts the result when
    // preparation is observed per route.
    await navigateWithGap('nodes');
    await screen.findByText('cluster-content');
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('prepares again after leaving a cluster for a multi-cluster view', async () => {
    const hook = vi.fn(() => Promise.resolve());
    const { navigate } = renderAuthRoute(hook, 'pods');
    await screen.findByText('cluster-content');
    expect(hook).toHaveBeenCalledTimes(1);

    vi.mocked(useSelectedClusters).mockReturnValue(['test-cluster', 'other-cluster']);
    navigate('combined');
    await new Promise(resolve => setTimeout(resolve, 20));

    vi.mocked(useSelectedClusters).mockReturnValue(['test-cluster']);
    navigate('pods-again');
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
  });

  it('abandons a stalled preparation instead of reattaching to it on reopen', async () => {
    // gcTime does not evict a query whose fetch is still pending, so without
    // consuming the query's AbortSignal a reopened cluster would reattach to the
    // abandoned run — leaving the connecting dialog up with no way forward.
    let abortedDuringFirstRun = false;
    const hook = vi.fn(
      ({ signal }: any) =>
        new Promise<void>(() => {
          // Never settles; record that the app told us to stop.
          signal?.addEventListener?.('abort', () => {
            abortedDuringFirstRun = true;
          });
        })
    );
    const { unmount } = renderAuthRoute(hook as any, 'pods');
    await screen.findByRole('dialog');
    expect(hook).toHaveBeenCalledTimes(1);

    // Leave the cluster while preparation is still running.
    unmount();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(abortedDuringFirstRun).toBe(true);

    // Reopening prepares again rather than waiting on the abandoned run.
    renderAuthRoute(hook as any, 'pods');
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
  });

  it('clears preparation after unmount when a hook ignores abort', async () => {
    const hook = vi.fn(() => new Promise<void>(() => {}));
    const view = renderAuthRoute(hook, 'pods');
    await screen.findByRole('dialog');
    expect(view.store.getState().clusterProvider.preparing['test-cluster']).toBeDefined();

    view.unmount();

    await waitFor(() =>
      expect(view.store.getState().clusterProvider.preparing['test-cluster']).toBeUndefined()
    );
  });

  it('ignores late progress and cleanup from an abandoned run after reopen', async () => {
    const runs: Array<{
      context: { reportProgress?: (message: string) => void };
      resolve: () => void;
    }> = [];
    const hook = vi.fn(
      (context: { reportProgress?: (message: string) => void }) =>
        new Promise<void>(resolve => {
          runs.push({ context, resolve });
          context.reportProgress?.(`run-${runs.length}`);
        })
    );

    const first = renderAuthRoute(hook as any, 'first');
    expect(await screen.findByRole('status')).toHaveTextContent('run-1');
    const store = first.store;
    first.unmount();

    renderAuthRoute(hook as any, 'second', store);
    expect(await screen.findByRole('status')).toHaveTextContent('run-2');

    runs[0].context.reportProgress?.('stale-progress');
    runs[0].resolve();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(screen.getByRole('status')).toHaveTextContent('run-2');
    expect(store.getState().clusterProvider.preparing['test-cluster']).toMatchObject({
      message: 'run-2',
    });
  });

  it('clears progress before running the next hook', async () => {
    const firstHook = vi.fn<ClusterPreOpenHook>(async ({ reportProgress }) => {
      reportProgress?.('Refreshing credentials');
    });
    const secondHook = vi.fn<ClusterPreOpenHook>(() => new Promise<void>(() => {}));
    const store = createTestStore();
    registerClusterPreOpenHook(firstHook);
    registerClusterPreOpenHook(secondHook);
    store.dispatch(clusterPreOpenHooksChanged());

    renderAuthRoute(firstHook, 'pods', store);

    await waitFor(() => expect(secondHook).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('status')).toHaveTextContent('Preparing cluster…');
    expect(screen.getByRole('status')).not.toHaveTextContent('Refreshing credentials');
  });

  it('does not probe auth until pre-open hooks succeed', async () => {
    let resolve!: () => void;
    const hook = vi.fn(() => new Promise<void>(res => (resolve = res)));
    renderAuthRoute(hook);

    await screen.findByRole('dialog');
    expect(testAuthWithRetry).not.toHaveBeenCalled();

    resolve();

    await waitFor(() => expect(testAuthWithRetry).toHaveBeenCalledWith('test-cluster'));
    expect(await screen.findByText('cluster-content')).toBeInTheDocument();
  });
});
