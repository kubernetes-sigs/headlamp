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

import { groupBy } from 'lodash';
import Namespace from '../../../lib/k8s/namespace';
import Node from '../../../lib/k8s/node';
import Pod from '../../../lib/k8s/pod';
import { addPerformanceMetric } from '../PerformanceStats';
import { makeGraphLookup } from './graphLookup';
import { forEachNode, getNodeWeight, GraphEdge, GraphNode } from './graphModel';

export type GroupBy = 'node' | 'namespace' | 'instance';

/** Label used for pods that have not been assigned to a Kubernetes Node. */
export const UNSCHEDULED_GROUP = 'Unscheduled';

const NAMESPACE_GROUP_LABEL = 'Namespace';

// The property can't contain a slash, so the ids of two clusters can't collide.
const getGroupId = (label: string, property: string, cluster?: string) =>
  label + '-' + property + (cluster ? '/' + cluster : '');

/**
 * Returns the cluster of a node, or of the first Kubernetes object inside a group.
 */
const getNodeCluster = (node: GraphNode): string | undefined => {
  if (node.kubeObject) return node.kubeObject.cluster;

  for (const child of node.nodes ?? []) {
    const cluster = getNodeCluster(child);
    if (cluster) return cluster;
  }
};

/**
 * Returns the id of the group created for a namespace when grouping by namespace. The group
 * keeps this id when the namespace has no uid, e.g. a namespace the user cannot get.
 *
 * @param name - The namespace name.
 * @param cluster - The cluster of the namespace, when several clusters are shown.
 * @returns The namespace group id.
 */
export const getNamespaceGroupId = (name: string, cluster?: string) =>
  getGroupId(NAMESPACE_GROUP_LABEL, name, cluster);

/**
 * Returns the amount of nodes in the graph
 */
export const getGraphSize = (graph: GraphNode) => {
  let size = 0;

  forEachNode(graph, () => {
    size++;
  });

  return size;
};

/**
 * Iteratively finds all nodes in the connected component of a given node.
 * Performs a breadth-first search (BFS) to traverse and collect all nodes
 * that are part of the same connected component as the provided node.
 *
 * PERFORMANCE: Uses an index-based queue instead of Array.shift() to achieve
 * O(1) amortized dequeue and avoid the O(n²) behavior that shift()-based
 * queues can exhibit on large components. The resulting BFS traversal runs
 * in O(n) time with respect to the number of nodes in the component.
 *
 * PERFORMANCE: Uses iterative BFS instead of recursive DFS to avoid recursion
 * depth limits and potential stack overflows on deep or dense graphs. The
 * iterative approach removes dependence on call stack depth and is suitable
 * for handling large graphs safely.
 *
 * @param graphLookup - Lookup structure over the nodes/edges being searched
 * @param startNode - The starting node for the connected component search
 * @param visitedNodes - Set of node IDs already assigned to a component, updated in place
 * @param visitedEdges - Set of edge IDs already collected, updated in place
 * @param componentNodes - An array to store the nodes that are part of the connected component
 * @param componentEdges - An array to store the edges that are part of the connected component
 */
const findConnectedComponent = (
  graphLookup: ReturnType<typeof makeGraphLookup>,
  startNode: GraphNode,
  visitedNodes: Set<string>,
  visitedEdges: Set<string>,
  componentNodes: GraphNode[],
  componentEdges: GraphEdge[]
) => {
  const queue: GraphNode[] = [startNode];
  // PERFORMANCE: Index-based queue for O(1) dequeue instead of O(n) shift()
  let queueIndex = 0;
  visitedNodes.add(startNode.id);
  componentNodes.push(startNode);

  while (queueIndex < queue.length) {
    const node = queue[queueIndex++]; // O(1) operation vs shift() which is O(n)

    // Outgoing edges
    const outgoing = graphLookup.getOutgoingEdges(node.id);
    if (outgoing) {
      for (const edge of outgoing) {
        // Always collect the edge if we haven't yet
        if (!visitedEdges.has(edge.id)) {
          visitedEdges.add(edge.id);
          componentEdges.push(edge);
        }

        // Only add to queue if we haven't visited the target node
        if (!visitedNodes.has(edge.target)) {
          const targetNode = graphLookup.getNode(edge.target);
          if (targetNode) {
            visitedNodes.add(edge.target);
            componentNodes.push(targetNode);
            queue.push(targetNode);
          }
        }
      }
    }

    // Incoming edges
    const incoming = graphLookup.getIncomingEdges(node.id);
    if (incoming) {
      for (const edge of incoming) {
        // Always collect the edge if we haven't yet
        if (!visitedEdges.has(edge.id)) {
          visitedEdges.add(edge.id);
          componentEdges.push(edge);
        }

        // Only add to queue if we haven't visited the source node
        if (!visitedNodes.has(edge.source)) {
          const sourceNode = graphLookup.getNode(edge.source);
          if (sourceNode) {
            visitedNodes.add(edge.source);
            componentNodes.push(sourceNode);
            queue.push(sourceNode);
          }
        }
      }
    }
  }
};

