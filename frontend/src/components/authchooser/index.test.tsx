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
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import nock from 'nock';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getAppUrl } from '../../helpers/getAppUrl';
import { useClustersConf } from '../../lib/k8s';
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

  describe('when the login choice is shown (autologin off)', () => {
    const renderChooser = () =>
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

    // tokenLoginDisabled is the mark the backend puts on the clusters it refuses a token for.
    const configureOidcCluster = (
      disableTokenLogin: boolean,
      tokenLoginDisabled = disableTokenLogin
    ) =>
      store.dispatch(
        setConfig({
          clusters: {
            'test-cluster': {
              name: 'test-cluster',
              auth_type: 'oidc',
              meta_data: { auth_type: 'oidc', tokenLoginDisabled },
            } as any,
          },
          oidcAutoLogin: false,
          disableTokenLogin,
        })
      );

    it('hides "Use A Token" for an OIDC cluster when token login is disabled', async () => {
      configureOidcCluster(true);

      renderChooser();

      expect(await screen.findByText('Sign In')).toBeInTheDocument();
      expect(screen.queryByText('Use A Token')).not.toBeInTheDocument();
    });

    it('shows "Use A Token" for an OIDC cluster when token login is not disabled', async () => {
      configureOidcCluster(false);

      renderChooser();

      expect(await screen.findByText('Sign In')).toBeInTheDocument();
      expect(screen.getByText('Use A Token')).toBeInTheDocument();
    });

    // auth_type is 'oidc' for any auth provider, such as gcp or azure. The backend only
    // refuses the token of the clusters it marks, so the others must keep the option.
    it('keeps "Use A Token" when the backend does not refuse the token of the cluster', async () => {
      configureOidcCluster(true, false);

      renderChooser();

      expect(await screen.findByText('Sign In')).toBeInTheDocument();
      expect(screen.getByText('Use A Token')).toBeInTheDocument();
    });

    it('shows "Use A Token" for a cluster without OIDC', () => {
      render(
        <Provider store={store}>
          <ThemeProvider theme={theme}>
            <MemoryRouter>
              <PureAuthChooser
                title="Authentication"
                testingTitle="Getting auth info"
                testingAuth={false}
                error={null}
                oauthUrl=""
                clusterAuthType=""
                clusterName="token-cluster"
                disableTokenLogin={false}
                handleOidcAuth={() => {}}
                handleTokenAuth={() => {}}
                handleTryAgain={() => {}}
                handleBackButtonPress={() => {}}
              />
            </MemoryRouter>
          </ThemeProvider>
        </Provider>
      );

      expect(screen.getByText('Use A Token')).toBeInTheDocument();
    });

    it('does not go to the token page when a refresh marks the cluster during the auth check', async () => {
      store.dispatch(
        setConfig({
          clusters: { 'test-cluster': { name: 'test-cluster' } as any },
          oidcAutoLogin: false,
        })
      );
      let failAuth: (err: any) => void = () => {};
      vi.mocked(testAuth).mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          failAuth = reject;
        })
      );

      renderChooser();
      await waitFor(() => expect(vi.mocked(testAuth)).toHaveBeenCalled());

      act(() => {
        configureOidcCluster(true);
      });
      const err401: any = new Error('Unauthorized');
      err401.status = 401;
      await act(async () => {
        failAuth(err401);
      });

      // Going to the token page would leave /auth and unmount the chooser.
      expect(await screen.findByText('Sign In')).toBeInTheDocument();
    });

    // useToken survives config refreshes, so it can be left from before the cluster used OIDC.
    it('does not send a cluster that refuses tokens to the token page', async () => {
      store.dispatch(
        setConfig({
          clusters: {
            'test-cluster': {
              name: 'test-cluster',
              auth_type: 'oidc',
              useToken: true,
              meta_data: { auth_type: 'oidc', tokenLoginDisabled: true },
            } as any,
          },
          oidcAutoLogin: false,
          disableTokenLogin: true,
        })
      );

      renderChooser();

      expect(await screen.findByText('Sign In')).toBeInTheDocument();
      expect(screen.queryByText('Use A Token')).not.toBeInTheDocument();
    });

    // The backend also marks aliases such as "name;" that do not use OIDC: they can sign in
    // neither with OIDC nor with a token, so the chooser must offer neither.
    it('offers no login for a marked cluster without OIDC', async () => {
      const error: any = new Error('Unauthorized');
      error.status = 401;
      vi.mocked(testAuth).mockRejectedValue(error);
      store.dispatch(
        setConfig({
          clusters: {
            'test-cluster': {
              name: 'test-cluster',
              auth_type: '',
              meta_data: { tokenLoginDisabled: true },
            } as any,
          },
          oidcAutoLogin: false,
          disableTokenLogin: true,
        })
      );

      renderChooser();

      await waitFor(() => expect(testAuth).toHaveBeenCalled());
      // Still on the chooser: a redirect to the token page would unmount it.
      await waitFor(() =>
        expect(document.getElementById('authchooser-dialog-title')).toBeInTheDocument()
      );
      expect(screen.queryByText('Sign In')).not.toBeInTheDocument();
      expect(screen.queryByText('Use A Token')).not.toBeInTheDocument();
    });

    // The mocked hook is never stale, so only the real one shows this.
    describe('with the real useClustersConf', () => {
      const mockedUseClustersConf = vi.mocked(useClustersConf);
      const mockedImplementation = mockedUseClustersConf.getMockImplementation();

      beforeEach(async () => {
        const actual = await vi.importActual<typeof import('../../lib/k8s')>('../../lib/k8s');
        mockedUseClustersConf.mockImplementation(actual.useClustersConf);
      });

      afterEach(() => {
        // Unmount first: the chooser must not render again with the other hook.
        cleanup();
        store.dispatch(setStatelessConfig({ statelessClusters: null }));
        mockedUseClustersConf.mockImplementation(mockedImplementation!);
      });

      it('hides "Use A Token" when a new config disables it for the same cluster', async () => {
        configureOidcCluster(false);

        renderChooser();

        expect(await screen.findByText('Use A Token')).toBeInTheDocument();

        act(() => {
          configureOidcCluster(true);
        });

        await waitFor(() => {
          expect(screen.queryByText('Use A Token')).not.toBeInTheDocument();
        });
        expect(screen.getByText('Sign In')).toBeInTheDocument();
      });

      it.each([
        ['an OIDC', 'oidc'],
        ['a token', ''],
      ])(
        'offers only "Sign In" when %s stateless cluster has the same name',
        async (_, authType) => {
          vi.mocked(testAuth).mockReturnValue(new Promise(() => {}));
          configureOidcCluster(true);
          store.dispatch(
            setStatelessConfig({
              statelessClusters: {
                'test-cluster': {
                  name: 'test-cluster',
                  auth_type: authType,
                  meta_data: { auth_type: authType },
                } as any,
              },
            })
          );

          renderChooser();

          expect(await screen.findByText('Sign In')).toBeInTheDocument();
          expect(screen.queryByText('Use A Token')).not.toBeInTheDocument();
          expect(testAuth).not.toHaveBeenCalled();
        }
      );
    });
  });
});
