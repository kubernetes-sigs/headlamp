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

import { throttle } from 'lodash';
import {
  createContext,
  memo,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { KubeObject } from '../../../lib/k8s/cluster';
import { resolveCRDApiGroup } from '../../../lib/k8s/crdSpec';
import {
  deduplicateGraphEdges,
  deduplicateGraphElements,
  GraphEdge,
  GraphNode,
  GraphSource,
  Relation,
} from '../graph/graphModel';

/**
 * Map of nodes and edges where the key is source id
 */
export type SourceData = Map<string, MaybeNodesAndEdges>;

type MaybeNodesAndEdges = {
  nodes?: GraphNode[];
  edges?: GraphEdge[];
} | null;

interface GraphSourcesContext {
  nodes: GraphNode[];
  edges: GraphEdge[];
  toggleSelection: (source: GraphSource) => void;
  setSelectedSources: (sources: Set<string>) => void;
  selectedSources: Set<string>;
  sourceData?: SourceData;
  isLoading?: boolean;
}

const Context = createContext<GraphSourcesContext>(undefined as any);

export const useSources = () => useContext(Context);

/**
 * Returns a flat list of all the sources
 */
export function getFlatSources(sources: GraphSource[], result: GraphSource[] = []): GraphSource[] {
  for (const source of sources) {
    if ('sources' in source) {
      getFlatSources(source.sources, result);
    } else {
      result.push(source);
    }
  }
  return result;
}

/**
 * Create Edges from object's ownerReferences
 */
export const kubeOwnersEdges = (obj: KubeObject): GraphEdge[] => {
  return (
    obj.metadata.ownerReferences?.map(owner => ({
      id: `${obj.metadata.uid}-${owner.uid}`,
      source: obj.metadata.uid,
      target: owner.uid,
    })) ?? []
  );
};

/**
 * Create reverse Edges from object's ownerReferences
 */
export const kubeOwnersEdgesReversed = (obj: KubeObject): GraphEdge[] => {
  return (
    obj.metadata.ownerReferences?.map(owner => ({
      id: `${owner.uid}-${obj.metadata.uid}`,
      type: 'kubeRelation',
      source: owner.uid,
      target: obj.metadata.uid,
    })) ?? []
  );
};

/**
 * Create an object from any Kube object
 */
export const makeKubeObjectNode = (obj: KubeObject): GraphNode => {
  const apiGroup = resolveCRDApiGroup((obj.constructor as any)?.customResourceDefinition);
  if (apiGroup) {
    const [group, , plural] = apiGroup;
    return {
      id: obj.metadata.uid,
      kubeObject: obj,
      customResourceDefinition: plural + '.' + group,
    };
  }

  return {
    id: obj.metadata.uid,
    kubeObject: obj,
  };
};

/**
 * Make an edge connecting two Kube objects
 */
export const makeKubeToKubeEdge = (from: KubeObject, to: KubeObject): GraphEdge => ({
  id: `${from.metadata.uid}-${to.metadata.uid}`,
  source: from.metadata.uid,
  target: to.metadata.uid,
});

/**
 * How long a single source is given to resolve before it's treated as
 * empty. Without this, a source whose watch/list never settles (e.g. an
 * API group that hangs or a CRD that never syncs) leaves its entry in
 * sourceData as `null` forever, which keeps the whole Map view's
 * aggregate isLoading stuck at true (see GraphSourceManager.isLoading),
 * even though every other source finished loading.
 */
export const SOURCE_LOADING_TIMEOUT_MS = 15000;

/**
 * Since we can't use hooks in a loop, we need to create a component for each source
 * that will load the data and pass it to the parent component.
 */
const SourceLoader = memo(
  ({
    useHook,
    onData,
    id,
  }: {
    useHook: () => MaybeNodesAndEdges;
    onData: (id: string, data: MaybeNodesAndEdges) => void;
    id: string;
  }) => {
    const data = useHook();

    useEffect(() => {
      onData(id, data);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id, data]);

    // Give this source a bounded amount of time to resolve. If it's still
    // null when the timeout fires, treat it as loaded-but-empty so that a
    // single hung source can't block the rest of the Map view from
    // rendering forever. If real data arrives later, the effect above
    // will still update it normally.
    useEffect(() => {
      if (data !== null) {
        return;
      }

      const timeout = setTimeout(() => {
        onData(id, { nodes: [], edges: [] });
      }, SOURCE_LOADING_TIMEOUT_MS);

      return () => clearTimeout(timeout);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id, data]);

    return null;
  }
);

/**
 * Computes a value from `deps` and updates it at most once per `throttleMs`.
 *
 * @param factory - Computes the value.
 * @param deps - The value is computed again when any of these change.
 * @param throttleMs - Minimum time between updates.
 * @param shouldSkipWait - Whether to replace the current value with the next one right away,
 * for a result that the user is waiting for.
 * @returns The latest value, up to `throttleMs` late.
 */
export default function useThrottledMemo<T>(
  factory: () => T,
  deps: any[],
  throttleMs: number,
  shouldSkipWait: (current: T, next: T) => boolean = () => false
): T {
  const [state, setState] = useState(factory);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const debouncedSetState = useCallback(throttle(setState, throttleMs), []);

  useEffect(() => {
    const next = factory();
    debouncedSetState(next);
    if (shouldSkipWait(state, next)) {
      debouncedSetState.flush();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return state;
}

export interface GraphSourceManagerProps {
  /** List of sources to load */
  sources: GraphSource[];
  /** Children to render */
  children: ReactNode;
  /** Relations between nodes */
  relations: Relation[];
}

/**
 * Loads data from all the sources
 */
export function GraphSourceManager({ sources, children, relations }: GraphSourceManagerProps) {
  const [sourceData, setSourceData] = useState(new Map<string, MaybeNodesAndEdges>());
  const [selectedSources, setSelectedSources] = useState(() => {
    const _selectedSources = new Set<string>();

    const step = (source: GraphSource) => {
      if (source.isEnabledByDefault ?? true) {
        _selectedSources.add(source.id);
        if ('sources' in source) {
          source.sources.forEach(step);
        }
      }
    };
    sources.map(step);
    return _selectedSources;
  });

  // Sources the user has turned off themselves. A source that arrives after the
  // manager has mounted, such as one gated on an availability probe, joins the default
  // selection only while the user has not turned its group off, and a source inside a
  // group the user has turned off stays off: turning a group off is a decision about
  // everything in it, including what is discovered later. Turning the group back on
  // records the opposite decision, so a source discovered afterwards is selected again.
  const touchedSources = useRef(new Set<string>());

  useEffect(() => {
    const arrived: string[] = [];

    const step = (source: GraphSource, ancestorTouched: boolean) => {
      if (!(source.isEnabledByDefault ?? true)) {
        return;
      }
      const touched = ancestorTouched || touchedSources.current.has(source.id);
      if (!touched) {
        arrived.push(source.id);
      }
      if ('sources' in source) {
        source.sources.forEach(child => step(child, touched));
      }
    };
    sources.forEach(source => step(source, false));

    setSelectedSources(selection => {
      const missing = arrived.filter(id => !selection.has(id));
      if (missing.length === 0) {
        return selection;
      }
      const next = new Set(selection);
      missing.forEach(id => next.add(id));
      return next;
    });
  }, [sources]);

  const toggleSelection = useCallback(
    (source: GraphSource) => {
      const isCurrentlySelected = (target: GraphSource): boolean =>
        'sources' in target
          ? target.sources.every(child => isCurrentlySelected(child))
          : selectedSources.has(target.id);
      // Record the decision this toggle makes, not just that the user touched the source:
      // turning a group off covers what is discovered later, and turning it back on must
      // lift that, or a late source would stay out for good.
      const turnedOff =
        'sources' in source
          ? source.sources.every(isCurrentlySelected)
          : isCurrentlySelected(source);
      const markTouched = (target: GraphSource) => {
        if (turnedOff) {
          touchedSources.current.add(target.id);
        } else {
          touchedSources.current.delete(target.id);
        }
        if ('sources' in target) {
          target.sources.forEach(markTouched);
        }
      };
      markTouched(source);

      setSelectedSources(selection => {
        const isSelected = (source: GraphSource): boolean =>
          'sources' in source ? source.sources.every(s => isSelected(s)) : selection.has(source.id);

        const deselectAll = (source: GraphSource) => {
          if ('sources' in source) {
            source.sources.forEach(deselectAll);
          } else {
            selection.delete(source.id);
          }
        };

        const selectAll = (source: GraphSource) => {
          if ('sources' in source) {
            source.sources.forEach(s => selectAll(s));
          } else {
            selection.add(source.id);
          }
        };

        if (!('sources' in source)) {
          // not a group, just toggle the selection
          if (selection.has(source.id)) {
            selection.delete(source.id);
          } else {
            selection.add(source.id);
          }
        } else {
          // if all children are selected, deselect them
          if (source.sources.every(isSelected)) {
            source.sources.forEach(deselectAll);
            selection.delete(source.id);
          } else {
            source.sources.forEach(selectAll);
          }
        }
        return new Set(selection);
      });
    },
    [selectedSources, setSelectedSources]
  );

  const onData = useCallback(
    (id: string, data: MaybeNodesAndEdges) => {
      setSourceData(map => {
        // Skip update if the data reference hasn't changed, avoiding a new Map
        // allocation that would trigger downstream useMemo recomputations.
        if (map.get(id) === data) return map;
        return new Map(map).set(id, data);
      });
    },
    [setSourceData]
  );

  const components = useMemo(() => {
    const allSources = getFlatSources(sources);

    return allSources
      .filter(it => selectedSources.has(it.id))
      .filter(it => 'useData' in it)
      .map(source => {
        return {
          props: {
            useHook: source.useData,
            onData: onData,
            key: source.id,
            id: source.id,
          },
        };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, selectedSources]);

  const contextValue = useThrottledMemo(
    () => {
      let nodes: GraphNode[] = [];
      let edges: GraphEdge[] = [];

      const enabledRelations = relations.filter(relation => {
        if (relation.toSource) {
          return selectedSources.has(relation.fromSource) && selectedSources.has(relation.toSource);
        }
        return selectedSources.has(relation.fromSource);
      });

      const nodesPerSource = new Map<string, GraphNode[]>();
      const selectedSourceIds = getFlatSources(sources)
        .filter(source => selectedSources.has(source.id))
        .map(source => source.id);

      selectedSourceIds.forEach(id => {
        const data = sourceData.get(id);

        const sourceGraph = deduplicateGraphElements(data?.nodes ?? [], data?.edges ?? []);

        if (data?.nodes) {
          nodes = nodes.concat(sourceGraph.nodes);
          nodesPerSource.set(id, sourceGraph.nodes);
        }
        if (data?.edges) {
          edges = edges.concat(sourceGraph.edges);
        }
      });

      const sourceGraph = deduplicateGraphElements(nodes, edges);
      nodes = sourceGraph.nodes;
      edges = sourceGraph.edges;

      // Build a UID → node index once, shared by all relations that provide
      // buildEdgesWithIndex. This avoids the O(fromNodes × allNodes) nested-loop
      // predicate scan for owner-reference relations, reducing them to
      // O(fromNodes × avgOwnerRefs) with O(1) Map lookups.
      let nodesByUid: Map<string, GraphNode> | null = null;
      const getNodesByUid = () => {
        if (!nodesByUid) {
          nodesByUid = new Map();
          for (const node of nodes) {
            const uid = node.kubeObject?.metadata?.uid;
            if (uid) {
              nodesByUid.set(uid, node);
            }
          }
        }
        return nodesByUid;
      };

      // Create edges based on Relations
      enabledRelations.forEach(relation => {
        const fromNodes = nodesPerSource.get(relation.fromSource) ?? [];

        // Use index-based edge builder when available (O(n) vs O(n²))
        if (relation.buildEdgesWithIndex) {
          const indexEdges = relation.buildEdgesWithIndex(fromNodes, getNodesByUid());
          for (const edge of indexEdges) {
            edges.push(edge);
          }
          return;
        }

        const toNodes = relation.toSource ? nodesPerSource.get(relation.toSource) ?? [] : nodes;

        fromNodes.forEach(from => {
          toNodes.forEach(to => {
            if (relation.predicate(from, to)) {
              edges.push({
                label: relation.label,
                ...relation.edgeAttributes?.(from, to),
                // Structural fields are authoritative and must win over a relation's
                // edgeAttributes: otherwise a Partial<GraphEdge> that (accidentally or
                // not) sets id/source/target could corrupt deduplication or topology.
                id: from.id + '-' + to.id + '-' + relation.id,
                source: from.id,
                target: to.id,
              });
            }
          });
        });
      });

      // Only the sources that still exist count: a group can disappear while its sources are
      // selected and loading, such as Devices once no selected cluster serves its API.
      const isLoading =
        sourceData.size === 0 || selectedSourceIds.some(id => sourceData.get(id) === null);

      return {
        nodes,
        edges: deduplicateGraphEdges(edges),
        toggleSelection,
        setSelectedSources,
        selectedSources,
        sourceData,
        isLoading,
      };
    },
    [sources, selectedSources, sourceData, setSelectedSources, relations],
    1000,
    // The throttle is for live updates. Show right away that sources are loading, and the
    // graph once the last one is done. Without the former, a reload that is over before the
    // next update would look like a live update.
    (current, next) => current.isLoading !== next.isLoading
  );

  return (
    <>
      {components.map(it => (
        <SourceLoader {...it.props} key={it.props.key} />
      ))}
      <Context.Provider value={contextValue}>{children}</Context.Provider>
    </>
  );
}
