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

import { act, renderHook, waitFor } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import { clusterRequest } from './api/v1/clusterRequests';
import { ApiError } from './api/v2/ApiError';
import { clusterFetch } from './api/v2/fetch';
import Node from './node';
import { NODE_POOL_LABEL_KEYS } from './nodeConstants';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

vi.mock('./api/v2/fetch', async importOriginal => ({
  ...(await importOriginal<typeof import('./api/v2/fetch')>()),
  clusterFetch: vi.fn(),
}));

vi.mock('./api/v1/clusterRequests', async importOriginal => ({
  ...(await importOriginal<typeof import('./api/v1/clusterRequests')>()),
  clusterRequest: vi.fn(),
}));

function makeNode(labels?: Record<string, string>) {
  return new Node({
    apiVersion: 'v1',
    kind: 'Node',
    metadata: {
      name: 'test-node',
      resourceVersion: '1',
      ...(labels ? { labels } : {}),
    },
    spec: {},
    status: {},
  } as any);
}

describe('Node.getNodePool', () => {
  const poolNames: Record<(typeof NODE_POOL_LABEL_KEYS)[number], string> = {
    'cloud.google.com/gke-nodepool': 'gke-pool',
    'kubernetes.azure.com/agentpool': 'aks-pool',
    'eks.amazonaws.com/nodegroup': 'eks-managed-group',
    'kops.k8s.io/instancegroup': 'kops-group',
    'cluster.x-k8s.io/deployment-name': 'capi-deployment',
    'karpenter.sh/nodepool': 'karpenter-pool',
  };

  it.each(NODE_POOL_LABEL_KEYS)('reads the pool name from %s', key => {
    expect(makeNode({ [key]: poolNames[key] }).getNodePool()).toBe(poolNames[key]);
  });

  it('returns the karpenter pool for an EKS auto mode node', () => {
    const node = makeNode({
      'karpenter.sh/nodepool': 'general-purpose',
      'node.kubernetes.io/instance-type': 'c6g.large',
    });

    expect(node.getNodePool()).toBe('general-purpose');
  });

  it('returns an empty string when no pool label is present', () => {
    expect(makeNode({ 'node.kubernetes.io/instance-type': 'm5.large' }).getNodePool()).toBe('');
  });

  it('returns an empty string when the node has no labels', () => {
    expect(makeNode().getNodePool()).toBe('');
  });

  it('prefers the provider label when a node also carries a karpenter label', () => {
    const node = makeNode({
      'eks.amazonaws.com/nodegroup': 'managed-group',
      'karpenter.sh/nodepool': 'karpenter-pool',
    });

    expect(node.getNodePool()).toBe('managed-group');
  });
});