/**
 * Computes connected components for a node/edge set and returns them as group nodes,
 * without collapsing single-node components down to plain nodes (that happens once in
 * {@link getConnectedComponents}, after any shared nodes have been cloned back in).
 *
 * @param nodes - Nodes to search for connected components
 * @param graphLookup - Lookup structure built over `nodes` and their edges
 * @returns Group nodes, one per connected component found
 */
const getConnectedComponentGroups = (
  nodes: GraphNode[],
  graphLookup: ReturnType<typeof makeGraphLookup>
): GraphNode[] => {
  const components: GraphNode[] = [];
  const visitedNodes = new Set<string>();
  const visitedEdges = new Set<string>();

  nodes.forEach(node => {
    if (!visitedNodes.has(node.id)) {
      const componentNodes: GraphNode[] = [];
      const componentEdges: GraphEdge[] = [];
      findConnectedComponent(
        graphLookup,
        node,
        visitedNodes,
        visitedEdges,
        componentNodes,
        componentEdges
      );
      const mainNode = getMainNode(componentNodes);

      components.push({
        id: 'group-' + (mainNode?.id ?? 'unknown'),
        nodes: componentNodes,
        edges: componentEdges,
      });
    }
  });

  return components;
};

/**
 * Whether every edge touching a node names that node as its
 * {@link GraphEdge.nonGroupingSide}, which makes it a resource that others share, such as a
 * ReadWriteMany PVC or a DeviceClass.
 *
 * @param nodeId - The node to check
 * @param graphLookup - Lookup structure built over the graph
 * @returns True when the node has edges and every one of them names it
 */
export const isShareableNode = (
  nodeId: string,
  graphLookup: ReturnType<typeof makeGraphLookup>
): boolean => {
  const edges = [
    ...(graphLookup.getIncomingEdges(nodeId) ?? []),
    ...(graphLookup.getOutgoingEdges(nodeId) ?? []),
  ];
  return (
    edges.length > 0 &&
    edges.every(
      edge =>
        edge.nonGroupingSide === 'both' ||
        (edge.target === nodeId && edge.nonGroupingSide === 'target') ||
        (edge.source === nodeId && edge.nonGroupingSide === 'source')
    )
  );
};

/**
 * Finds nodes that must not be allowed to merge otherwise-separate components together.
 *
 * A node qualifies as "shared" when *every* edge touching it names that same node as
 * its {@link GraphEdge.nonGroupingSide} and it has more than one distinct neighbor.
 * A ReadWriteMany PVC mounted by several unrelated Deployments is the motivating
 * example (see #4310): without this check, the shared PVC would connect all of those
 * Deployments into a single connected component.
 *
 * Checking `nonGroupingSide` against this specific node (rather than a plain boolean
 * on the edge) matters for the *other* endpoint: e.g. a standalone Pod mounting two
 * RWX PVCs has two edges that are both non-grouping, but neither names the Pod as
 * their `nonGroupingSide` (they name the PVCs), so the Pod itself is correctly never
 * treated as shared even though it has no "normal" edges and touches >1 neighbor.
 *
 * @param nodes - All nodes in the graph
 * @param graphLookup - Lookup structure built over `nodes` and their edges
 * @returns Set of node IDs that should be treated as shared
 */
