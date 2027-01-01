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
import { act, render, screen } from '@testing-library/react';
import { createMemoryHistory, MemoryHistory } from 'history';
import React from 'react';
import { Provider } from 'react-redux';
import { Route, Router } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest';

vi.mock('../../../helpers/isElectron', () => ({
  isElectron: vi.fn(() => false),
}));

vi.mock('../../../lib/router/createRouteURL', () => ({
  createRouteURL: vi.fn(
    (name: string, params?: { cluster?: string; clusterPathParam?: string }) => {
      const cluster = params?.clusterPathParam ?? params?.cluster;
      return name === 'login' ? `/c/${cluster}/login` : `/c/${cluster}`;
    }
  ),
}));

vi.mock('../../../lib/k8s', () => ({
  useClustersConf: vi.fn(() => ({})),
  useClustersVersion: vi.fn(() => [{}, {}]),
}));

vi.mock('../../../lib/k8s/event', () => ({
  default: class Event {},
  useEventWarningList: vi.fn(() => ({})),
}));

vi.mock('./ClusterTable', () => ({ default: () => <div data-testid="cluster-table" /> }));
vi.mock('./RecentClusters', () => ({ default: () => null }));
vi.mock('../../project/ProjectList', () => ({ default: () => null }));
vi.mock('../../common/SectionBox', () => ({
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));

import { isElectron } from '../../../helpers/isElectron';
import { useClustersConf } from '../../../lib/k8s';
import { ClusterNavigationPendingContext } from '../ClusterRouter';
import Home from './index';

/**
 * Mirrors Headlamp's PreviousRouteProvider: subscribes to history changes and
 * triggers React state updates when navigation happens. If Home calls
 * history.push() synchronously during render, React logs an update-during-render
 * warning on this listener and on Router.
 */
function HistorySubscriber({ history }: { history: MemoryHistory }) {
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    return history.listen(() => setTick(t => t + 1));
  }, [history]);
  return null;
}

function renderHomeWithHistory(
  initialEntry: string,
  clusterSources: Array<{ id: string; label: string; configured: boolean }> = []
) {
  const history = createMemoryHistory({ initialEntries: [initialEntry] });
  const store = configureStore({
    reducer: {
      config: () => ({ clusterSources }),
    },
  });

  const view = render(
    <Provider store={store}>
      <Router history={history}>
        <HistorySubscriber history={history} />
        <Route path="/" exact component={Home} />
        <Route path="/c/:cluster" exact render={() => <div>Cluster View</div>} />
        <Route path="/c/:cluster/pods" exact render={() => <div>Pods View</div>} />
        <Route path="/c/:cluster/login" exact render={() => <div>Login View</div>} />
      </Router>
    </Provider>
  );

  return { history, store, view };
}

describe('Home single-cluster redirect', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    (isElectron as Mock).mockReturnValue(false);
    (useClustersConf as Mock).mockReturnValue({
      minikube: { name: 'minikube' },
    });
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('replaces "/" with the single cluster route after mount without React warnings', () => {
    const { history } = renderHomeWithHistory('/c/minikube/pods');

    act(() => {
      history.push('/');
    });

    expect(history.location.pathname).toBe('/c/minikube');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(history.action).toBe('REPLACE');
    expect(history.entries.map(e => e.pathname)).toEqual(['/c/minikube/pods', '/c/minikube']);
  });

  it('replaces "/?logout=true" with the login route after mount without React warnings', () => {
    const { history } = renderHomeWithHistory('/c/minikube/pods');

    act(() => {
      history.push('/?logout=true');
    });

    expect(history.location.pathname).toBe('/c/minikube/login');
    expect(history.location.search).toBe('?logout=true');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(history.action).toBe('REPLACE');
    expect(history.entries.map(e => `${e.pathname}${e.search}`)).toEqual([
      '/c/minikube/pods',
      '/c/minikube/login?logout=true',
    ]);
  });

  it('redirects cleanly when clusters transition from null to a single cluster', () => {
    (useClustersConf as Mock).mockReturnValue(null);
    const { history, store, view } = renderHomeWithHistory('/');
    expect(history.location.pathname).toBe('/');

    (useClustersConf as Mock).mockReturnValue({
      minikube: { name: 'minikube' },
    });

    view.rerender(
      <Provider store={store}>
        <Router history={history}>
          <HistorySubscriber history={history} />
          <Route path="/" exact component={Home} />
          <Route path="/c/:cluster" exact render={() => <div>Cluster View</div>} />
          <Route path="/c/:cluster/pods" exact render={() => <div>Pods View</div>} />
          <Route path="/c/:cluster/login" exact render={() => <div>Login View</div>} />
        </Router>
      </Provider>
    );

    expect(history.location.pathname).toBe('/c/minikube');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(history.action).toBe('REPLACE');
  });

  it('does not redirect when running in Electron', () => {
    (isElectron as Mock).mockReturnValue(true);
    const { history } = renderHomeWithHistory('/');

    expect(history.location.pathname).toBe('/');
    expect(screen.getByTestId('cluster-table')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('does not redirect while cluster navigation is pending', () => {
    const history = createMemoryHistory({ initialEntries: ['/'] });
    const store = configureStore({
      reducer: {
        config: () => ({ clusterSources: [] }),
      },
    });

    render(
      <Provider store={store}>
        <ClusterNavigationPendingContext.Provider value>
          <Router history={history}>
            <HistorySubscriber history={history} />
            <Route path="/" exact component={Home} />
            <Route path="/c/:cluster" exact render={() => <div>Cluster View</div>} />
          </Router>
        </ClusterNavigationPendingContext.Provider>
      </Provider>
    );

    expect(history.location.pathname).toBe('/');
    expect(screen.getByTestId('cluster-table')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('does not redirect when showClusterChooser is set in location state', () => {
    const { history } = renderHomeWithHistory('/c/minikube/pods');

    act(() => {
      history.push('/', { showClusterChooser: true });
    });

    expect(history.location.pathname).toBe('/');
    expect(screen.getByTestId('cluster-table')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('does not redirect when navigating from the auth chooser', () => {
    const { history } = renderHomeWithHistory('/c/minikube/login');

    act(() => {
      history.push('/', { fromAuthChooser: true });
    });

    expect(history.location.pathname).toBe('/');
    expect(screen.getByTestId('cluster-table')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('does not redirect when cluster sources are configured', () => {
    const { history } = renderHomeWithHistory('/', [
      { id: 'kubeconfig', label: 'Kubeconfig', configured: true },
    ]);

    expect(history.location.pathname).toBe('/');
    expect(screen.getByTestId('cluster-table')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('does not redirect when multiple clusters are configured', () => {
    (useClustersConf as Mock).mockReturnValue({
      minikube: { name: 'minikube' },
      kind: { name: 'kind' },
    });
    const { history } = renderHomeWithHistory('/');

    expect(history.location.pathname).toBe('/');
    expect(screen.getByTestId('cluster-table')).toBeTruthy();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('stays on "/" without crashing while clusters are still loading (null)', () => {
    (useClustersConf as Mock).mockReturnValue(null);
    const { history } = renderHomeWithHistory('/');

    expect(history.location.pathname).toBe('/');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });
});
