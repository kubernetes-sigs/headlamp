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

import '../../../lib/router/index';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createBrowserHistory } from 'history';
import { Provider } from 'react-redux';
import { Route } from 'react-router-dom';
import { createMuiTheme } from '../../../lib/themes';
import {
  registerClusterPreOpenHook,
  resetClusterPreOpenHooksForTests,
} from '../../../plugin/clusterPreOpen';
import { pluginsLoaded } from '../../../plugin/pluginsSlice';
import { clusterPreOpenHooksChanged } from '../../../redux/clusterProviderSlice';
import { setConfig } from '../../../redux/configSlice';
import store from '../../../redux/stores/store';
import ClusterRouter from '../ClusterRouter';
import Home from './index';

rstest.mock('../../../helpers/isElectron', () => ({ isElectron: testRunner.fn(() => false) }));
rstest.mock('./RecentClusters', () => ({ default: () => null }));
rstest.mock('../../project/ProjectList', () => ({ default: () => null }));

const clusterA = { name: 'cluster-a', auth_type: '' };
const clusterB = { name: 'cluster-b', auth_type: '' };

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function paths(requests: string[], cluster: string) {
  return requests.filter(url =>
    new URL(url, window.location.origin).pathname.includes(`/clusters/${cluster}/`)
  );
}

function clusterPaths(requests: string[], cluster: string) {
  return paths(requests, cluster).map(url => new URL(url, window.location.origin).pathname);
}