const findSharedNodeIds = (
  nodes: GraphNode[],
  graphLookup: ReturnType<typeof makeGraphLookup>
): Set<string> => {
  const sharedNodeIds = new Set<string>();
  const neighborsOfCandidates = new Map<string, Set<string>>();

  nodes.forEach(node => {
    // A node is only a shareable-resource candidate if every edge touching it names
    // *this* node (by its role on that edge) as the shareable endpoint.
    if (!isShareableNode(node.id, graphLookup)) {
      return;
    }

    const incomingEdges = graphLookup.getIncomingEdges(node.id) ?? [];
    const outgoingEdges = graphLookup.getOutgoingEdges(node.id) ?? [];

    const neighborNodeIds = new Set<string>();
    outgoingEdges.forEach(edge => neighborNodeIds.add(edge.target));
    incomingEdges.forEach(edge => neighborNodeIds.add(edge.source));

    if (neighborNodeIds.size > 1) {
      sharedNodeIds.add(node.id);
    } else {
      neighborsOfCandidates.set(node.id, neighborNodeIds);
    }
  });

  // A receiving endpoint whose only neighbor is shared (e.g. a DeviceClass that only a shared
  // ResourceClaimTemplate asks for) follows that neighbor into its components. The referring
  // endpoint is left alone, so an unused template stays in a component of its own instead of
  // showing up beside workloads that don't use it.
  neighborsOfCandidates.forEach((neighborNodeIds, nodeId) => {
    const incomingEdges = graphLookup.getIncomingEdges(nodeId) ?? [];
    if (
      incomingEdges.some(edge => edge.nonGroupingSide === 'both') &&
      [...neighborNodeIds].every(neighborId => sharedNodeIds.has(neighborId))
    ) {
      sharedNodeIds.add(nodeId);
    }
  });

  return sharedNodeIds;
};

/**
 * Computes connected components while keeping shared nodes (see {@link findSharedNodeIds})
 * from bridging otherwise unrelated components together.
 *
 * Shared nodes are removed before searching for components, then attached back to every
 * component they're actually connected to. A shared node that only ever touches a single
 * component (e.g. an RWX PVC mounted by two Pods of the *same* Deployment) is reattached
 * unchanged, preserving its original ID so exact-ID lookups (e.g. a `?node=<uid>` selection)
 * keep working. Only when a shared node genuinely bridges more than one component is it
 * cloned per-component, each clone getting a unique ID and its own copy of the incident
 * edges, so every component keeps showing its own relationship to the shared resource
 * without merging with unrelated components.
 *
 * @param nodes - All nodes in the graph
 * @param edges - All edges in the graph
 * @param sharedNodeIds - IDs of nodes to split out and reattach per-component
 * @returns Group nodes, one per connected component found in the graph without the shared nodes
 */
