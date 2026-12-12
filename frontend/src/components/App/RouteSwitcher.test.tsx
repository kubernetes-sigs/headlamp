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

import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Switch, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setConfig, setStatelessConfig } from '../../redux/configSlice';
import { setRoute } from '../../redux/routesSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';

vi.mock('../../lib/k8s', () => ({
  useCluster: vi.fn(() => null),
  useClustersConf: vi.fn(() => ({})),
  useClustersVersion: vi.fn(() => [{}, {}]),
  useConnectApi: vi.fn(),
  useSelectedClusters: vi.fn(() => []),
}));

vi.mock('../../lib/cluster', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/cluster')>()),
  getCluster: vi.fn(() => null),
  getSelectedClusters: vi.fn(() => []),
}));

vi.mock('../authchooser/testAuthWithRetry', () => ({
  testAuthWithRetry: vi.fn(),
}));

vi.mock('../../lib/k8s/event', () => ({
  default: class Event {},
  useEventWarningList: vi.fn(() => ({})),
}));
vi.mock('../common/ObjectEventList', () => ({ default: () => null }));
vi.mock('./Home', () => ({ default: () => null }));

import '../../lib/router/index';
import { getCluster } from '../../lib/cluster';
import { useCluster, useClustersConf } from '../../lib/k8s';
import { testAuthWithRetry } from '../authchooser/testAuthWithRetry';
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
