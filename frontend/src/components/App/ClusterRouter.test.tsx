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

import '../../lib/router/index';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { createBrowserHistory, createHashHistory, History } from 'history';
import { SnackbarProvider } from 'notistack';
import { ReactNode, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { Provider } from 'react-redux';
import { Link, Redirect, Route, useHistory, useLocation } from 'react-router-dom';
import { isElectron } from '../../helpers/isElectron';
import { getCluster, getSelectedClusters } from '../../lib/cluster';
import { clusterPreOpenOptions, withPreparedCluster } from '../../lib/clusterPreOpen';
import { useCluster, useSelectedClusters } from '../../lib/k8s';
import { request } from '../../lib/k8s/api/v1/clusterRequests';
import { resetPreparedClusterConnections } from '../../lib/preparedClusterConnection';
import { createMuiTheme } from '../../lib/themes';
import {
  registerClusterPreOpenHook,
  resetClusterPreOpenHooksForTests,
} from '../../plugin/clusterPreOpen';
import { pluginsLoaded } from '../../plugin/pluginsSlice';
import {
  ClusterPreOpenContext,
  clusterPreOpenHooksChanged,
} from '../../redux/clusterProviderSlice';
import { setConfig, setStatelessConfig, setStatelessConfigError } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { UIPanel } from '../../redux/uiSlice';
import { storeStatelessClusterKubeconfig } from '../../stateless';
import { findKubeconfigByClusterName } from '../../stateless/findKubeconfigByClusterName';
import { ActivitiesRenderer, Activity } from '../activity/Activity';
import AlertNotification from '../common/AlertNotification';
import HeadlampLink from '../common/Link';
import ClusterLayout from './ClusterLayout';
import ClusterRouter from './ClusterRouter';
import Home from './Home';

rstest.mock('../../stateless/findKubeconfigByClusterName', () => ({
  findKubeconfigByClusterName: testRunner.fn(async () => null),
}));
rstest.mock('../../stateless/getUserIdFromLocalStorage', () => ({
  getUserIdFromLocalStorage: () => 'router-test',
}));
rstest.mock('../../lib/auth', () => ({ logout: testRunner.fn() }));
rstest.mock('../../helpers/isElectron', () => ({ isElectron: testRunner.fn(() => false) }));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type GateDelay = ReturnType<typeof deferred> & { blocked: boolean };

function DelayedGate({ delay, children }: { delay?: GateDelay; children: ReactNode }) {
  const { pathname } = useLocation();
  if (delay?.blocked && pathname === '/c/cluster-b/pods') {
    throw delay.promise;
  }
  return <>{children}</>;
}

const panelMounted = testRunner.fn();
const panelDisposed = testRunner.fn();
const sessionOpened = testRunner.fn();
const sessionClosed = testRunner.fn();
const timerSelection = testRunner.fn();

function StatefulPanel() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    panelMounted();
    const timer = setInterval(() => {
      timerSelection(getCluster(), getSelectedClusters());
      void request('/panel-status');
    }, 1000);
    return () => {
      panelDisposed();
      clearInterval(timer);
    };
  }, []);
  return (
    <button data-testid="panel" onClick={() => setCount(count + 1)}>
      panel {count}
    </button>
  );
}

function Session() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    sessionOpened();
    return () => {
      sessionClosed();
    };
  }, []);
  return (
    <button data-testid="session" onClick={() => setCount(count + 1)}>
      session {count}
    </button>
  );
}

let appHistory: History;
function CaptureHistory() {
  const history = useHistory();
  const cluster = useCluster();
  const selected = useSelectedClusters();
  useLayoutEffect(() => {
    appHistory = history;
  }, [history]);
  return <span data-testid="hook-selection">{JSON.stringify([cluster, selected])}</span>;
}

function Destination() {
  const history = useHistory();
  const { pathname } = useLocation();
  useLayoutEffect(() => {
    appHistory = history;
  }, [history]);
  useEffect(() => {
    if (getCluster()) void request('/destination-view').catch(() => {});
  }, [pathname]);
  return (
    <main>
      <div data-testid="route">{pathname}</div>
      <Link to="/c/cluster-b/pods">Open B</Link>
      <Link to="/c/%2541/pods">Open percent</Link>
      <Link to="/c/50%25off/pods">Open percentage</Link>
      <HeadlampLink routeName="settingsCluster" params={{ cluster: 'cluster-a' }}>
        Open settings
      </HeadlampLink>
      <AlertNotification />
    </main>
  );
}