const getComponentsWithSharedNodesCloned = (
  nodes: GraphNode[],
  edges: GraphEdge[],
  sharedNodeIds: Set<string>
): GraphNode[] => {
  const baseNodes = nodes.filter(node => !sharedNodeIds.has(node.id));
  const baseEdges = edges.filter(
    edge => !sharedNodeIds.has(edge.source) && !sharedNodeIds.has(edge.target)
  );

  const sharedNodesById = new Map<string, GraphNode>();
  nodes.forEach(node => {
    if (sharedNodeIds.has(node.id)) {
      sharedNodesById.set(node.id, node);
    }
  });

  // Index edges touching a shared node by that shared node's ID, so each shared node's
  // target component(s) can be resolved directly instead of every component scanning
  // every shared node.
  const edgesBySharedNode = new Map<string, GraphEdge[]>();
  edges.forEach(edge => {
    const sharedId = sharedNodeIds.has(edge.source)
      ? edge.source
      : sharedNodeIds.has(edge.target)
      ? edge.target
      : undefined;
    if (!sharedId) {
      return;
    }

    const list = edgesBySharedNode.get(sharedId) ?? [];
    list.push(edge);
    edgesBySharedNode.set(sharedId, list);
  });

  const baseGraphLookup = makeGraphLookup(baseNodes, baseEdges);
  const baseComponents = getConnectedComponentGroups(baseNodes, baseGraphLookup);

  // Map every base node back to the component it ended up in, so a shared node's incident
  // edges resolve to their component(s) in a single pass over those edges.
  const componentByNodeId = new Map<string, GraphNode>();
  baseComponents.forEach(component => {
    component.nodes?.forEach(node => componentByNodeId.set(node.id, component));
  });

  const edgesByComponentBySharedNode = new Map<string, Map<GraphNode, GraphEdge[]>>();
  sharedNodeIds.forEach(sharedId => {
    const edgesByComponent = new Map<GraphNode, GraphEdge[]>();
    edgesBySharedNode.get(sharedId)?.forEach(edge => {
      const otherNodeId = edge.source === sharedId ? edge.target : edge.source;
      const component = componentByNodeId.get(otherNodeId);
      if (!component) {
        return;
      }

      const list = edgesByComponent.get(component) ?? [];
      list.push(edge);
      edgesByComponent.set(component, list);
    });
    edgesByComponentBySharedNode.set(sharedId, edgesByComponent);
  });

  // An edge between two shared nodes (e.g. a ResourceClaimTemplate used by several workloads
  // and the DeviceClass it asks for) puts its target into every component of its source, so
  // each workload using the template also shows the class, while a workload that only uses
  // the class doesn't get the template. Repeat until nothing changes, for longer chains.
  const edgesBetweenSharedNodes = edges.filter(
    edge => sharedNodeIds.has(edge.source) && sharedNodeIds.has(edge.target)
  );
  const followSources = () => {
    let changed = true;
    while (changed) {
      changed = false;
      edgesBetweenSharedNodes.forEach(edge => {
        const targetComponents = edgesByComponentBySharedNode.get(edge.target)!;
        edgesByComponentBySharedNode.get(edge.source)!.forEach((_, component) => {
          if (!targetComponents.has(component)) {
            targetComponents.set(component, []);
            changed = true;
          }
        });
      });
    }
  };
  followSources();

  // Shared nodes that no component reached (e.g. two templates asking for one class, with no
  // Pods selected) form components of their own, so they stay on the map.
  const unplacedNodes = nodes.filter(
    node => sharedNodeIds.has(node.id) && edgesByComponentBySharedNode.get(node.id)!.size === 0
  );
  if (unplacedNodes.length > 0) {
    const unplacedNodeIds = new Set(unplacedNodes.map(node => node.id));
    const unplacedLookup = makeGraphLookup(
      unplacedNodes,
      edgesBetweenSharedNodes.filter(
        edge => unplacedNodeIds.has(edge.source) && unplacedNodeIds.has(edge.target)
      )
    );
    getConnectedComponentGroups(unplacedNodes, unplacedLookup).forEach(group => {
      const component: GraphNode = { id: group.id, nodes: [], edges: [] };
      group.nodes?.forEach(node => edgesByComponentBySharedNode.get(node.id)!.set(component, []));
      baseComponents.push(component);
    });
    followSources();
  }

  // A shared node that touches only one component keeps its original ID. One that bridges
  // several components is cloned per component with a unique ID.
  const placedNodeId = (sharedId: string, component: GraphNode) =>
    edgesByComponentBySharedNode.get(sharedId)!.size === 1
      ? sharedId
      : `${sharedId}--${component.id}`;

  const placeEdge = (edge: GraphEdge, component: GraphNode): GraphEdge => {
    const source = sharedNodeIds.has(edge.source)
      ? placedNodeId(edge.source, component)
      : edge.source;
    const target = sharedNodeIds.has(edge.target)
      ? placedNodeId(edge.target, component)
      : edge.target;
    return source === edge.source && target === edge.target
      ? edge
      : { ...edge, id: `${edge.id}--${component.id}`, source, target };
  };

  edgesByComponentBySharedNode.forEach((edgesByComponent, sharedId) => {
    const sharedNode = sharedNodesById.get(sharedId)!;
    edgesByComponent.forEach((componentEdges, component) => {
      const id = placedNodeId(sharedId, component);
      component.nodes = [
        ...(component.nodes ?? []),
        id === sharedId ? sharedNode : { ...sharedNode, id },
      ];
      component.edges = [
        ...(component.edges ?? []),
        ...componentEdges.map(edge => placeEdge(edge, component)),
      ];
    });
  });

  edgesBetweenSharedNodes.forEach(edge => {
    const targetComponents = edgesByComponentBySharedNode.get(edge.target)!;
    edgesByComponentBySharedNode.get(edge.source)!.forEach((_, component) => {
      if (targetComponents.has(component)) {
        component.edges = [...(component.edges ?? []), placeEdge(edge, component)];
      }
    });
  });

  return baseComponents;
};

/**
 * Identifies and groups connected components from a set of nodes and edges.
 * Connected component is a subgraph where all nodes are connected to each other
 * but not to any other node in the graph. Essentially a separate subgraph.
 *
 * @param nodes - An array of `KubeObjectNode` representing the nodes in the graph
 * @param edges - An array of `GraphEdge` representing the edges in the graph
 * @returns An array of `GraphNode` where each element is either a single node
 *          or a group node containing multiple nodes and edges
 */
