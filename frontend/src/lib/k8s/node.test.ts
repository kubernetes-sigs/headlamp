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
import { clusterFetch } from './api/v2/fetch';
import Node, { KubeNode, KubeNodeStatus } from './node';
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

describe('Node.getNodePool', () => {
  function makePoolNode(labels?: Record<string, string>) {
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

  const poolNames: Record<(typeof NODE_POOL_LABEL_KEYS)[number], string> = {
    'cloud.google.com/gke-nodepool': 'gke-pool',
    'kubernetes.azure.com/agentpool': 'aks-pool',
    'eks.amazonaws.com/nodegroup': 'eks-managed-group',
    'kops.k8s.io/instancegroup': 'kops-group',
    'cluster.x-k8s.io/deployment-name': 'capi-deployment',
    'karpenter.sh/nodepool': 'karpenter-pool',
  };

  it.each(NODE_POOL_LABEL_KEYS)('reads the pool name from %s', key => {
    expect(makePoolNode({ [key]: poolNames[key] }).getNodePool()).toBe(poolNames[key]);
  });

  it('returns the karpenter pool for an EKS auto mode node', () => {
    const node = makePoolNode({
      'karpenter.sh/nodepool': 'general-purpose',
      'node.kubernetes.io/instance-type': 'c6g.large',
    });

    expect(node.getNodePool()).toBe('general-purpose');
  });

  it('returns an empty string when no pool label is present', () => {
    expect(makePoolNode({ 'node.kubernetes.io/instance-type': 'm5.large' }).getNodePool()).toBe('');
  });

  it('returns an empty string when the node has no labels', () => {
    expect(makePoolNode().getNodePool()).toBe('');
  });

  it('prefers the provider label when a node also carries a karpenter label', () => {
    const node = makePoolNode({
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
});

describe('Node class', () => {
  const makeNode = (metadata: Partial<KubeNode['metadata']> = {}, status?: KubeNodeStatus) =>
    new Node({
      apiVersion: 'v1',
      kind: 'Node',
      metadata: {
        name: 'test-node',
        creationTimestamp: '2022-01-01T00:00:00Z',
        uid: 'test-node-uid',
        ...metadata,
      },
      spec: {
        podCIDR: '',
        taints: [],
      },
      ...(status !== undefined ? { status } : {}),
    });

  describe('getRoles', () => {
    it('extracts role names from node-role.kubernetes.io labels', () => {
      const node = makeNode({
        labels: {
          'node-role.kubernetes.io/control-plane': '',
          'node-role.kubernetes.io/worker': '',
          'kubernetes.io/hostname': 'test-node',
        },
      });
      expect(node.getRoles()).toEqual(['control-plane', 'worker']);
    });

    it('returns empty array when no role labels exist', () => {
      const node = makeNode({
        labels: {
          'kubernetes.io/hostname': 'test-node',
        },
      });
      expect(node.getRoles()).toEqual([]);
    });

    it('handles undefined or empty labels gracefully', () => {
      const node = makeNode({});
      expect(node.getRoles()).toEqual([]);
    });
  });

  describe('getExternalIP and getInternalIP', () => {
    it('returns addresses when populated', () => {
      const node = makeNode(
        {},
        {
          addresses: [
            { type: 'InternalIP', address: '10.0.0.1' },
            { type: 'ExternalIP', address: '203.0.113.1' },
          ],
        }
      );
      expect(node.getInternalIP()).toBe('10.0.0.1');
      expect(node.getExternalIP()).toBe('203.0.113.1');
    });

    it('returns empty string when address type is not found', () => {
      const node = makeNode(
        {},
        {
          addresses: [{ type: 'Hostname', address: 'test-node' }],
        }
      );
      expect(node.getInternalIP()).toBe('');
      expect(node.getExternalIP()).toBe('');
    });

    it('does not throw and returns empty string when status is undefined', () => {
      const node = makeNode({}, undefined);
      expect(node.getInternalIP()).toBe('');
      expect(node.getExternalIP()).toBe('');
    });
  });
});
