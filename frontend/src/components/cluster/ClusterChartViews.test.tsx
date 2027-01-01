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

import { configureStore, createAction } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { storeClusterSettings } from '../../helpers/clusterSettings';
import Node from '../../lib/k8s/node';
import Pod from '../../lib/k8s/pod';
import {
  completeClusterConnectionPreparation,
  getCompletedClusterConnection,
  rememberAcceptedStoredKubeconfigs,
  resetPreparedClusterConnections,
} from '../../lib/preparedClusterConnection';
import ClusterChartViews from './ClusterChartViews';

vi.mock('../../lib/k8s', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/k8s')>()),
  useClustersConf: () => ({ alpha: {}, beta: {} }),
}));
vi.mock('./Charts', () => ({
  CpuCircularChart: () => <span>CPU chart</span>,
  MemoryCircularChart: () => null,
  NodesStatusCircleChart: () => null,
  PodsStatusCircleChart: () => null,
}));

const preOpen = vi.hoisted(() => vi.fn());
vi.mock('../App/useClusterPreOpen', () => ({ useClusterPreOpen: preOpen }));
const namespaceList = vi.hoisted(() => vi.fn());
vi.mock('../../lib/k8s/namespace', () => ({ default: { useList: namespaceList } }));

const storageKey = 'headlamp.cluster-chart-views.v1';
const replaceConfig = createAction<number>('test/replaceConfig');

function renderInCluster(cluster: string, stored = false) {
  const initialConfig = {
    statelessClusters: stored ? { alpha: {} } : {},
    statelessConfigRevision: 1,
  };
  const store = configureStore({
    reducer: {
      config: (state = initialConfig, action) =>
        replaceConfig.match(action) ? { ...state, statelessConfigRevision: action.payload } : state,
    },
  });
  const result = render(
    <QueryClientProvider client={new QueryClient()}>
      <Provider store={store}>
        <MemoryRouter initialEntries={[`/c/${cluster}/views`]}>
          <ClusterChartViews />
        </MemoryRouter>
      </Provider>
    </QueryClientProvider>
  );
  return { ...result, store };
}

function mockChartRequests() {
  const list = Object.assign([null, null] as [null, null], { isSuccess: false });
  return {
    pods: vi
      .spyOn(Pod, 'useList')
      .mockReturnValue(list as unknown as ReturnType<typeof Pod.useList>),
    nodes: vi
      .spyOn(Node, 'useList')
      .mockReturnValue(list as unknown as ReturnType<typeof Node.useList>),
    metrics: vi.spyOn(Node, 'useMetrics').mockReturnValue([null, null]),
  };
}

describe('ClusterChartViews', () => {
  beforeEach(() => {
    preOpen.mockReturnValue({ enabled: false });
    namespaceList.mockReset().mockReturnValue({ items: null });
  });

  afterEach(() => {
    localStorage.clear();
    resetPreparedClusterConnections();
    vi.restoreAllMocks();
  });

  it('saves the source cluster and loads only its chart data from a different active cluster', async () => {
    const { pods, nodes, metrics } = mockChartRequests();
    const original = renderInCluster('alpha');
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'Workload charts' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(JSON.parse(localStorage.getItem(storageKey)!)).toEqual([
      { name: 'Workload charts', cluster: 'alpha' },
    ]);
    original.unmount();
    pods.mockClear();
    nodes.mockClear();
    metrics.mockClear();

    renderInCluster('beta');
    expect(
      await screen.findByRole('heading', { name: 'Workload charts · alpha', level: 2 })
    ).toBeVisible();
    expect(screen.getByText('CPU chart')).toBeVisible();
    expect(pods).toHaveBeenCalledWith({ cluster: 'alpha', refetchInterval: 60_000 });
    expect(nodes).toHaveBeenCalledWith({ cluster: 'alpha', refetchInterval: 60_000 });
    expect(metrics).toHaveBeenCalledWith('alpha');
  });

  it('publishes the accepted stored connection before mounting charts and after a replacement', () => {
    const { pods } = mockChartRequests();
    const first = btoa('contexts: [{name: alpha, context: {cluster: first}}]');
    const replacement = btoa('contexts: [{name: alpha, context: {cluster: replacement}}]');
    const connections: (string | null | undefined)[] = [];
    pods.mockImplementation(() => {
      connections.push(getCompletedClusterConnection('alpha')?.kubeconfig);
      return Object.assign([null, null] as [null, null], {
        isSuccess: false,
      }) as unknown as ReturnType<typeof Pod.useList>;
    });
    completeClusterConnectionPreparation('alpha', { stored: true, kubeconfig: 'obsolete' });
    rememberAcceptedStoredKubeconfigs(1, [first]);
    localStorage.setItem(storageKey, JSON.stringify([{ name: 'Workloads', cluster: 'alpha' }]));

    const { store } = renderInCluster('beta', true);
    expect(connections).toContain(first);
    expect(connections.every(connection => connection === first)).toBe(true);

    connections.length = 0;
    rememberAcceptedStoredKubeconfigs(2, [replacement]);
    act(() => store.dispatch(replaceConfig(2)));
    expect(connections).toContain(replacement);
    expect(connections.every(connection => connection === replacement)).toBe(true);
  });

  it('resolves the saved cluster namespace selector before requesting pods', async () => {
    const { pods } = mockChartRequests();
    storeClusterSettings('alpha', { allowedNamespacesSelector: 'team=charts' });
    localStorage.setItem(storageKey, JSON.stringify([{ name: 'Workloads', cluster: 'alpha' }]));

    renderInCluster('beta');

    expect(namespaceList).toHaveBeenCalledWith({
      clusters: ['alpha'],
      labelSelector: 'team=charts',
    });
    expect(pods).not.toHaveBeenCalled();

    namespaceList.mockReturnValue({ items: [{ metadata: { name: 'charts' } }], dataUpdatedAt: 1 });
    act(() => storeClusterSettings('alpha', { allowedNamespacesSelector: 'team=charts-updated' }));
    expect(await screen.findByText('CPU chart')).toBeVisible();
    expect(pods).toHaveBeenCalledWith({ cluster: 'alpha', refetchInterval: 60_000 });
  });

  it('does not fall back to querying the active cluster when a saved cluster is unavailable', async () => {
    const { pods, nodes, metrics } = mockChartRequests();
    localStorage.setItem(storageKey, JSON.stringify([{ name: 'Archived', cluster: 'removed' }]));
    renderInCluster('beta');

    expect(await screen.findByText('No clusters found')).toBeVisible();
    expect(pods).not.toHaveBeenCalled();
    expect(nodes).not.toHaveBeenCalled();
    expect(metrics).not.toHaveBeenCalled();
  });
  it('waits for the saved cluster to prepare before requesting chart data', async () => {
    const { pods, nodes, metrics } = mockChartRequests();
    preOpen.mockReturnValue({ enabled: true, isSuccess: false, message: 'Connecting to alpha' });
    localStorage.setItem(storageKey, JSON.stringify([{ name: 'Workloads', cluster: 'alpha' }]));
    renderInCluster('beta');

    expect(await screen.findByTitle('Connecting to alpha')).toBeInTheDocument();
    expect(preOpen).toHaveBeenCalledWith(['alpha']);
    expect(pods).not.toHaveBeenCalled();
    expect(nodes).not.toHaveBeenCalled();
    expect(metrics).not.toHaveBeenCalled();
  });
});