const getConnectedComponents = (nodes: GraphNode[], edges: GraphEdge[]): GraphNode[] => {
  const perfStart = performance.now();

  const lookupStart = performance.now();
  const graphLookup = makeGraphLookup(nodes, edges);
  const lookupTime = performance.now() - lookupStart;

  const componentStart = performance.now();

  // Nodes only reachable via nonGroupingSide-flagged edges to more than one neighbor (e.g. a
  // ReadWriteMany PVC mounted by several unrelated Pods) must not bridge otherwise
  // separate components together, so they're searched for and handled separately below.
  const sharedNodeIds = findSharedNodeIds(nodes, graphLookup);

  const components =
    sharedNodeIds.size > 0
      ? getComponentsWithSharedNodesCloned(nodes, edges, sharedNodeIds)
      : getConnectedComponentGroups(nodes, graphLookup);

  const componentTime = performance.now() - componentStart;

  const totalTime = performance.now() - perfStart;

  // Only log to console if debug flag is set
  if (typeof window !== 'undefined' && (window as any).__HEADLAMP_DEBUG_PERFORMANCE__) {
    console.log(
      `[ResourceMap Performance] getConnectedComponents: ${totalTime.toFixed(
        2
      )}ms (lookup: ${lookupTime.toFixed(2)}ms, component detection: ${componentTime.toFixed(
        2
      )}ms, nodes: ${nodes.length}, components: ${components.length})`
    );
  }

  addPerformanceMetric({
    operation: 'getConnectedComponents',
    duration: totalTime,
    timestamp: Date.now(),
    details: {
      lookupMs: lookupTime.toFixed(1),
      componentMs: componentTime.toFixed(1),
      nodes: nodes.length,
      components: components.length,
    },
  });

  return components.map(it => (it.nodes?.length === 1 ? it.nodes[0] : it));
};

/**
 * Try to find a "main" node in the group based on weight.
 * Higher weight nodes are considered more important.
 *
 * @param nodes - Array of nodes to find the main node from
 * @returns The node with the highest weight (most important), or undefined if array is empty
 */
export const getMainNode = (nodes: GraphNode[]): GraphNode | undefined => {
  if (nodes.length === 0) {
    return undefined;
  }

  if (nodes.length === 1) {
    return nodes[0];
  }

  // Find node with the highest weight
  let mainNode = nodes[0];
  let maxWeight = getNodeWeight(mainNode);

  for (let i = 1; i < nodes.length; i++) {
    const currentWeight = getNodeWeight(nodes[i]);
    if (currentWeight > maxWeight) {
      maxWeight = currentWeight;
      mainNode = nodes[i];
    }
  }

  return mainNode;
};

/**
 * Groups a list of nodes into 'group' type nodes
 * Groping property is determined by the accessor
 * Nodes from different clusters are never put in the same group
 *
 * @param nodes - list of nodes
 * @param accessor - function returning which property to group by
 * @param param.label - label prefix for the group
 * @param param.allowSingleMemberGroup - won't create groups with single members if set to false
 * @returns List of created groups
 */
const groupByProperty = (
  nodes: GraphNode[],
  accessor: (n: GraphNode) => string | null | undefined,
  {
    label,
    allowSingleMemberGroup = false,
    showClusters = false,
  }: {
    label: string;
    allowSingleMemberGroup?: boolean;
    /** Add the cluster to the group ids, so that the groups of two clusters don't collide */
    showClusters?: boolean;
  }
) => {
  const groups = Object.values(groupBy(nodes, node => getNodeCluster(node) ?? '')).flatMap(
    clusterNodes =>
      Object.entries(groupBy(clusterNodes, node => accessor(node))).map(
        ([property, components]): GraphNode => ({
          id: getGroupId(label, property, showClusters ? getNodeCluster(components[0]) : undefined),
          nodes: components,
          edges: [],
          subtitle: label,
          label: property,
        })
      )
  );

  const result = groups
    .flatMap(it => {
      const nonGroup = it.label?.includes('undefined');
      const hasOneMember = it.nodes?.length === 1;

      return nonGroup || (hasOneMember && !allowSingleMemberGroup) ? it.nodes : [it];
    })
    .filter(Boolean) as GraphNode[];

  return result;
};

