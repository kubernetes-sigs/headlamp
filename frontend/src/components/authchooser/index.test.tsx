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

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import nock from 'nock';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAppUrl } from '../../helpers/getAppUrl';
import { useClustersConf } from '../../lib/k8s';
import {
  getClusterIdentityGeneration,
  IDENTITY_RESET_EVENT,
  registerIdentityQueryClient,
} from '../../lib/queryClient';
import { createMuiTheme } from '../../lib/themes';
import { setConfig, setStatelessConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import OIDCAuth, { resetHandledAuthUrls } from '../oidcauth';
import AuthChooser, { PureAuthChooser } from './index';

vi.mock('../../lib/k8s/api/v1/clusterApi', () => ({
  testAuth: vi.fn(),
  getClusterUserInfo: vi.fn().mockResolvedValue({ username: 'unknown' }),
}));

vi.mock('../../lib/cluster', () => ({
  formatClusterPathParam: vi.fn((clusters: string[]) => clusters.join('+')),
  getCluster: vi.fn(() => 'test-cluster'),
  getClusterPrefixedPath: vi.fn((path?: string | null) => {
    const base = '/c/test-cluster';
    if (!path) {
      return base;
    }
    return base + (path[0] === '/' ? '' : '/') + path;
  }),
  getClusterGroup: vi.fn(() => ''),
}));

vi.mock('../../lib/k8s', () => ({
  useCluster: vi.fn(() => null),
  useClustersConf: vi.fn(() => {
    const clusters = store.getState().config.clusters;
    if (!clusters) return clusters;
    return Object.fromEntries(Object.entries(clusters).map(([k, v]) => [k, { ...v }]));
  }),
  useClustersVersion: vi.fn(() => ({})),
  useConnectApi: vi.fn(),
  useSelectedClusters: vi.fn(() => []),
}));

vi.mock('react-i18next', async importOriginal => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: any) => {
        if (params?.errorMessage) {
          return `${key} ${params.errorMessage}`;
        }
        return key;
      },
    }),
  };
});

import { testAuth } from '../../lib/k8s/api/v1/clusterApi';

function CurrentPath() {
  const location = useLocation();

  return <div data-testid="current-route">{location.pathname}</div>;
}