describe('Home destination polling', () => {
  let client: QueryClient;
  let requests: string[];
  let previousPath: string;

  beforeEach(() => {
    previousPath = window.location.pathname + window.location.search + window.location.hash;
    window.history.replaceState({}, '', '/');
    localStorage.clear();
    sessionStorage.clear();
    resetClusterPreOpenHooksForTests();
    store.dispatch(
      setConfig({
        clusters: { 'cluster-a': clusterA, 'cluster-b': clusterB },
        clusterSources: [],
        isDynamicClusterEnabled: false,
      })
    );
    store.dispatch(pluginsLoaded());
    requests = [];
    testRunner.stubGlobal(
      'fetch',
      testRunner.fn(async (url: string) => {
        requests.push(String(url));
        return new Response(String(url).includes('/events') ? '{"items":[]}' : '{}', {
          status: 200,
        });
      })
    );
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    cleanup();
    await client.cancelQueries();
    client.clear();
    resetClusterPreOpenHooksForTests();
    testRunner.unstubAllGlobals();
    window.history.replaceState({}, '', previousPath);
  });

  function mount(homeOnA = false) {
    return render(
      <Provider store={store}>
        <QueryClientProvider client={client}>
          <ThemeProvider theme={createMuiTheme({ base: 'light', name: 'light' })}>
            <ClusterRouter history={createBrowserHistory()}>
              <Route exact path={homeOnA ? ['/', '/c/cluster-a/pods'] : '/'}>
                <Home />
              </Route>
              <Route path="/c/:cluster">
                <div data-testid="destination" />
              </Route>
            </ClusterRouter>
          </ThemeProvider>
        </QueryClientProvider>
      </Provider>
    );
  }

  function pauseB() {
    const gate = deferred();
    const hook = testRunner.fn(async ({ cluster }: { cluster: string }) =>
      cluster === 'cluster-b' ? gate.promise : undefined
    );
    registerClusterPreOpenHook(hook);
    store.dispatch(clusterPreOpenHooksChanged());
    return { ...gate, hook };
  }

  it.each(['cancel', 'reject'])(
    'does not start B polling or remember B after an unconnected link is abandoned (%s)',
    async outcome => {
      const gate = pauseB();
      mount();
      fireEvent.click(await screen.findByRole('link', { name: 'cluster-b' }));
      expect(await screen.findByRole('dialog')).toHaveTextContent('cluster-b');
      expect(localStorage.getItem('recent_clusters')).toBeNull();
      expect(sessionStorage.getItem('session_connected_clusters')).toBeNull();
      if (outcome === 'reject') {
        await act(async () => gate.reject(new Error('cannot open B')));
        expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(window.location.pathname).toBe('/');
      expect(localStorage.getItem('recent_clusters')).toBeNull();
      expect(sessionStorage.getItem('session_connected_clusters')).toBeNull();
      expect(paths(requests, 'cluster-b')).toEqual([]);
      if (outcome === 'cancel') await act(async () => gate.resolve());
      await act(async () => await new Promise(resolve => setTimeout(resolve, 30)));
      expect(paths(requests, 'cluster-b')).toEqual([]);
      expect(screen.getAllByRole('button', { name: 'Connect' })).toHaveLength(2);
    }
  );

  it('preserves an explicit Connect when a subsequent open is cancelled', async () => {
    const gate = pauseB();
    mount();
    const link = await screen.findByRole('link', { name: 'cluster-b' });
    const row = link.closest('tr')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Connect' }));
    await waitFor(() =>
      expect(clusterPaths(requests, 'cluster-b')).toEqual(
        expect.arrayContaining(['/clusters/cluster-b/version', '/clusters/cluster-b/api/v1/events'])
      )
    );
    fireEvent.click(link);
    await screen.findByRole('dialog');
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .find({ queryKey: ['clusterVersion', 'cluster-b'] })
          ?.getObserversCount()
      ).toBeGreaterThan(0)
    );
    fireEvent.click(screen.getByRole('link', { name: 'Back to clusters' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(
      client
        .getQueryCache()
        .find({ queryKey: ['clusterVersion', 'cluster-b'] })
        ?.getObserversCount()
    ).toBeGreaterThan(0);
    expect(sessionStorage.getItem('session_connected_clusters')).toContain('cluster-b');
    await act(async () => gate.resolve());
  });

  it('commits an implicit connection only after a successful open', async () => {
    const gate = pauseB();
    mount();
    fireEvent.click(await screen.findByRole('link', { name: 'cluster-b' }));
    await screen.findByRole('dialog');
    expect(localStorage.getItem('recent_clusters')).toBeNull();
    expect(sessionStorage.getItem('session_connected_clusters')).toBeNull();
    await act(async () => gate.resolve());
    await waitFor(() => expect(screen.getByTestId('destination')).toBeInTheDocument());
    expect(localStorage.getItem('recent_clusters')).toContain('cluster-b');
    expect(sessionStorage.getItem('session_connected_clusters')).toContain('cluster-b');
  });

  it('defers table-link version and event requests until B finishes preparation', async () => {
    const gate = pauseB();
    mount();
    fireEvent.click(await screen.findByRole('link', { name: 'cluster-b' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('cluster-b');
    await act(async () => await new Promise(resolve => setTimeout(resolve, 30)));
    expect(paths(requests, 'cluster-b')).toEqual([]);
    expect(screen.queryByTestId('destination')).not.toBeInTheDocument();

    await act(async () => gate.resolve());
    await waitFor(() => expect(screen.getByTestId('destination')).toBeInTheDocument());
    expect(gate.hook).toHaveBeenCalledOnce();
  });

  it('defers single-cluster auto-redirect polling when B is recent', async () => {
    store.dispatch(setConfig({ clusters: { 'cluster-b': clusterB } }));
    localStorage.setItem('recent_clusters', JSON.stringify(['cluster-b']));
    const gate = pauseB();
    mount();
    expect(await screen.findByRole('dialog')).toHaveTextContent('cluster-b');
    await act(async () => await new Promise(resolve => setTimeout(resolve, 30)));
    expect(paths(requests, 'cluster-b')).toEqual([]);
    expect(window.location.pathname).toBe('/');

    await act(async () => gate.resolve());
    await waitFor(() => expect(window.location.pathname).toBe('/c/cluster-b/'));
    expect(gate.hook).toHaveBeenCalledOnce();
  });

  it('keeps the already-open cluster polling while B is pending', async () => {
    window.history.replaceState({}, '', '/c/cluster-a/pods');
    localStorage.setItem('recent_clusters', JSON.stringify(['cluster-a']));
    const gate = pauseB();
    mount(true);
    await waitFor(() =>
      expect(clusterPaths(requests, 'cluster-a')).toEqual(
        expect.arrayContaining(['/clusters/cluster-a/version', '/clusters/cluster-a/api/v1/events'])
      )
    );
    requests.length = 0;

    fireEvent.click(await screen.findByRole('link', { name: 'cluster-b' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('cluster-b');
    await act(async () => {
      await client.refetchQueries({ queryKey: ['clusterVersion', 'cluster-a'] });
    });
    expect(paths(requests, 'cluster-b')).toEqual([]);
    expect(clusterPaths(requests, 'cluster-a')).toContain('/clusters/cluster-a/version');
    expect(window.location.pathname).toBe('/c/cluster-a/pods');
    await act(async () => gate.resolve());
    await waitFor(() => expect(window.location.pathname).toBe('/c/cluster-b/'));
  });

  it('starts version and event requests only for a recent cluster when navigation is not pending', async () => {
    localStorage.setItem('recent_clusters', JSON.stringify(['cluster-a']));
    mount();
    await waitFor(() =>
      expect(clusterPaths(requests, 'cluster-a')).toEqual(
        expect.arrayContaining(['/clusters/cluster-a/version', '/clusters/cluster-a/api/v1/events'])
      )
    );
    expect(paths(requests, 'cluster-b')).toEqual([]);
  });
});