/**
 * Groups the graph into separate 'group' Nodes
 * Nodes within groups are sorted by weight and size
 *
 * @param nodes - List of nodes
 * @param edges - List of edge
 * @param params.groupBy - group by which property
 * @param params.showClusters - several clusters are shown, so add the cluster to each top-level node
 * @returns Graph, a single root node with groups as its' children
 */
export function groupGraph(
  nodes: GraphNode[],
  edges: GraphEdge[],
  {
    groupBy,
    namespaces,
    k8sNodes,
    showClusters = false,
  }: { groupBy?: GroupBy; namespaces: Namespace[]; k8sNodes: Node[]; showClusters?: boolean }
): GraphNode {
  const perfStart = performance.now();

  const root: GraphNode = {
    id: 'root',
    label: 'root',
    nodes: [],
    edges: [],
  };

  let components: GraphNode[] = getConnectedComponents(nodes, edges);

  const groupingStart = performance.now();

  if (groupBy === 'namespace') {
    // Create groups based on the Kube resource namespace
    components = groupByProperty(
      components,
      component => {
        if (component.nodes) {
          return component.nodes.find(node => node.kubeObject)?.kubeObject?.metadata?.namespace;
        }
        return component.kubeObject?.metadata?.namespace;
      },
      { label: NAMESPACE_GROUP_LABEL, allowSingleMemberGroup: true, showClusters }
    );

    components.forEach(component => {
      if (!component.kubeObject) {
        component.kubeObject = namespaces.find(
          namespace =>
            namespace.metadata.name === component.label &&
            namespace.cluster === getNodeCluster(component)
        );
        // A namespace the user cannot get is a name-only placeholder without a uid,
        // so it keeps the synthetic group id.
        if (component.kubeObject?.metadata.uid) {
          component.id = component.kubeObject.metadata.uid;
        }
      }
    });
  }

  if (groupBy === 'node') {
    // Create groups based on the Kube resource node.
    // Pods without a nodeName (e.g. pending due to quota or scheduling failures)
    // are grouped under an "Unscheduled" sentinel so they remain visible.
    components = groupByProperty(
      components,
      component => {
        let pod: Pod | undefined;
        if (component.nodes) {
          const pods = component.nodes
            .filter(node => node.kubeObject?.kind === 'Pod')
            .map(node => node.kubeObject as Pod);
          pod = pods.find(pod => !pod.spec?.nodeName) ?? pods[0];
        } else if (component.kubeObject?.kind === 'Pod') {
          pod = component.kubeObject as Pod;
        }
        if (pod) {
          return pod.spec?.nodeName ?? UNSCHEDULED_GROUP;
        }
        return undefined;
      },
      { label: 'Node', allowSingleMemberGroup: true, showClusters }
    );

    components.forEach(component => {
      if (!component.kubeObject && component.label !== UNSCHEDULED_GROUP) {
        component.kubeObject = k8sNodes.find(
          node =>
            node.metadata.name === component.label && node.cluster === getNodeCluster(component)
        );
        if (component.kubeObject) {
          component.id = component.kubeObject.metadata.uid;
        }
      }
    });
  }

  if (groupBy === 'instance') {
    // Create groups based on the instance label from metadata (if it exists)
    components = groupByProperty(
      components,
      node => {
        if (node.nodes) {
          const mainNode = getMainNode(node.nodes.filter(node => !node.nodes) as GraphNode[]);
          return mainNode?.kubeObject?.metadata?.labels?.['app.kubernetes.io/instance'];
        }
        return node.kubeObject?.metadata?.labels?.['app.kubernetes.io/instance'];
      },
      { label: 'Instance', showClusters }
    );
  }

  if (showClusters) {
    components = components.map(it => ({ ...it, cluster: getNodeCluster(it) }));
  }

  root.nodes?.push(...components);

  const groupingTime = performance.now() - groupingStart;

  // Sort nodes within each group node using weight-based sorting
  const sortStart = performance.now();
  forEachNode(root, node => {
    /**
     * Sort elements, giving priority to both weight and bigger groups
     */
    const getNodeSortedWeight = (n: GraphNode): number => {
      // base weight from the node's explicit weight or type-based default
      let weight = getNodeWeight(n);

      // additional weight for groups with edges (connected components)
      if (n.edges && n.nodes) {
        const hasEdges = n.edges.length > 0;
        const nodeCount = n.nodes.length;

        if (hasEdges) {
          weight += 10000; // weight boost for groups with connections
        }

        // add weight based on group size
        weight += nodeCount * 10;
      }

      return weight;
    };

    if (node.nodes) {
      node.nodes.sort((a, b) => getNodeSortedWeight(b) - getNodeSortedWeight(a));
    }
  });
  const sortTime = performance.now() - sortStart;

  const totalTime = performance.now() - perfStart;

  // Only log to console if debug flag is set
  if (typeof window !== 'undefined' && (window as any).__HEADLAMP_DEBUG_PERFORMANCE__) {
    console.log(
      `[ResourceMap Performance] groupGraph: ${totalTime.toFixed(
        2
      )}ms (grouping: ${groupingTime.toFixed(2)}ms, sorting: ${sortTime.toFixed(2)}ms, groupBy: ${
        groupBy || 'none'
      })`
    );
  }

  addPerformanceMetric({
    operation: 'groupGraph',
    duration: totalTime,
    timestamp: Date.now(),
    details: {
      groupingMs: groupingTime.toFixed(1),
      sortingMs: sortTime.toFixed(1),
      groupBy: groupBy || 'none',
      nodes: nodes.length,
      edges: edges.length,
    },
  });

  return root;
}

