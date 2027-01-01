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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCluster } from '../../lib/cluster';
import VPA from '../../lib/k8s/vpa';
import { TestContext } from '../../test';
import VpaList from './List';

const { mockListView } = vi.hoisted(() => ({ mockListView: vi.fn() }));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return <div data-testid="vpa-list" />;
  },
}));

// SectionBox needs the app theme, which is not relevant here.
vi.mock('../common/SectionBox', () => ({
  default: ({ children }: any) => <div>{children}</div>,
}));

function renderList(clusterParam: string) {
  // getCluster() reads window.location rather than the router, so keep them in sync.
  window.history.pushState({}, '', `/c/${clusterParam}`);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <TestContext urlPrefix="/c" routerMap={{ cluster: clusterParam }}>
        <VpaList />
      </TestContext>
    </QueryClientProvider>
  );
}

async function renderColumns() {
  renderList('cluster-b');
  await waitFor(() => expect(mockListView).toHaveBeenCalled());
  return mockListView.mock.calls[0][0].columns;
}

function vpa(name: string, target?: { cpu?: string; memory?: string }) {
  return { metadata: { name }, targetRecommendations: target ?? null };
}

function sortedNames(columns: any[], id: string, items: ReturnType<typeof vpa>[]) {
  const column = columns.find((c: any) => c?.id === id);
  return [...items].sort(column.sort).map(item => item.metadata.name);
}

describe('VpaList', () => {
  let clustersWithVpa: string[];

  beforeEach(() => {
    mockListView.mockReset();
    clustersWithVpa = ['cluster-b'];
    // Like the real isEnabled(), fall back to the cluster in the URL when none is passed.
    vi.spyOn(VPA, 'isEnabled').mockImplementation(async cluster =>
      clustersWithVpa.includes(cluster ?? getCluster() ?? '')
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.pushState({}, '', '/');
  });

  it('lists VPAs when only a later selected cluster has VPA installed', async () => {
    renderList('cluster-a+cluster-b');

    expect(await screen.findByTestId('vpa-list')).toBeInTheDocument();
    expect(screen.queryByText(/not enabled/)).not.toBeInTheDocument();
  });

  it('lists only from the clusters that have VPA installed', async () => {
    renderList('cluster-a+cluster-b');

    await screen.findByTestId('vpa-list');
    expect(mockListView.mock.calls.at(-1)![0].clusters).toEqual(['cluster-b']);
  });

  it('lists VPAs for a single cluster that has VPA installed', async () => {
    renderList('cluster-b');

    expect(await screen.findByTestId('vpa-list')).toBeInTheDocument();
  });

  it('shows the not enabled message when no selected cluster has VPA installed', async () => {
    clustersWithVpa = [];
    renderList('cluster-a+cluster-b');

    await waitFor(() => expect(screen.getByText(/not enabled/)).toBeInTheDocument());
    expect(screen.queryByTestId('vpa-list')).not.toBeInTheDocument();
  });

  it('shows progress and leaves out Create until every selected cluster has answered', async () => {
    let answerA: (served: boolean) => void = () => {};
    vi.spyOn(VPA, 'isEnabled').mockImplementation(cluster =>
      cluster === 'cluster-a'
        ? new Promise<boolean>(resolve => {
            answerA = resolve;
          })
        : Promise.resolve(true)
    );
    renderList('cluster-a+cluster-b');

    expect(await screen.findByTestId('vpa-list')).toBeInTheDocument();
    expect(screen.getByTestId('vpa-checking-clusters')).toBeInTheDocument();
    // An empty list of side actions leaves out the Create button.
    expect(mockListView.mock.calls.at(-1)![0].headerProps).toEqual({ titleSideActions: [] });

    act(() => answerA(true));

    await waitFor(() =>
      expect(screen.queryByTestId('vpa-checking-clusters')).not.toBeInTheDocument()
    );
    const props = mockListView.mock.calls.at(-1)![0];
    expect(props.headerProps).toBeUndefined();
    expect(props.clusters).toEqual(['cluster-a', 'cluster-b']);
  });

  it('sorts the CPU column by the recommended amount, not as text', async () => {
    const columns = await renderColumns();
    const items = [
      vpa('one-core', { cpu: '1' }),
      vpa('small', { cpu: '25m' }),
      vpa('big', { cpu: '1500m' }),
      vpa('mid', { cpu: '587m' }),
    ];

    expect(sortedNames(columns, 'cpu', items)).toEqual(['small', 'mid', 'one-core', 'big']);
  });

  it('sorts the Memory column by size in bytes, not as text', async () => {
    const columns = await renderColumns();
    // 262144k is 262,144,000 bytes, 1Gi is 1,073,741,824 bytes
    const items = [
      vpa('gi', { memory: '1Gi' }),
      vpa('k', { memory: '262144k' }),
      vpa('mi', { memory: '100Mi' }),
    ];

    expect(sortedNames(columns, 'memory', items)).toEqual(['mi', 'k', 'gi']);
  });

  it('puts VPAs without a recommendation first', async () => {
    const columns = await renderColumns();
    const items = [vpa('recommended', { cpu: '25m', memory: '100Mi' }), vpa('pending')];

    expect(sortedNames(columns, 'cpu', items)).toEqual(['pending', 'recommended']);
    expect(sortedNames(columns, 'memory', items)).toEqual(['pending', 'recommended']);
  });
});