const panels: Record<UIPanel['side'], UIPanel[]> = {
  top: [{ id: 'persistent', side: 'top', component: StatefulPanel }],
  left: [],
  right: [],
  bottom: [],
};
const clusters = Object.fromEntries(
  ['cluster-a', 'cluster-b', 'cluster-c'].map(name => [name, { name, auth_type: '' }])
);

describe('prepared cluster navigation', () => {
  let client: QueryClient;
  let requests: string[];
  let previousPath: string;
  let previousBaseUrl: string | undefined;
  let hook: ReturnType<typeof testRunner.fn<(context: ClusterPreOpenContext) => Promise<void>>>;

  beforeEach(() => {
    testRunner.clearAllMocks();
    testRunner.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    resetClusterPreOpenHooksForTests();
    previousPath = window.location.pathname + window.location.search + window.location.hash;
    previousBaseUrl = window.headlampBaseUrl;
    testRunner.mocked(isElectron).mockReturnValue(false);
    window.history.replaceState({}, '', '/c/cluster-a/pods');
    store.dispatch(setConfig({ clusters, isDynamicClusterEnabled: false }));
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessConfigError(null));
    resetPreparedClusterConnections();
    testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(null);
    store.dispatch(pluginsLoaded());
    Activity.reset();
    hook = testRunner.fn(async () => {});
    registerClusterPreOpenHook(hook);
    store.dispatch(clusterPreOpenHooksChanged());
    requests = [];
    testRunner.stubGlobal(
      'fetch',
      testRunner.fn(async (url: string) => {
        requests.push(String(url));
        return new Response('{}', { status: 200 });
      })
    );
    client = new QueryClient();
  });

  afterEach(async () => {
    cleanup();
    await client.cancelQueries();
    client.clear();
    Activity.reset();
    resetClusterPreOpenHooksForTests();
    resetPreparedClusterConnections();
    testRunner.useRealTimers();
    testRunner.unstubAllGlobals();
    window.headlampBaseUrl = previousBaseUrl;
    testRunner.mocked(isElectron).mockReturnValue(false);
    window.history.replaceState({}, '', previousPath);
  });

  function mount(
    history: History = createBrowserHistory(),
    redirect = false,
    gateDelay?: GateDelay,
    showHome = false
  ) {
    Activity.launch({
      id: 'session',
      title: 'Terminal session',
      cluster: 'cluster-a',
      location: 'split-right',
      content: <Session />,
    });
    return render(
      <Provider store={store}>
        <QueryClientProvider client={client}>
          <SnackbarProvider>
            <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
              <ClusterRouter history={history}>
                <CaptureHistory />
                {showHome && (
                  <Route exact path="/">
                    <Home />
                  </Route>
                )}
                {redirect && (
                  <Route path="/c/cluster-a/pods" exact>
                    <Redirect to="/c/cluster-b/pods" />
                  </Route>
                )}
                <Suspense fallback={null}>
                  <DelayedGate delay={gateDelay}>
                    <ClusterLayout panels={panels}>
                      <Destination />
                      <ActivitiesRenderer />
                    </ClusterLayout>
                  </DelayedGate>
                </Suspense>
              </ClusterRouter>
            </ThemeProvider>
          </SnackbarProvider>
        </QueryClientProvider>
      </Provider>
    );
  }

  async function ready() {
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByTestId('panel')).toBeInTheDocument();
  }

  it('reruns preparation after a committed leave and immediate re-entry', async () => {
    mount();
    await ready();
    expect(hook).toHaveBeenCalledOnce();
    act(() => appHistory.push('/settings'));
    await waitFor(() => expect(getCluster()).toBeNull());
    act(() => appHistory.push('/c/cluster-a/pods'));
    await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
    await ready();
  });

  it.each(['/settings', '/c/cluster-a+cluster-b/pods'])(
    'evicts A synchronously on a rapid leave through %s and re-entry',
    async leave => {
      mount();
      await ready();
      const query = () =>
        client.getQueryCache().find({ queryKey: ['clusterPreOpen', 'cluster-a'], exact: false });
      const original = query();
      expect(original).toBeDefined();
      act(() => {
        appHistory.push(leave);
        appHistory.push('/c/cluster-a/pods');
      });
      await waitFor(() => expect(hook).toHaveBeenCalledTimes(2));
      expect(query()).not.toBe(original);
      await ready();
      expect(getSelectedClusters()).toEqual(['cluster-a']);
    }
  );

  it('does not evict a live settings preparation observer on a rapid leave', async () => {
    mount();
    await ready();
    const preparation = clusterPreOpenOptions(
      'cluster-a',
      clusters['cluster-a'],
      true,
      store.getState().clusterProvider.preOpenHooksRevision,
      store.dispatch
    );
    const query = client.getQueryCache().find({ queryKey: preparation.queryKey });
    const reading = deferred();
    const read = withPreparedCluster(
      client,
      preparation,
      new AbortController().signal,
      () => reading.promise
    );
    await act(async () => {
      appHistory.push('/settings');
      expect(client.getQueryCache().find({ queryKey: preparation.queryKey })).toBe(query);
      appHistory.push('/c/cluster-a/pods');
    });
    await ready();
    expect(hook).toHaveBeenCalledOnce();
    expect(client.getQueryCache().find({ queryKey: preparation.queryKey })).toBe(query);
    await act(async () => {
      reading.resolve();
      await read;
    });
  });

  it('keeps the generated settings selector in search when clicking a Headlamp link', async () => {
    mount();
    await ready();
    fireEvent.click(screen.getByText('Open settings'));
    await waitFor(() => expect(appHistory.location.pathname).toBe('/settings/cluster'));
    expect(appHistory.location.search).toBe('?c=cluster-a');
  });

  it.each([
    ['browser', '%2541', '%41'],
    ['hash', '%2541', '%41'],
    ['browser', '50%25off', '50%off'],
    ['hash', '50%25off', '50%off'],
  ] as const)(
    'initializes cold %s cluster hooks from the decoded path %s',
    async (mode, encoded, cluster) => {
      testRunner.mocked(isElectron).mockReturnValue(mode === 'hash');
      window.history.replaceState({}, '', `${mode === 'hash' ? '/#' : ''}/c/${encoded}/pods`);
      store.dispatch(setConfig({ clusters: { [cluster]: { name: cluster, auth_type: '' } } }));
      mount(mode === 'hash' ? createHashHistory() : createBrowserHistory());
      expect(screen.getByTestId('hook-selection')).toHaveTextContent(
        JSON.stringify([cluster, [cluster]])
      );
      await ready();
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ cluster }));
      expect(screen.getByTestId('hook-selection')).toHaveTextContent(
        JSON.stringify([cluster, [cluster]])
      );
    }
  );

  async function pollOnlyA() {
    await act(async () => await testRunner.advanceTimersByTimeAsync(5000));
    expect(timerSelection).toHaveBeenLastCalledWith('cluster-a', ['cluster-a']);
    expect(requests.some(url => url.includes('/clusters/cluster-b/'))).toBe(false);
    expect(panelDisposed).not.toHaveBeenCalled();
    expect(sessionClosed).not.toHaveBeenCalled();
  }

  function expectPreserved() {
    expect(screen.getByTestId('panel')).toHaveTextContent('panel 1');
    expect(screen.getByTestId('session')).toHaveTextContent('session 1');
    expect(panelMounted).toHaveBeenCalledOnce();
    expect(sessionOpened).toHaveBeenCalledOnce();
    expect(panelDisposed).not.toHaveBeenCalled();
    expect(sessionClosed).not.toHaveBeenCalled();
  }

  it('prepares links before PUSH and retains panel/session state through failure and retry', async () => {
    mount();
    await ready();
    fireEvent.click(screen.getByTestId('panel'));
    fireEvent.click(screen.getByTestId('session'));
    const attempt = deferred();
    hook.mockImplementationOnce(() => attempt.promise);
    fireEvent.click(screen.getByRole('link', { name: 'Open B' }));

    expect(await screen.findByRole('dialog')).toHaveTextContent('cluster-b');
    expect(window.location.pathname).toBe('/c/cluster-a/pods');
    expect(screen.getByTestId('route')).toHaveTextContent('/c/cluster-a/pods');
    await pollOnlyA();
    await act(async () => attempt.reject(new Error('proxy failed\nretry later')));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.getByRole('dialog', { name: 'Could not open cluster' })).toContainElement(retry);
    expect(retry).toHaveFocus();
    await pollOnlyA();
    expectPreserved();

    const recovery = deferred();
    hook.mockImplementationOnce(() => recovery.promise);
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Preparing cluster'));
    await pollOnlyA();
    await act(async () => recovery.resolve());
    await ready();
    expect(window.location.pathname).toBe('/c/cluster-b/pods');
    expect(screen.getByTestId('route')).toHaveTextContent('/c/cluster-b/pods');
    expectPreserved();
    expect(hook.mock.calls.map(([context]) => context.cluster)).toEqual([
      'cluster-a',
      'cluster-b',
      'cluster-b',
    ]);
    expect(requests.some(url => url.includes('/clusters/cluster-b/destination-view'))).toBe(true);

    act(() => appHistory.push('/c/cluster-b/services'));
    await ready();
    expect(hook).toHaveBeenCalledTimes(3);
    expectPreserved();
  });

  it('cancels a superseded REPLACE, ignores late progress/success, and aborts on Home', async () => {
    mount();
    await ready();
    const first = deferred();
    hook.mockImplementationOnce(() => first.promise);
    act(() => appHistory.replace('/c/cluster-b/pods'));
    await screen.findByRole('dialog');
    const abandoned = hook.mock.calls.at(-1)![0];

    const second = deferred();
    hook.mockImplementationOnce(() => second.promise);
    act(() => appHistory.push('/c/cluster-c/pods'));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('cluster-c'));
    expect(abandoned.signal?.aborted).toBe(true);
    await act(async () => {
      abandoned.reportProgress?.('obsolete');
      first.resolve();
    });

    expect(window.location.pathname).toBe('/c/cluster-a/pods');
    expect(screen.queryByText('obsolete')).not.toBeInTheDocument();
    const cancelled = hook.mock.calls.at(-1)![0];
    fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
    await ready();
    expect(cancelled.signal?.aborted).toBe(true);
    expect(window.location.pathname).toBe('/');
    await act(async () => second.resolve());
    expect(window.location.pathname).toBe('/');
    expect(panelMounted).toHaveBeenCalledOnce();
    expect(sessionOpened).toHaveBeenCalledOnce();
  });

  it('uses generic progress for runtime objects without storing or logging their contents', async () => {
    mount();
    await ready();
    const opening = deferred();
    hook.mockImplementationOnce(() => opening.promise);
    act(() => appHistory.push('/c/cluster-b/pods'));
    await screen.findByRole('dialog');
    const context = hook.mock.calls.at(-1)![0];
    const warn = testRunner.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      act(() => context.reportProgress?.({ secret: 'private' } as unknown as string));
      expect(screen.getByRole('status')).toHaveTextContent('Preparing cluster…');
      expect(store.getState().clusterProvider.preparing['cluster-b'].message).toBe('');
      expect(warn).toHaveBeenCalledExactlyOnceWith('Cluster preparation progress must be a string');
      fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
      await ready();
      await act(async () => {
        context.reportProgress?.('obsolete');
        opening.resolve();
      });
      expect(store.getState().clusterProvider.preparing['cluster-b']).toBeUndefined();
      expect(window.location.pathname).toBe('/');
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['browser', 'hash'])(
    'keeps committed helpers safe during real %s back/forward POP without reversing the browser stack',
    async mode => {
      testRunner.mocked(isElectron).mockReturnValue(mode === 'hash');
      window.headlampBaseUrl = mode === 'browser' ? '/base' : '';
      window.history.replaceState(
        {},
        '',
        mode === 'hash' ? '/#/c/cluster-b/pods' : '/base/c/cluster-b/pods'
      );
      const history =
        mode === 'hash' ? createHashHistory() : createBrowserHistory({ basename: '/base' });
      history.push('/c/cluster-a/pods');
      const length = window.history.length;
      mount(history);
      await ready();
      fireEvent.click(screen.getByTestId('panel'));
      fireEvent.click(screen.getByTestId('session'));
      const back = deferred();
      hook.mockImplementationOnce(() => back.promise);
      act(() => appHistory.goBack());
      await screen.findByRole('dialog');

      expect(mode === 'hash' ? window.location.hash : window.location.pathname).toContain(
        '/c/cluster-b/pods'
      );
      expect(getCluster()).toBe('cluster-a');
      expect(getSelectedClusters()).toEqual(['cluster-a']);
      expect(screen.getByTestId('route')).toHaveTextContent('/c/cluster-a/pods');
      await pollOnlyA();
      expectPreserved();
      await act(async () => back.reject(new Error('POP preparation failed')));
      const retry = await screen.findByRole('button', { name: 'Retry' });
      await pollOnlyA();
      const recovered = deferred();
      hook.mockImplementationOnce(() => recovered.promise);
      fireEvent.click(retry);
      await waitFor(() =>
        expect(screen.getByRole('dialog')).toHaveTextContent('Preparing cluster')
      );
      await pollOnlyA();
      await act(async () => recovered.resolve());
      await ready();
      expect(getCluster()).toBe('cluster-b');
      expect(screen.getByTestId('route')).toHaveTextContent('/c/cluster-b/pods');
      expectPreserved();
      expect(window.history.length).toBe(length);
      await act(async () => await new Promise(resolve => setTimeout(resolve, 10)));

      const forward = deferred();
      hook.mockImplementationOnce(() => forward.promise);
      act(() => appHistory.goForward());
      await screen.findByRole('dialog');
      expect(mode === 'hash' ? window.location.hash : window.location.pathname).toContain(
        '/c/cluster-a/pods'
      );
      expect(getCluster()).toBe('cluster-b');
      await act(async () => await testRunner.advanceTimersByTimeAsync(1000));
      expect(timerSelection).toHaveBeenLastCalledWith('cluster-b', ['cluster-b']);
      await act(async () => forward.resolve());
      await ready();
      expect(getCluster()).toBe('cluster-a');
      expect(hook.mock.calls.map(([context]) => context.cluster)).toEqual([
        'cluster-a',
        'cluster-b',
        'cluster-b',
        'cluster-a',
      ]);
      expect(window.history.length).toBe(length);
      expectPreserved();
    }
  );

  it('handles a second POP and Home cancellation without exposing the abandoned cluster', async () => {
    window.history.replaceState({}, '', '/c/cluster-b/pods');
    const history = createBrowserHistory();
    history.push('/c/cluster-a/pods');
    mount(history);
    await ready();
    const opening = deferred();
    hook.mockImplementationOnce(() => opening.promise);
    act(() => appHistory.goBack());
    await screen.findByRole('dialog');
    const abandoned = hook.mock.calls.at(-1)![0];

    act(() => appHistory.goForward());
    await ready();
    expect(abandoned.signal?.aborted).toBe(true);
    expect(window.location.pathname).toBe('/c/cluster-a/pods');
    await act(async () => opening.resolve());
    await pollOnlyA();
    const next = deferred();
    hook.mockImplementationOnce(() => next.promise);
    act(() => appHistory.goBack());
    await screen.findByRole('dialog');
    const cancelled = hook.mock.calls.at(-1)![0];
    fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
    await ready();
    expect(cancelled.signal?.aborted).toBe(true);
    expect(getCluster()).toBeNull();
    expect(window.location.pathname).toBe('/');
    await act(async () => next.resolve());
    expect(getCluster()).toBeNull();
    expect(panelMounted).toHaveBeenCalledOnce();
    expect(sessionOpened).toHaveBeenCalledOnce();
  });

  it('preserves REPLACE search/hash/state and does not add a history entry', async () => {
    mount();
    await ready();
    const length = window.history.length;
    const opening = deferred();
    hook.mockImplementationOnce(() => opening.promise);
    act(() =>
      appHistory.replace({
        pathname: '/c/cluster-b/services',
        search: '?label=app',
        hash: '#details',
        state: { source: 'plugin' },
      })
    );
    await screen.findByRole('dialog');
    expect(window.location.pathname).toBe('/c/cluster-a/pods');
    await pollOnlyA();
    await act(async () => opening.resolve());
    await ready();
    expect(appHistory.location).toMatchObject({
      pathname: '/c/cluster-b/services',
      search: '?label=app',
      hash: '#details',
      state: { source: 'plugin' },
    });
    expect(window.history.length).toBe(length);
    expect(hook.mock.calls.map(([context]) => context.cluster)).toEqual(['cluster-a', 'cluster-b']);
  });

  it('retains mounts for immediately ignored hooks and for navigation with no hooks', async () => {
    mount();
    await ready();
    act(() => appHistory.push('/c/cluster-b/pods'));
    await ready();
    expect(getCluster()).toBe('cluster-b');
    expect(panelMounted).toHaveBeenCalledOnce();
    expect(sessionOpened).toHaveBeenCalledOnce();
    expect(hook).toHaveBeenCalledTimes(2);
    resetClusterPreOpenHooksForTests();
    act(() => store.dispatch(clusterPreOpenHooksChanged()));
    act(() => appHistory.push('/c/cluster-c/pods'));
    await ready();
    expect(getCluster()).toBe('cluster-c');
    expect(hook).toHaveBeenCalledTimes(2);
    expect(panelMounted).toHaveBeenCalledOnce();
    expect(sessionOpened).toHaveBeenCalledOnce();
  });

  it('handles a mount-time Redirect before parent layout effects start listening', async () => {
    resetClusterPreOpenHooksForTests();
    mount(createBrowserHistory(), true);
    await ready();
    expect(screen.getByTestId('route')).toHaveTextContent('/c/cluster-b/pods');
    expect(getCluster()).toBe('cluster-b');
    expect(hook).not.toHaveBeenCalled();
  });

  it('keeps no-hook navigation pending until failed configuration is retried successfully', async () => {
    resetClusterPreOpenHooksForTests();
    store.dispatch(setConfig({ clusters: null, isDynamicClusterEnabled: false }));
    let available = false;
    const loadConfig = async () => {
      if (!available) throw new Error('Backend configuration failed');
      store.dispatch(setConfig({ clusters }));
      return { clusters };
    };
    await expect(
      client.fetchQuery({
        queryKey: ['cluster-fetch'],
        queryFn: loadConfig,
        retry: false,
      })
    ).rejects.toThrow('Backend configuration failed');
    mount();
    act(() => appHistory.push('/c/cluster-b/pods'));
    expect(window.location.pathname).toBe('/c/cluster-a/pods');
    expect(getCluster()).toBe('cluster-a');
    available = true;
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await ready();
    expect(window.location.pathname).toBe('/c/cluster-b/pods');
    expect(getCluster()).toBe('cluster-b');
    expect(hook).not.toHaveBeenCalled();
  });

  it('escapes preparation to the browser chooser without single-cluster auto-redirect', async () => {
    store.dispatch(
      setConfig({ clusters: { 'cluster-a': clusters['cluster-a'] }, clusterSources: [] })
    );
    const opening = deferred();
    hook.mockImplementation(() => opening.promise);
    mount(undefined, false, undefined, true);
    await screen.findByRole('dialog');
    const signal = hook.mock.calls[0][0].signal;
    fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
    await ready();
    expect(appHistory.location.pathname).toBe('/');
    expect(signal?.aborted).toBe(true);
    expect(hook).toHaveBeenCalledOnce();
  });

  it('does not let Home auto-redirect supersede a pending cold-link POP during config loading', async () => {
    window.history.replaceState({}, '', '/');
    store.dispatch(setConfig({ clusters: null, isDynamicClusterEnabled: false }));
    const opening = deferred();
    hook.mockImplementation(() => opening.promise);
    mount(undefined, false, undefined, true);
    act(() => {
      window.history.pushState({}, '', '/c/cluster-a/login');
      window.dispatchEvent(new PopStateEvent('popstate'));
      store.dispatch(
        setConfig({
          clusters: { 'cluster-a': clusters['cluster-a'] },
          clusterSources: [],
        })
      );
    });
    await screen.findByRole('dialog');
    await act(async () => opening.resolve());
    await ready();
    expect(appHistory.location.pathname).toBe('/c/cluster-a/login');
    expect(window.location.pathname).toBe('/c/cluster-a/login');
  });

  it.each(['browser', 'hash'] as const)(
    'preserves encoded React Router links in %s history',
    async mode => {
      store.dispatch(
        setConfig({
          clusters: {
            ...clusters,
            '%41': { name: '%41', auth_type: '' },
            '50%off': { name: '50%off', auth_type: '' },
          },
        })
      );
      if (mode === 'hash') window.history.replaceState({}, '', '/#/c/cluster-a/pods');
      mount(mode === 'hash' ? createHashHistory() : createBrowserHistory());
      await ready();
      for (const [label, path, cluster] of [
        ['Open percent', '/c/%2541/pods', '%41'],
        ['Open percentage', '/c/50%25off/pods', '50%off'],
      ]) {
        const link = screen.getByRole('link', { name: label });
        expect(link).toHaveAttribute('href', `${mode === 'hash' ? '#' : ''}${path}`);
        fireEvent.click(link);
        await ready();
        expect(mode === 'hash' ? window.location.hash.slice(1) : window.location.pathname).toBe(
          path
        );
        expect(getCluster()).toBe(cluster);
      }
    }
  );

  it.each(['complete', 'supersede', 'cancel'])(
    'retains a programmatic navigation requested by a commit listener (%s)',
    async outcome => {
      const gateDelay: GateDelay = { ...deferred(), blocked: true };
      mount(undefined, false, gateDelay);
      await ready();
      const opening = deferred();
      hook.mockImplementation(context =>
        context.cluster === 'cluster-c' ? opening.promise : Promise.resolve()
      );
      const unlisten = appHistory.listen(location => {
        if (location.pathname === '/c/cluster-b/pods') {
          appHistory.push('/c/cluster-c/pods');
        }
      });
      try {
        act(() => appHistory.push('/c/cluster-b/pods'));
        await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('cluster-c'));
        expect(getCluster()).toBe('cluster-b');
        expect(requests.some(url => url.includes('/clusters/cluster-c/'))).toBe(false);
        // Let gcTime: 0 fire while the parent observes C but the gate has not
        // caught up to committed B. This is a real event-loop turn, not a retry.
        await act(async () => await new Promise(resolve => setTimeout(resolve, 0)));
        await act(async () => {
          gateDelay.blocked = false;
          gateDelay.resolve();
        });

        const pendingC = hook.mock.calls.find(([context]) => context.cluster === 'cluster-c')![0];
        if (outcome === 'supersede') {
          act(() => appHistory.push('/c/cluster-b/services'));
          await ready();
          expect(pendingC.signal?.aborted).toBe(true);
        } else if (outcome === 'cancel') {
          fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
          await ready();
          expect(pendingC.signal?.aborted).toBe(true);
        }
        await act(async () => opening.resolve());
        await ready();
        expect(getCluster()).toBe(
          outcome === 'complete' ? 'cluster-c' : outcome === 'supersede' ? 'cluster-b' : null
        );
        expect(hook.mock.calls.map(([context]) => context.cluster)).toEqual([
          'cluster-a',
          'cluster-b',
          'cluster-c',
        ]);
        expect(panelMounted).toHaveBeenCalledOnce();
        expect(sessionOpened).toHaveBeenCalledOnce();

        unlisten();
        // A committed cluster must still be evicted when it is actually left,
        // rather than being pinned for the rest of the router's lifetime.
        if (outcome === 'supersede') {
          act(() => appHistory.push('/'));
          await ready();
        }
        await act(async () => await new Promise(resolve => setTimeout(resolve, 0)));
        act(() => appHistory.push('/c/cluster-b/pods'));
        await ready();
        expect(hook.mock.calls.map(([context]) => context.cluster)).toEqual([
          'cluster-a',
          'cluster-b',
          'cluster-c',
          'cluster-b',
        ]);
      } finally {
        gateDelay.blocked = false;
        gateDelay.resolve();
        unlisten();
      }
    }
  );

  it.each(['browser', 'hash'])(
    'retains the %s cold-link gate and waits for configuration',
    async mode => {
      testRunner.mocked(isElectron).mockReturnValue(mode === 'hash');
      window.history.replaceState(
        {},
        '',
        mode === 'hash' ? '/#/c/cluster-a/pods' : '/c/cluster-a/pods'
      );
      store.dispatch(setConfig({ clusters: null, isDynamicClusterEnabled: true }));
      store.dispatch(setStatelessConfig({ statelessClusters: null }));
      const opening = deferred();
      hook.mockImplementationOnce(() => opening.promise);
      mount(mode === 'hash' ? createHashHistory() : createBrowserHistory());
      await screen.findByRole('dialog');
      expect(hook).not.toHaveBeenCalled();
      expect(panelMounted).not.toHaveBeenCalled();
      act(() => store.dispatch(setConfig({ clusters })));
      expect(hook).not.toHaveBeenCalled();
      act(() => store.dispatch(setStatelessConfig({ statelessClusters: {} })));
      await waitFor(() => expect(hook).toHaveBeenCalledOnce());
      expect(panelMounted).not.toHaveBeenCalled();
      await act(async () => opening.resolve());
      await ready();
      expect(hook).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])(
    'does not commit a stored destination before parsing succeeds, including retry cancellation (%s)',
    async cancel => {
      testRunner.stubGlobal('indexedDB', new IDBFactory());
      const storedKubeconfig = btoa(`apiVersion: v1
kind: Config
contexts:
- name: cluster-b
  context:
    cluster: cluster-b
    user: cluster-b
users:
- name: cluster-b
  user:
    token: token
`);
      await storeStatelessClusterKubeconfig(storedKubeconfig);
      testRunner.mocked(findKubeconfigByClusterName).mockResolvedValue(storedKubeconfig);
      window.history.replaceState({}, '', '/');
      store.dispatch(
        setConfig({
          clusters: { 'cluster-a': clusters['cluster-a'] },
          isDynamicClusterEnabled: true,
        })
      );
      store.dispatch(setStatelessConfig({ statelessClusters: null }));
      store.dispatch(setStatelessConfigError('stored configuration unavailable'));
      const parsing = deferred();
      let resolveParse!: (response: Response) => void;
      testRunner.mocked(fetch).mockImplementation(async url => {
        if (String(url).includes('/parseKubeConfig')) {
          return new Promise<Response>(resolve => {
            resolveParse = resolve;
            parsing.resolve();
          });
        }
        return new Response('{}');
      });
      mount();
      await ready();
      act(() => appHistory.push('/c/cluster-b/pods'));
      expect(
        await screen.findByRole('dialog', { name: 'Could not open cluster' })
      ).toHaveTextContent('stored configuration unavailable');
      expect(getCluster()).toBeNull();
      expect(hook).not.toHaveBeenCalled();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
        await parsing.promise;
      });
      if (cancel) {
        fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
        await ready();
      }
      await act(async () =>
        resolveParse(
          new Response(JSON.stringify({ clusters: [clusters['cluster-b']] }), { status: 200 })
        )
      );
      await ready();
      await waitFor(() => expect(store.getState().config.statelessConfigError).toBeNull());
      expect(getCluster()).toBe(cancel ? null : 'cluster-b');
      if (cancel) expect(hook).not.toHaveBeenCalled();
      else {
        expect(hook).toHaveBeenCalledOnce();
        expect(hook).toHaveBeenCalledWith(
          expect.objectContaining({ clusterConf: clusters['cluster-b'] })
        );
      }
    }
  );

  it('skips combined-cluster preparation, but re-prepares a subsequent single-cluster open', async () => {
    mount();
    await ready();
    act(() => appHistory.push('/c/cluster-a+cluster-b/pods'));
    await ready();
    expect(getSelectedClusters()).toEqual(['cluster-a', 'cluster-b']);
    expect(hook).toHaveBeenCalledOnce();
    await act(async () => await new Promise(resolve => setTimeout(resolve, 10)));
    const opening = deferred();
    hook.mockImplementationOnce(() => opening.promise);
    act(() => appHistory.replace('/c/cluster-a/pods'));
    await screen.findByRole('dialog');
    expect(getSelectedClusters()).toEqual(['cluster-a', 'cluster-b']);
    expect(panelMounted).toHaveBeenCalledOnce();
    await act(async () => opening.resolve());
    await ready();
    expect(getSelectedClusters()).toEqual(['cluster-a']);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(panelMounted).toHaveBeenCalledOnce();
  });

  it('aborts pending navigation on router unmount even when a hook ignores cancellation', async () => {
    const view = mount();
    await ready();
    hook.mockImplementationOnce(() => new Promise(() => {}));
    act(() => appHistory.push('/c/cluster-b/pods'));
    await screen.findByRole('dialog');
    const context = hook.mock.calls.at(-1)![0];
    view.unmount();
    await waitFor(() => expect(context.signal?.aborted).toBe(true));
    await waitFor(() =>
      expect(store.getState().clusterProvider.preparing['cluster-b']).toBeUndefined()
    );
  });
});