/**
 * Walks the graph do find the parent of the given node
 */
export function getParentNode(graph: GraphNode, elementId: string): GraphNode | undefined {
  let result: GraphNode | undefined;

  forEachNode(graph, node => {
    if (node.nodes?.find(it => it.id === elementId)) {
      result = node;
    }
  });

  return result;
}

/**
 * Finds a Node with a group type that contains a given node
 * @param graph - graph which contains the Node
 * @param elementId - ID of a given Node
 * @param strict - If set to false will try to find closest group, if set to true always returns the parent
 * @returns
 */
export function findGroupContaining(
  graph: GraphNode,
  elementId: string,
  strict?: boolean
): GraphNode | undefined {
  // Group is actually selcted, not a node inside a group
  if (graph.id === elementId && !strict) return graph;

  // Node is inside this group
  if (graph.nodes?.find(it => (strict ? it.id === elementId : it.id === elementId && !it.nodes))) {
    return graph;
  }

  if (graph.nodes) {
    let res: GraphNode | undefined;
    graph.nodes?.some(node => {
      const group = findGroupContaining(node, elementId);
      if (group) {
        res = group;
        return true;
      }
      return false;
    });
    if (res) {
      return res;
    }
  }

  return undefined;
}

/**
 * Given a graph with groups, this function will 'collapse' all groups without
 * the selected node. 'Collapsing' means that group won't show all children but
 * only a preview
 *
 * If selectedNodeId is passed, only shows group containing that node
 *
 * @param graph Single graph node
 * @param params.selectedNodeId Graph node that is selected
 * @param params.expandAll Display all the children within all groups
 * @param params.expandLargeGraph When true, keeps large primary groups expanded
 * @returns Collapsed graph
 */
export function collapseGraph(
  graph: GraphNode,
  {
    selectedNodeId = 'root',
    expandAll,
    expandLargeGraph = false,
  }: { selectedNodeId?: string; expandAll: boolean; expandLargeGraph?: boolean }
) {
  let root = { ...graph };
  let selectedGroup: GraphNode | undefined;

  const primaryNodeIds = new Set(graph.nodes?.map(n => n.id) || []);

  if (selectedNodeId) {
    selectedGroup = findGroupContaining(graph, selectedNodeId);
  }

  /**
   * Recursively collapse graph starting from a given Node
   * Hides children if necessary
   * @param group - given Node
   * @returns Collapsed node
   */
  const collapseGroup = (group: GraphNode): GraphNode => {
    const isBig = (group.nodes?.length ?? 0) > 10 || (group.edges?.length ?? 0) > 0;
    const isSelectedGroup = selectedGroup?.id === group.id;
    const isRoot = group.id === 'root';
    const isPrimaryGroup = primaryNodeIds.has(group.id);
    const shouldExpandPrimary = !expandLargeGraph || !isPrimaryGroup;
    const collapsed = !expandAll && !isRoot && !isSelectedGroup && isBig && shouldExpandPrimary;

    return {
      ...group,
      nodes: group.nodes?.map(collapseGroup),
      edges: group.edges,
      collapsed,
    } as GraphNode;
  };

  if (selectedGroup && selectedGroup.id !== 'root') {
    root.nodes = [selectedGroup];
  }

  root = collapseGroup(root);

  return root;
}