describe('Node stats hooks', () => {
  const wrapper = ({ children }: { children: ReactNode }) =>
    React.createElement(MemoryRouter, null, children);

  beforeEach(() => {
    // The stats are polled every 10 seconds with setInterval.
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(clusterFetch).mockReset();
    vi.mocked(clusterRequest).mockReset();
  });

  function statsFor(usedBytes: number) {
    return { node: { fs: { usedBytes, capacityBytes: 100, availableBytes: 100 - usedBytes } } };
  }

  function jsonResponse(body: unknown) {
    return { json: async () => body } as Response;
  }

  function requestedNodes() {
    return vi.mocked(clusterFetch).mock.calls.map(([url]) => url);
  }

  it('useNodeSummaryStats follows the node when it changes', async () => {
    vi.mocked(clusterFetch).mockImplementation(async url => {
      const used = String(url).includes('node-a') ? 10 : 20;
      return jsonResponse(statsFor(used));
    });

    const { result, rerender } = renderHook(
      ({ name }: { name: string }) => Node.useNodeSummaryStats(name, 'my-cluster'),
      { wrapper, initialProps: { name: 'node-a' } }
    );

    await waitFor(() => expect(result.current[0]).toEqual(statsFor(10)));

    rerender({ name: 'node-b' });
    await waitFor(() => expect(result.current[0]).toEqual(statsFor(20)));
    expect(requestedNodes()).toEqual([
      '/api/v1/nodes/node-a/proxy/stats/summary',
      '/api/v1/nodes/node-b/proxy/stats/summary',
    ]);

    // Only the open node keeps being polled.
    vi.mocked(clusterFetch).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(requestedNodes()).toEqual(['/api/v1/nodes/node-b/proxy/stats/summary']);
  });

  it('useNodeSummaryStats never shows the previous node after switching', async () => {
    const pending: Record<string, ((response: Response) => void)[]> = {};
    vi.mocked(clusterFetch).mockImplementation(
      url =>
        new Promise<Response>(resolve => {
          (pending[String(url)] ??= []).push(resolve);
        })
    );
    const nodeA = '/api/v1/nodes/node-a/proxy/stats/summary';
    const nodeB = '/api/v1/nodes/node-b/proxy/stats/summary';

    const { result, rerender } = renderHook(
      ({ name }: { name: string }) => Node.useNodeSummaryStats(name, 'my-cluster'),
      { wrapper, initialProps: { name: 'node-a' } }
    );

    await act(async () => {
      pending[nodeA].shift()!(jsonResponse(statsFor(10)));
    });
    expect(result.current[0]).toEqual(statsFor(10));

    // The next poll of node-a is still in flight when the drawer switches to node-b.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10000);
    });
    expect(pending[nodeA]).toHaveLength(1);
    rerender({ name: 'node-b' });
    expect(result.current).toEqual([null, null]);

    await act(async () => {
      pending[nodeB].shift()!(jsonResponse(statsFor(20)));
    });
    expect(result.current[0]).toEqual(statsFor(20));

    // node-a's late response must not replace node-b's stats.
    await act(async () => {
      pending[nodeA].shift()!(jsonResponse(statsFor(10)));
    });
    expect(result.current).toEqual([statsFor(20), null]);
  });

  it('useMetrics follows the cluster when it changes', async () => {
    vi.mocked(clusterRequest).mockImplementation(async (_url, params) => ({
      items: [{ metadata: { name: `node-of-${params?.cluster}` } }],
    }));

    const { result, rerender } = renderHook(
      ({ cluster }: { cluster: string }) => Node.useMetrics(cluster),
      { wrapper, initialProps: { cluster: 'cluster-a' } }
    );

    await waitFor(() =>
      expect(result.current[0]).toEqual([{ metadata: { name: 'node-of-cluster-a' } }])
    );

    rerender({ cluster: 'cluster-b' });
    await waitFor(() =>
      expect(result.current[0]).toEqual([{ metadata: { name: 'node-of-cluster-b' } }])
    );
    expect(vi.mocked(clusterRequest).mock.calls.map(([, params]) => params?.cluster)).toEqual([
      'cluster-a',
      'cluster-b',
    ]);
  });

  describe('useMetrics with several clusters selected', () => {
    const path = '/c/cluster-a+cluster-b/nodes';
    const selectedClusters = ({ children }: { children: ReactNode }) =>
      React.createElement(MemoryRouter, { initialEntries: [path] }, children);

    // getCluster() reads the browser location, not the router.
    beforeEach(() => window.history.pushState({}, '', path));
    afterEach(() => window.history.pushState({}, '', '/'));

    it('returns the metrics of every selected cluster', async () => {
      vi.mocked(clusterRequest).mockImplementation(async (_url, params) => ({
        items: [{ metadata: { name: `node-of-${params?.cluster}` } }],
      }));

      const { result } = renderHook(() => Node.useMetrics(), { wrapper: selectedClusters });

      await waitFor(() =>
        expect(result.current).toEqual([
          [
            { metadata: { name: 'node-of-cluster-a' }, cluster: 'cluster-a' },
            { metadata: { name: 'node-of-cluster-b' }, cluster: 'cluster-b' },
          ],
          null,
        ])
      );
    });

    it('keeps the metrics of the other clusters when one of them fails', async () => {
      vi.mocked(clusterRequest).mockImplementation(async (_url, params) => {
        if (params?.cluster === 'cluster-a') {
          throw new ApiError('Not found', { status: 404 });
        }
        return { items: [{ metadata: { name: 'node-1' } }] };
      });

      const { result } = renderHook(() => Node.useMetrics(), { wrapper: selectedClusters });

      await waitFor(() =>
        expect(result.current).toEqual([
          [{ metadata: { name: 'node-1' }, cluster: 'cluster-b' }],
          null,
        ])
      );
    });

    it('returns an error only once every cluster has failed', async () => {
      let failClusterB!: (error: ApiError) => void;
      const error = new ApiError('Not found', { status: 404 });
      vi.mocked(clusterRequest).mockImplementation((_url, params) =>
        params?.cluster === 'cluster-a'
          ? Promise.reject(error)
          : new Promise((_resolve, reject) => {
              failClusterB = reject;
            })
      );

      const { result } = renderHook(() => Node.useMetrics(), { wrapper: selectedClusters });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current).toEqual([null, null]);

      await act(async () => failClusterB(new ApiError('Not found', { status: 404 })));
      expect(result.current).toEqual([null, error]);
    });

    it('stops polling every cluster on unmount', async () => {
      vi.mocked(clusterRequest).mockResolvedValue({ items: [] });
      const { result, unmount } = renderHook(() => Node.useMetrics(), {
        wrapper: selectedClusters,
      });
      await waitFor(() => expect(result.current[0]).toEqual([]));
      expect(clusterRequest).toHaveBeenCalledTimes(2);

      unmount();
      await vi.advanceTimersByTimeAsync(20000);
      expect(clusterRequest).toHaveBeenCalledTimes(2);
    });
  });
});

describe('Node.getRoles', () => {
  it('has no roles without labels', () => {
    expect(makeNode().getRoles()).toEqual([]);
    expect(makeNode({ 'kubernetes.io/os': 'linux' }).getRoles()).toEqual([]);
  });

  it('reads the role from the node-role.kubernetes.io/<role> label name', () => {
    expect(
      makeNode({
        'node-role.kubernetes.io/worker': '',
        'node-role.kubernetes.io/control-plane': '',
      }).getRoles()
    ).toEqual(['control-plane', 'worker']);
  });

  it('reads the role from the value of the kubernetes.io/role label', () => {
    expect(makeNode({ 'kubernetes.io/role': 'node' }).getRoles()).toEqual(['node']);
  });

  it('lists a role once when both labels name it', () => {
    expect(
      makeNode({
        'kubernetes.io/role': 'master',
        'node-role.kubernetes.io/master': '',
      }).getRoles()
    ).toEqual(['master']);
  });

  it('ignores empty role names', () => {
    expect(
      makeNode({ 'kubernetes.io/role': '', 'node-role.kubernetes.io/': '' }).getRoles()
    ).toEqual([]);
  });
});
