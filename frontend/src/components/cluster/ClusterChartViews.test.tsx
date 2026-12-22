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

import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Node from '../../lib/k8s/node';
import Pod from '../../lib/k8s/pod';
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

const storageKey = 'headlamp.cluster-chart-views.v1';

function renderInCluster(cluster: string) {
  return render(
    <MemoryRouter initialEntries={[`/c/${cluster}/views`]}>
      <ClusterChartViews />
    </MemoryRouter>
  );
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
  afterEach(() => {
    localStorage.removeItem(storageKey);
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
    expect(pods).toHaveBeenCalledExactlyOnceWith({ cluster: 'alpha', refetchInterval: 60_000 });
    expect(nodes).toHaveBeenCalledExactlyOnceWith({ cluster: 'alpha', refetchInterval: 60_000 });
    expect(metrics).toHaveBeenCalledExactlyOnceWith('alpha');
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
});