describe('AuthChooser component', () => {
  let queryClient: QueryClient;
  const originalLocation = window.location;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(testAuth).mockReset();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.mocked(useClustersConf).mockImplementation(() => {
      const clusters = store.getState().config.clusters;
      if (!clusters) return clusters;
      return Object.fromEntries(Object.entries(clusters).map(([k, v]) => [k, { ...v }]));
    });
    store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    sessionStorage.clear();
    localStorage.clear();

    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

    Object.defineProperty(window, 'location', {
      value: {
        ...originalLocation,
        href: '',
        search: '',
        pathname: '',
        origin: 'http://localhost:3000',
      },
      writable: true,
      configurable: true,
    });

    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: 'oidc',
            meta_data: {
              auth_type: 'oidc',
            },
          } as any,
        },
        oidcAutoLogin: true,
      })
    );
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
    nock.cleanAll();
    vi.unstubAllGlobals();
  });

  const theme = createMuiTheme({ name: 'light', base: 'light' });

  it('redirects to IdP when testAuth fails with 401 Unauthorized', async () => {
    const error: any = new Error('Unauthorized');
    error.status = 401;
    vi.mocked(testAuth).mockRejectedValueOnce(error);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter
              initialEntries={[
                {
                  pathname: '/auth',
                  state: { from: { pathname: '/c/test-cluster/workloads' } },
                },
              ]}
            >
              <Route path="/auth">
                <AuthChooser>
                  <div>Children Content</div>
                </AuthChooser>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(window.location.href).toContain('oidc?dt=');
      expect(window.location.href).toContain('cluster=test-cluster');
    });

    expect(sessionStorage.getItem('oidc_return_url')).toBe('/c/test-cluster/workloads');
  });

  it('redirects to IdP when testAuth fails with 403 Forbidden', async () => {
    const error: any = new Error('Forbidden');
    error.status = 403;
    vi.mocked(testAuth).mockRejectedValueOnce(error);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter
              initialEntries={[
                {
                  pathname: '/auth',
                  state: { from: { pathname: '/c/test-cluster/pods' } },
                },
              ]}
            >
              <Route path="/auth">
                <AuthChooser>
                  <div>Children Content</div>
                </AuthChooser>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(window.location.href).toContain('oidc?dt=');
      expect(window.location.href).toContain('cluster=test-cluster');
    });

    expect(sessionStorage.getItem('oidc_return_url')).toBe('/c/test-cluster/pods');
  });

  it.each([false, true])(
    'shows the service-account error instead of OIDC login when auto-login is %s',
    async oidcAutoLogin => {
      store.dispatch(
        setConfig({
          clusters: {
            'test-cluster': {
              name: 'test-cluster',
              auth_type: 'oidc',
              uses_service_account_token: true,
            } as any,
          },
          oidcAutoLogin,
        })
      );
      const error: any = new Error('Service account token is unauthorized');
      error.status = 403;
      vi.mocked(testAuth).mockRejectedValueOnce(error);

      render(
        <Provider store={store}>
          <ThemeProvider theme={theme}>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter
                initialEntries={[
                  {
                    pathname: '/auth',
                    state: { from: { pathname: '/c/test-cluster/workloads' } },
                  },
                ]}
              >
                <Route path="/auth">
                  <AuthChooser />
                </Route>
              </MemoryRouter>
            </QueryClientProvider>
          </ThemeProvider>
        </Provider>
      );

      await waitFor(() => {
        expect(screen.getByText(/Failed to get authentication information:/i)).toBeInTheDocument();
      });
      expect(window.location.href).toBe('');
      expect(sessionStorage.getItem('oidc_return_url')).toBeNull();
    }
  );

  it('redirects from the login route to the cluster root after successful authentication', async () => {
    vi.mocked(testAuth).mockResolvedValueOnce({} as any);
    vi.mocked(useClustersConf).mockReturnValue({
      'test-cluster': {
        name: 'test-cluster',
        auth_type: '',
      } as any,
    });

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter
              initialEntries={[
                {
                  pathname: '/c/test-cluster/login',
                  state: { from: { pathname: '/c/test-cluster/' } },
                },
              ]}
            >
              <CurrentPath />
              <Route path="/c/test-cluster/login">
                <AuthChooser />
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    expect(screen.getByTestId('current-route')).toHaveTextContent('/c/test-cluster/login');

    await waitFor(() => {
      expect(screen.getByTestId('current-route')).toHaveTextContent(/^\/c\/test-cluster\/$/);
    });
  });

  it.each([false, true])(
    'shows the service-account auth error when useToken is cached as %s',
    async useToken => {
      vi.mocked(useClustersConf).mockReturnValue({
        'test-cluster': {
          name: 'test-cluster',
          auth_type: '',
          useToken,
          uses_service_account_token: true,
        } as any,
      });
      const error: any = new Error('Service account token is unauthorized');
      error.status = 403;
      vi.mocked(testAuth).mockRejectedValue(error);

      render(
        <Provider store={store}>
          <ThemeProvider theme={theme}>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter
                initialEntries={[
                  {
                    pathname: '/c/test-cluster/login',
                    state: { from: { pathname: '/c/test-cluster/' } },
                  },
                ]}
              >
                <CurrentPath />
                <Route path="/c/test-cluster/login">
                  <AuthChooser />
                </Route>
              </MemoryRouter>
            </QueryClientProvider>
          </ThemeProvider>
        </Provider>
      );

      await waitFor(() => {
        expect(screen.getByText(/Failed to get authentication information:/i)).toBeInTheDocument();
      });
      expect(screen.getByTestId('current-route')).toHaveTextContent('/c/test-cluster/login');
    }
  );

  it('does NOT redirect to IdP when testAuth fails with 502 Bad Gateway and shows error UI', async () => {
    const error: any = new Error('Bad Gateway');
    error.status = 502;
    vi.mocked(testAuth).mockRejectedValue(error);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter
              initialEntries={[
                {
                  pathname: '/auth',
                  state: { from: { pathname: '/c/test-cluster/workloads' } },
                },
              ]}
            >
              <Route path="/auth">
                <AuthChooser>
                  <div>Children Content</div>
                </AuthChooser>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Failed to connect. Please make sure the Kubernetes cluster is running/i)
      ).toBeInTheDocument();
    });

    expect(window.location.href).toBe('');
    expect(sessionStorage.getItem('oidc_return_url')).toBeNull();
  });

  it('does NOT redirect to IdP when testAuth fails with network/server error and shows error UI', async () => {
    const error: any = new Error('Network timeout');
    error.status = 504;
    vi.mocked(testAuth).mockRejectedValue(error);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter
              initialEntries={[
                {
                  pathname: '/auth',
                  state: { from: { pathname: '/c/test-cluster/workloads' } },
                },
              ]}
            >
              <Route path="/auth">
                <AuthChooser>
                  <div>Children Content</div>
                </AuthChooser>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByText(/Failed to get authentication information:/i)).toBeInTheDocument();
    });

    expect(window.location.href).toBe('');
    expect(sessionStorage.getItem('oidc_return_url')).toBeNull();
  });

  it('shows OIDC rejected notice when oidc-login-attempted is set and does not auto-redirect', async () => {
    sessionStorage.setItem('oidc-login-attempted.test-cluster', 'true');

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth']}>
              <Route path="/auth">
                <AuthChooser />
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByText(/The cluster did not accept your sign-in/)).toBeInTheDocument();
    });
    expect(screen.getByText('Sign In')).toBeInTheDocument();
    expect(screen.getByText('Use A Token')).toBeInTheDocument();
    expect(window.location.href).toBe('');
  });

  it('does not auto-redirect when logout=true in search params', async () => {
    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth?logout=true']}>
              <Route path="/auth">
                <AuthChooser />
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByText('Sign In')).toBeInTheDocument();
    });
    expect(vi.mocked(testAuth)).not.toHaveBeenCalled();
  });

  it.each(['loading', 'shadowed'])(
    'preserves the discovery origin when saving auth while the management route is %s',
    async state => {
      const realK8s = await vi.importActual<typeof import('../../lib/k8s')>('../../lib/k8s');
      vi.mocked(useClustersConf).mockImplementation(realK8s.useClustersConf);
      const previous = store.getState().config;
      const hub = { name: 'hub', auth_type: '' };
      const origin = {
        cluster: hub.name,
        entryKey: 'member',
        resource: {
          apiVersion: 'example.io/v1',
          plural: 'fleets',
          namespace: 'default',
          name: 'fleet',
          uid: '123',
        },
      };
      const member = {
        name: 'test-cluster',
        auth_type: '',
        meta_data: { discoveryOrigin: origin },
      };
      store.dispatch(
        setConfig({ clusters: { hub, [member.name]: member }, isDynamicClusterEnabled: true })
      );
      store.dispatch(
        setStatelessConfig({
          statelessClusters:
            state === 'loading' ? null : { hub: { ...hub, server: 'https://browser.example' } },
        })
      );
      vi.mocked(testAuth).mockResolvedValueOnce(undefined as any);
      try {
        render(
          <Provider store={store}>
            <ThemeProvider theme={theme}>
              <QueryClientProvider client={queryClient}>
                <MemoryRouter
                  initialEntries={[{ pathname: '/auth', state: { from: { pathname: '/target' } } }]}
                >
                  <Route path="/auth">
                    <AuthChooser />
                  </Route>
                  <Route path="/target">
                    <CurrentPath />
                  </Route>
                </MemoryRouter>
              </QueryClientProvider>
            </ThemeProvider>
          </Provider>
        );
        await waitFor(() =>
          expect(screen.getByTestId('current-route')).toHaveTextContent('/target')
        );
        expect(store.getState().config.clusters?.[member.name]).toMatchObject({
          useToken: false,
          meta_data: { discoveryOrigin: origin },
        });
        expect(store.getState().config.clusters?.hub).toEqual(hub);
      } finally {
        store.dispatch(
          setConfig({
            clusters: previous.clusters,
            isDynamicClusterEnabled: previous.isDynamicClusterEnabled,
          })
        );
        store.dispatch(setStatelessConfig({ statelessClusters: previous.statelessClusters }));
      }
    }
  );

  it('handles non-OIDC cluster: redirects to from on testAuth success, or token on 401, or error on 504', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': { name: 'test-cluster' } as any,
          'other-cluster': { name: 'other-cluster' } as any,
        },
        oidcAutoLogin: false,
      })
    );

    // 1) testAuth succeeds -> useToken = false and redirects to from
    vi.mocked(testAuth).mockResolvedValueOnce(undefined as any);
    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter
              initialEntries={[{ pathname: '/auth', state: { from: { pathname: '/target' } } }]}
            >
              <Route path="/auth">
                <AuthChooser />
              </Route>
              <Route path="/target">
                <div>Target Page</div>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByText('Target Page')).toBeInTheDocument();
    });

    // 2) testAuth fails with 401 -> redirects to token page
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': { name: 'test-cluster' } as any,
        },
        oidcAutoLogin: false,
      })
    );
    const err401: any = new Error('Unauthorized');
    err401.status = 401;
    vi.mocked(testAuth).mockRejectedValueOnce(err401);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth']}>
              <Route path="/auth">
                <AuthChooser />
              </Route>
              <Route exact path="/c/test-cluster/token">
                <div>Token Page</div>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByText('Token Page')).toBeInTheDocument();
    });

    // 3) testAuth fails with 504 -> shows error and Try Again button works
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': { name: 'test-cluster' } as any,
        },
        oidcAutoLogin: false,
      })
    );
    const err504: any = new Error('Gateway Timeout');
    err504.status = 504;
    vi.mocked(testAuth).mockRejectedValue(err504);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth']}>
              <Route path="/auth">
                <AuthChooser />
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'translation|Try Again' })).toBeInTheDocument();
    });

    vi.mocked(testAuth).mockClear();
    vi.mocked(testAuth).mockResolvedValueOnce(undefined as any);
    fireEvent.click(screen.getByRole('button', { name: 'translation|Try Again' }));
    await waitFor(() => {
      expect(vi.mocked(testAuth)).toHaveBeenCalledTimes(1);
    });
  });

  it('handles PureAuthChooser token button and Back button click/keyboard events', () => {
    const handleOidcAuth = vi.fn();
    const handleTokenAuth = vi.fn();
    const handleTryAgain = vi.fn();
    const handleBackButtonPress = vi.fn();

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth']}>
              <PureAuthChooser
                title="Authentication"
                testingTitle="Getting auth info"
                testingAuth={false}
                error={null}
                oauthUrl="http://localhost/oidc"
                clusterAuthType="oidc"
                handleOidcAuth={handleOidcAuth}
                handleTokenAuth={handleTokenAuth}
                handleTryAgain={handleTryAgain}
                handleBackButtonPress={handleBackButtonPress}
                clusterName="test-cluster"
              />
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Use A Token' }));
    expect(handleTokenAuth).toHaveBeenCalledTimes(1);

    const backBtn = screen.getByText('translation|Back').closest('[role="button"]')!;
    fireEvent.click(backBtn);
    fireEvent.keyDown(backBtn, { key: 'Enter' });
    fireEvent.keyDown(backBtn, { key: ' ' });
    fireEvent.keyDown(backBtn, { key: 'Enter', repeat: true });
    expect(handleBackButtonPress).toHaveBeenCalledTimes(3);
  });

  describe('restricted OIDC compatibility journey', () => {
    const identityPath = '/clusters/test-cluster/apis/authentication.k8s.io/v1/selfsubjectreviews';
    const identityBody = { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' };
    const forbidden = { kind: 'Status', status: 'Failure', code: 403, message: 'restricted user' };
    function chooser(search = '') {
      return render(
        <Provider store={store}>
          <ThemeProvider theme={theme}>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter
                initialEntries={[
                  {
                    pathname: '/auth',
                    search,
                    state: { from: { pathname: '/c/test-cluster/pods' } },
                  },
                ]}
              >
                <Route path="/auth">
                  <AuthChooser />
                </Route>
              </MemoryRouter>
            </QueryClientProvider>
          </ThemeProvider>
        </Provider>
      );
    }

    it('real restricted 403 gets one IdP attempt; actual callback prevents a repeat or credential clear', async () => {
      const actual = await vi.importActual<typeof import('../../lib/k8s/api/v1/clusterApi')>(
        '../../lib/k8s/api/v1/clusterApi'
      );
      vi.mocked(testAuth).mockImplementation(actual.testAuth);
      nock(getAppUrl()).post(identityPath, identityBody).twice().reply(403, forbidden);
      const unusedRules = nock(getAppUrl())
        .post('/clusters/test-cluster/apis/authorization.k8s.io/v1/selfsubjectrulesreviews')
        .reply(201, { status: { resourceRules: [], nonResourceRules: [], incomplete: false } });
      const clearToken = nock(getAppUrl())
        .post(/\/encoded-clusters\/.*\/clear-token/)
        .reply(200, {});
      const first = chooser();
      await waitFor(() => expect(window.location.href).toContain('oidc?dt='));
      first.unmount();
      resetHandledAuthUrls();
      const callback = render(
        <Provider store={store}>
          <MemoryRouter initialEntries={['/oidc-callback?cluster=test-cluster']}>
            <Route path="/oidc-callback">
              <OIDCAuth />
            </Route>
          </MemoryRouter>
        </Provider>
      );
      await waitFor(() =>
        expect(sessionStorage.getItem('oidc-login-attempted.test-cluster')).toBe('true')
      );
      callback.unmount();
      window.location.href = '';
      await expect(testAuth('test-cluster')).rejects.toMatchObject({ status: 403 });
      chooser();
      await screen.findByRole('button', { name: 'Sign In' });
      expect(screen.getByRole('button', { name: 'Use A Token' })).toBeInTheDocument();
      expect(window.location.href).toBe('');
      expect(sessionStorage.getItem('oidc-login-attempted.test-cluster')).toBe('true');
      expect(clearToken.isDone()).toBe(false);
      expect(unusedRules.isDone()).toBe(false);
    });

    it.each(['auto-login off', 'logout'])(
      '%s retains choices without provider redirect or probe',
      async mode => {
        if (mode === 'auto-login off') {
          store.dispatch(
            setConfig({ clusters: store.getState().config.clusters, oidcAutoLogin: false })
          );
        }
        chooser(mode === 'logout' ? '?logout=true' : '');
        await screen.findByRole('button', { name: 'Sign In' });
        expect(screen.getByRole('button', { name: 'Use A Token' })).toBeInTheDocument();
        expect(testAuth).not.toHaveBeenCalled();
        expect(window.location.href).toBe('');
      }
    );
  });

  it('keeps hasExecAuth clusters on AuthChooser and sends retryExec on Try Again', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: '',
            meta_data: { hasExecAuth: true },
          } as any,
        },
        oidcAutoLogin: false,
      })
    );

    const execErr: any = new Error('exec credential authentication failed');
    execErr.status = 401;
    execErr.isExecAuthError = true;
    vi.mocked(testAuth).mockRejectedValueOnce(execErr);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth']}>
              <Route path="/auth">
                <AuthChooser />
              </Route>
              <Route path="/token">
                <div>Token Page</div>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'translation|Try Again' })).toBeInTheDocument();
    });
    expect(screen.queryByText('Token Page')).not.toBeInTheDocument();

    vi.mocked(testAuth).mockClear();
    vi.mocked(testAuth).mockResolvedValueOnce(undefined as any);
    fireEvent.click(screen.getByRole('button', { name: 'translation|Try Again' }));

    await waitFor(() => {
      expect(vi.mocked(testAuth)).toHaveBeenCalledWith('test-cluster', undefined, undefined, {
        retryExec: true,
      });
    });
  });

  it('redirects non-exec clusters to token on 401 and keeps Try Again non-exec on 504', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: '',
            meta_data: {},
          } as any,
          'sibling-cluster': {
            name: 'sibling-cluster',
            auth_type: '',
          } as any,
        },
        oidcAutoLogin: false,
      })
    );

    const err401: any = new Error('Unauthorized');
    err401.status = 401;
    vi.mocked(testAuth).mockRejectedValueOnce(err401);

    const first = render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/c/test-cluster/login']}>
              <CurrentPath />
              <Route path="/c/test-cluster/login">
                <AuthChooser />
              </Route>
              <Route path="/c/test-cluster/token">
                <div>Token Page</div>
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(screen.getByText('Token Page')).toBeInTheDocument();
    });
    first.unmount();

    registerIdentityQueryClient(queryClient);
    queryClient.setQueryData(['clusterMe', 'sibling-cluster'], { username: 'alice' });
    const credentialsChanged = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialsChanged);

    try {
      store.dispatch(
        setConfig({
          clusters: {
            'test-cluster': {
              name: 'test-cluster',
              auth_type: '',
              meta_data: {},
            } as any,
            'sibling-cluster': {
              name: 'sibling-cluster',
              auth_type: '',
            } as any,
          },
          oidcAutoLogin: false,
        })
      );

      const err504: any = new Error('Gateway Timeout');
      err504.status = 504;
      vi.mocked(testAuth).mockReset();
      vi.mocked(testAuth).mockRejectedValue(err504);

      render(
        <Provider store={store}>
          <ThemeProvider theme={theme}>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter initialEntries={['/auth']}>
                <Route path="/auth">
                  <AuthChooser />
                </Route>
              </MemoryRouter>
            </QueryClientProvider>
          </ThemeProvider>
        </Provider>
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'translation|Try Again' })).toBeInTheDocument();
      });

      vi.mocked(testAuth).mockReset();
      vi.mocked(testAuth).mockResolvedValueOnce(undefined as any);
      fireEvent.click(screen.getByRole('button', { name: 'translation|Try Again' }));

      await waitFor(() => {
        expect(vi.mocked(testAuth)).toHaveBeenCalledWith('test-cluster');
      });
      expect(credentialsChanged).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(['clusterMe', 'sibling-cluster'])).toEqual({
        username: 'alice',
      });
    } finally {
      window.removeEventListener('headlamp-credentials-changed', credentialsChanged);
    }
  });

  it('resets identity, resources, permissions, namespaces, and reconnects transports on Try Again recovery', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          'test-cluster': {
            name: 'test-cluster',
            auth_type: '',
            meta_data: { hasExecAuth: true },
          } as any,
          'sibling-cluster': {
            name: 'sibling-cluster',
            auth_type: '',
            meta_data: { hasExecAuth: true },
          } as any,
        },
        oidcAutoLogin: false,
      })
    );

    registerIdentityQueryClient(queryClient);
    const seedAccountA = (cluster: string) => {
      queryClient.setQueryData(['clusterMe', cluster], { username: 'alice' });
      queryClient.setQueryData(['accessibleNamespaces', cluster], ['team-a']);
      queryClient.setQueryData(['kubeObject', 'v1', 'pods', 'default', cluster], ['pod-a']);
      queryClient.setQueryData(
        ['authVisible', 'get', 'pods', 'v1', '', 'default', 'pod-a', '', cluster],
        { allowed: true }
      );
      queryClient.setQueryData(['auth', cluster, 'kubeconfig', '', 'https://k8s.example.com'], {});
    };
    seedAccountA('test-cluster');
    seedAccountA('sibling-cluster');

    const prevGen = getClusterIdentityGeneration('test-cluster');
    const prevSiblingGen = getClusterIdentityGeneration('sibling-cluster');
    const credentialsChanged = vi.fn();
    const identityReset = vi.fn();
    window.addEventListener('headlamp-credentials-changed', credentialsChanged);
    window.addEventListener(IDENTITY_RESET_EVENT, identityReset);

    try {
      const execErr: any = new Error('exec credential authentication failed');
      execErr.status = 401;
      execErr.isExecAuthError = true;
      vi.mocked(testAuth).mockRejectedValueOnce(execErr);

      render(
        <Provider store={store}>
          <ThemeProvider theme={theme}>
            <QueryClientProvider client={queryClient}>
              <MemoryRouter initialEntries={['/auth']}>
                <Route path="/auth">
                  <AuthChooser />
                </Route>
              </MemoryRouter>
            </QueryClientProvider>
          </ThemeProvider>
        </Provider>
      );

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'translation|Try Again' })).toBeInTheDocument();
      });

      // A failed retry must not wipe cached state or reconnect transports.
      vi.mocked(testAuth).mockRejectedValueOnce(execErr);
      fireEvent.click(screen.getByRole('button', { name: 'translation|Try Again' }));
      await waitFor(() => {
        expect(vi.mocked(testAuth)).toHaveBeenCalledTimes(2);
      });
      expect(credentialsChanged).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(['clusterMe', 'test-cluster'])).toEqual({
        username: 'alice',
      });

      // A successful manual exec login (potentially selecting a different account)
      // must clear cached state across sibling clusters and reconnect transports.
      vi.mocked(testAuth).mockResolvedValueOnce(undefined as any);
      fireEvent.click(screen.getByRole('button', { name: 'translation|Try Again' }));

      await waitFor(() => {
        expect(credentialsChanged).toHaveBeenCalledTimes(1);
      });
      expect((credentialsChanged.mock.calls[0][0] as CustomEvent).detail?.cluster).toBeUndefined();
      expect(identityReset).toHaveBeenCalledTimes(1);
      expect(getClusterIdentityGeneration('test-cluster')).not.toBe(prevGen);
      expect(getClusterIdentityGeneration('sibling-cluster')).not.toBe(prevSiblingGen);
      for (const cluster of ['test-cluster', 'sibling-cluster']) {
        expect(queryClient.getQueryData(['clusterMe', cluster])).toBeUndefined();
        expect(queryClient.getQueryData(['accessibleNamespaces', cluster])).toBeUndefined();
        expect(
          queryClient.getQueryData(['kubeObject', 'v1', 'pods', 'default', cluster])
        ).toBeUndefined();
        expect(
          queryClient.getQueryData([
            'authVisible',
            'get',
            'pods',
            'v1',
            '',
            'default',
            'pod-a',
            '',
            cluster,
          ])
        ).toBeUndefined();
      }
    } finally {
      window.removeEventListener('headlamp-credentials-changed', credentialsChanged);
      window.removeEventListener(IDENTITY_RESET_EVENT, identityReset);
    }
  });

  it('sets oidc-login-attempted before setting window.location.href on oidcAutoLogin', async () => {
    let attemptedWhenNavigated: string | null = null;
    let hrefValue = '';
    Object.defineProperty(window, 'location', {
      value: {
        ...originalLocation,
        get href() {
          return hrefValue;
        },
        set href(nextHref: string) {
          attemptedWhenNavigated = sessionStorage.getItem('oidc-login-attempted.test-cluster');
          hrefValue = nextHref;
        },
        search: '',
        pathname: '',
        origin: 'http://localhost:3000',
      },
      writable: true,
      configurable: true,
    });

    const err401: any = new Error('Unauthorized');
    err401.status = 401;
    vi.mocked(testAuth).mockRejectedValueOnce(err401);

    render(
      <Provider store={store}>
        <ThemeProvider theme={theme}>
          <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={['/auth']}>
              <Route path="/auth">
                <AuthChooser />
              </Route>
            </MemoryRouter>
          </QueryClientProvider>
        </ThemeProvider>
      </Provider>
    );

    await waitFor(() => {
      expect(hrefValue).toContain('oidc?dt=');
    });
    expect(attemptedWhenNavigated).toBe('true');
  });
});
