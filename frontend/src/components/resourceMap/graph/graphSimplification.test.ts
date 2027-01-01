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

import App from '../../../App';
import DeviceClass from '../../../lib/k8s/deviceClass';
import Pod from '../../../lib/k8s/pod';
import { GraphEdge, GraphNode } from './graphModel';
import {
  EXTREME_SIMPLIFICATION_THRESHOLD,
  EXTREME_SIMPLIFIED_NODE_LIMIT,
  getGraphForSelectedNamespace,
  selectTopN,
  SIMPLIFIED_NODE_LIMIT,
  simplifyGraph,
} from './graphSimplification';

// circular dependency fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

describe('graphSimplification', () => {
  const makeNamespacePods = (count: number, namespace: string): GraphNode[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `${namespace}-pod-${i}`,
      kubeObject: new Pod({
        kind: 'Pod',
        metadata: {
          name: `pod-${i}`,
          namespace,
          uid: `${namespace}-pod-${i}`,
        },
        status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
      } as any),
    }));

  describe('getGraphForSelectedNamespace', () => {
    it('shows every resource in a small selected namespace', () => {
      const namespaceNodes = makeNamespacePods(15, 'small');
      const otherNodes = makeNamespacePods(1000, 'other');
      const filteredGraph = { nodes: [...namespaceNodes, ...otherNodes], edges: [] };
      const simplifiedGraph = simplifyGraph(filteredGraph.nodes, [], {
        enabled: true,
        maxNodes: SIMPLIFIED_NODE_LIMIT,
      });

      const result = getGraphForSelectedNamespace(filteredGraph, simplifiedGraph, 'small');

      expect(result.simplified).toBe(false);
      expect(result.nodes).toHaveLength(15);
      expect(result.nodes.every(node => node.kubeObject?.metadata.namespace === 'small')).toBe(
        true
      );
    });

    it('keeps the cluster-scoped resources a selected namespace links to', () => {
      const namespaceNodes = makeNamespacePods(15, 'small');
      const otherNodes = makeNamespacePods(1000, 'other');
      const deviceClass = (name: string): GraphNode => ({
        id: name,
        kubeObject: new DeviceClass({
          kind: 'DeviceClass',
          apiVersion: 'resource.k8s.io/v1',
          metadata: { name, uid: name },
          spec: {},
        } as any),
      });
      const edges = [
        { id: 'small-gpu', source: namespaceNodes[0].id, target: 'gpu' },
        { id: 'other-nic', source: otherNodes[0].id, target: 'nic' },
      ];
      const filteredGraph = {
        nodes: [...namespaceNodes, ...otherNodes, deviceClass('gpu'), deviceClass('nic')],
        edges,
      };
      const simplifiedGraph = simplifyGraph(filteredGraph.nodes, edges, {
        enabled: true,
        maxNodes: SIMPLIFIED_NODE_LIMIT,
      });

      const result = getGraphForSelectedNamespace(filteredGraph, simplifiedGraph, 'small');

      expect(result.nodes.map(node => node.id)).toContain('gpu');
      expect(result.nodes.map(node => node.id)).not.toContain('nic');
      expect(result.nodes).toHaveLength(16);
      expect(result.edges.map(edge => edge.id)).toEqual(['small-gpu']);
    });

    it('simplifies a selected namespace with 10,000 resources', () => {
      const namespaceNodes = makeNamespacePods(10000, 'large');
      const filteredGraph = { nodes: namespaceNodes, edges: [] };
      const simplifiedGraph = simplifyGraph(namespaceNodes, [], {
        enabled: true,
        maxNodes: SIMPLIFIED_NODE_LIMIT,
      });

      const result = getGraphForSelectedNamespace(filteredGraph, simplifiedGraph, 'large');

      expect(result.simplified).toBe(true);
      expect(result.nodes).toHaveLength(SIMPLIFIED_NODE_LIMIT);
      expect(result.nodes.every(node => node.kubeObject?.metadata.namespace === 'large')).toBe(
        true
      );
    });
  });

  describe('simplifyGraph', () => {
    it('should not simplify when disabled', () => {
      const nodes: GraphNode[] = Array.from({ length: 2000 }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const edges: GraphEdge[] = [];

      const result = simplifyGraph(nodes, edges, { enabled: false });

      expect(result.simplified).toBe(false);
      expect(result.nodes).toHaveLength(2000);
      expect(result.edges).toHaveLength(0);
    });

    it('should not simplify when node count is below threshold', () => {
      const nodes: GraphNode[] = Array.from({ length: 100 }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const edges: GraphEdge[] = [];

      const result = simplifyGraph(nodes, edges);

      expect(result.simplified).toBe(false);
      expect(result.nodes).toHaveLength(100);
    });

    it('should simplify when node count exceeds threshold', () => {
      const nodes: GraphNode[] = Array.from({ length: 1500 }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const edges: GraphEdge[] = nodes.slice(1).map((node, i) => ({
        id: `edge-${i}`,
        source: nodes[0].id,
        target: node.id,
      }));

      const result = simplifyGraph(nodes, edges);

      expect(result.simplified).toBe(true);
      expect(result.nodes.length).toBeLessThanOrEqual(SIMPLIFIED_NODE_LIMIT);
      expect(result.nodes.length).toBeGreaterThan(0);
      expect(result.edges.length).toBeLessThan(edges.length);
    });

    it('should use extreme simplification for very large graphs', () => {
      const nodeCount = EXTREME_SIMPLIFICATION_THRESHOLD + 1;
      const nodes: GraphNode[] = Array.from({ length: nodeCount }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const edges: GraphEdge[] = [];

      const result = simplifyGraph(nodes, edges);

      expect(result.simplified).toBe(true);
      // Should use extreme limit for graphs > EXTREME_SIMPLIFICATION_THRESHOLD
      expect(result.nodes.length).toBeLessThanOrEqual(EXTREME_SIMPLIFIED_NODE_LIMIT);
    });

    it('should preserve nodes with errors', () => {
      const nodes: GraphNode[] = [
        // Normal nodes
        ...Array.from({ length: 1200 }, (_, i) => ({
          id: `node-${i}`,
          kubeObject: new Pod({
            kind: 'Pod',
            metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
            status: {
              phase: 'Running',
              conditions: [{ type: 'Ready', status: 'True' }],
            },
          } as any),
        })),
        // Error nodes
        {
          id: 'error-node-1',
          kubeObject: new Pod({
            kind: 'Pod',
            metadata: { name: 'error-pod-1', namespace: 'default', uid: 'error-uid-1' },
            status: { phase: 'Failed', conditions: [] },
          } as any),
        },
        {
          id: 'error-node-2',
          kubeObject: new Pod({
            kind: 'Pod',
            metadata: { name: 'error-pod-2', namespace: 'default', uid: 'error-uid-2' },
            status: {
              phase: 'Running',
              conditions: [{ type: 'Ready', status: 'False' }], // Warning status
            },
          } as any),
        },
      ];

      const edges: GraphEdge[] = [];

      const result = simplifyGraph(nodes, edges);

      expect(result.simplified).toBe(true);
      // Error nodes should be preserved
      expect(result.nodes.some(n => n.id === 'error-node-1')).toBe(true);
      expect(result.nodes.some(n => n.id === 'error-node-2')).toBe(true);
    });

    it('should preserve custom nodes with an explicit error or warning status', () => {
      const customNode = (id: string, status: GraphNode['status']): GraphNode => ({
        id,
        label: id,
        status,
      });
      const nodes: GraphNode[] = [
        ...makeNamespacePods(1200, 'default'),
        customNode('custom-error', 'error'),
        customNode('custom-warning', 'warning'),
        customNode('custom-success', 'success'),
      ];

      const ids = simplifyGraph(nodes, []).nodes.map(node => node.id);

      expect(ids).toContain('custom-error');
      expect(ids).toContain('custom-warning');
      // Healthy nodes get no priority, so a light custom node makes room for others.
      expect(ids).not.toContain('custom-success');
    });

    it('should let an explicit status override the status of the kube object', () => {
      const [failedPod, runningPod, ...otherPods] = makeNamespacePods(1202, 'default');
      failedPod.kubeObject!.jsonData.status = { phase: 'Failed', conditions: [] };
      const nodes: GraphNode[] = [
        ...otherPods,
        { ...failedPod, id: 'marked-healthy', status: 'success' },
        { ...runningPod, id: 'marked-failing', status: 'error' },
      ];

      const ids = simplifyGraph(nodes, []).nodes.map(node => node.id);

      expect(ids).toContain('marked-failing');
      expect(ids).not.toContain('marked-healthy');
    });

    it('should preserve highly connected nodes', () => {
      const hubNode: GraphNode = {
        id: 'hub',
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: 'hub-pod', namespace: 'default', uid: 'hub-uid' },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      };

      const nodes: GraphNode[] = [
        hubNode,
        ...Array.from({ length: 1500 }, (_, i) => ({
          id: `node-${i}`,
          kubeObject: new Pod({
            kind: 'Pod',
            metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
            status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
          } as any),
        })),
      ];

      // Hub node connected to many nodes
      const edges: GraphEdge[] = nodes.slice(1, 501).map((node, i) => ({
        id: `edge-${i}`,
        source: hubNode.id,
        target: node.id,
      }));

      const result = simplifyGraph(nodes, edges);

      expect(result.simplified).toBe(true);
      // Hub node should be preserved due to high connectivity
      expect(result.nodes.some(n => n.id === 'hub')).toBe(true);
    });

    it('should respect custom maxNodes parameter', () => {
      const nodes: GraphNode[] = Array.from({ length: 1500 }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const edges: GraphEdge[] = [];

      const result = simplifyGraph(nodes, edges, { maxNodes: 100 });

      expect(result.simplified).toBe(true);
      expect(result.nodes.length).toBeLessThanOrEqual(100);
    });

    it('should only keep edges between preserved nodes', () => {
      const nodes: GraphNode[] = Array.from({ length: 1500 }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const edges: GraphEdge[] = [
        { id: 'edge-0', source: 'node-0', target: 'node-1' },
        { id: 'edge-1', source: 'node-0', target: 'node-2' },
        { id: 'edge-2', source: 'node-1', target: 'node-2' },
      ];

      const result = simplifyGraph(nodes, edges);

      expect(result.simplified).toBe(true);
      // All preserved edges should have both source and target in the result nodes
      const nodeIds = new Set(result.nodes.map(n => n.id));
      result.edges.forEach(edge => {
        expect(nodeIds.has(edge.source)).toBe(true);
        expect(nodeIds.has(edge.target)).toBe(true);
      });
    });

    it('should handle thresholds correctly', () => {
      // Test at exact maxNodes limit (should not simplify)
      const nodesAtLimit: GraphNode[] = Array.from({ length: SIMPLIFIED_NODE_LIMIT }, (_, i) => ({
        id: `node-${i}`,
        kubeObject: new Pod({
          kind: 'Pod',
          metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
          status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
        } as any),
      }));

      const resultAtLimit = simplifyGraph(nodesAtLimit, []);
      expect(resultAtLimit.simplified).toBe(false);

      // Test just above limit (should simplify)
      const nodesAboveLimit: GraphNode[] = Array.from(
        { length: SIMPLIFIED_NODE_LIMIT + 1 },
        (_, i) => ({
          id: `node-${i}`,
          kubeObject: new Pod({
            kind: 'Pod',
            metadata: { name: `pod-${i}`, namespace: 'default', uid: `uid-${i}` },
            status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
          } as any),
        })
      );

      const resultAboveLimit = simplifyGraph(nodesAboveLimit, []);
      expect(resultAboveLimit.simplified).toBe(true);
    });
  });
});

describe('selectTopN', () => {
  it('should return all items when count >= array length', () => {
    const items = [3, 1, 4, 1, 5];
    const result = selectTopN(items, 10, x => x);
    expect(result).toEqual(items);
  });

  it('should return top N items by score', () => {
    const items = [1, 5, 3, 8, 2, 7, 4, 6];
    const result = selectTopN(items, 3, x => x);
    const sorted = result.sort((a, b) => b - a);
    expect(sorted).toEqual([8, 7, 6]);
  });

  it('should handle single element selection', () => {
    const items = [3, 1, 4, 1, 5, 9, 2, 6];
    const result = selectTopN(items, 1, x => x);
    expect(result).toEqual([9]);
  });

  it('should work with custom score function', () => {
    const items = [
      { name: 'a', weight: 10 },
      { name: 'b', weight: 30 },
      { name: 'c', weight: 20 },
    ];
    const result = selectTopN(items, 2, item => item.weight);
    const names = result.map(r => r.name).sort();
    expect(names).toEqual(['b', 'c']);
  });

  it('should handle duplicate scores correctly', () => {
    const items = [5, 5, 5, 3, 3, 1];
    const result = selectTopN(items, 3, x => x);
    const sorted = result.sort((a, b) => b - a);
    expect(sorted).toEqual([5, 5, 5]);
  });
});
