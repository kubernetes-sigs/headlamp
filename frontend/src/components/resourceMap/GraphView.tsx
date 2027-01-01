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

import '@xyflow/react/dist/base.css';
import './GraphView.css';
import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import { Theme } from '@mui/material/styles';
import { styled } from '@mui/material/styles';
import ThemeProvider from '@mui/system/ThemeProvider';
import { Edge, Node, Panel, ReactFlowProvider } from '@xyflow/react';
import {
  ReactNode,
  StrictMode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useHistory } from 'react-router';
import Namespace from '../../lib/k8s/namespace';
import K8sNode from '../../lib/k8s/node';
import { useTypedSelector } from '../../redux/hooks';
import { selectEffectiveSettings } from '../../settings/useAdminSettings';
import { Activity } from '../activity/Activity';
import { NamespacesAutocomplete } from '../common/NamespacesAutocomplete';
import { MAP_PERFORMANCE_FEATURES_ENABLED } from './config';
import { filterGraph, filterGraphIncremental, GraphFilter } from './graph/graphFiltering';
import { getGraphForNamespaceSelection } from './graph/graphForNamespaceSelection';
import {
  collapseGraph,
  findGroupContaining,
  getGraphSize,
  GroupBy,
  groupGraph,
} from './graph/graphGrouping';
import { detectGraphChanges, shouldUseIncrementalUpdate } from './graph/graphIncrementalUpdate';
import { applyGraphLayout } from './graph/graphLayout';
import { makeGraphLookup } from './graph/graphLookup';
import { forEachNode, GraphEdge, GraphNode, GraphSource, Relation } from './graph/graphModel';
import {
  EXTREME_SIMPLIFICATION_THRESHOLD,
  EXTREME_SIMPLIFIED_NODE_LIMIT,
  SIMPLIFICATION_THRESHOLD,
  SIMPLIFIED_NODE_LIMIT,
  simplifyGraph,
} from './graph/graphSimplification';
import { defaultGraphHeight } from './graphConstants';
import { GraphControlButton } from './GraphControls';
import { GraphRenderer } from './GraphRenderer';
import { FullGraphContext, GraphViewContext } from './graphViewContext';
import { GraphViewDefinitions } from './GraphViewDefinitions';
import { PerformanceStats } from './PerformanceStats';
import { SelectionBreadcrumbs } from './SelectionBreadcrumbs';
import { GraphSourceManager, useSources } from './sources/GraphSources';
import { GraphSourcesView } from './sources/GraphSourcesView';
import { useGraphViewport } from './useGraphViewport';
import { useQueryParamsState } from './useQueryParamsState';
import { useSyncNamespaceParam } from './useSyncNamespaceParam';

// Re-exported here for backwards compatibility with existing consumers that
// imported these from GraphView.tsx. The actual definitions live in
// graphViewContext.tsx to avoid a circular import with the node renderers.
export {
  FullGraphContext,
  GraphViewContext,
  useFullGraphContext,
  useNode,
} from './graphViewContext';
export { useGraphView } from './graphViewContext';

export interface GraphViewProps {
  /** Height of the Map */
  height?: string;
  /** ID of a node to select by default */
  defaultNodeSelection?: string;
  /**
   * List of Graph Source to display
   *
   * See {@link GraphSource} for more information
   */
  defaultSources?: GraphSource[];
  /**
   * List of Graph Relations to display
   *
   * See {@link GraphSource} for more information
   */
  defaultRelations?: Relation[];

  /** Default filters to apply */
  defaultFilters?: GraphFilter[];

  /**
   * Add the graph sources that plugins registered globally to `defaultSources`.
   *
   * Set it to false to render only the sources passed in `defaultSources`.
   * Defaults to true.
   */
  includePluginSources?: boolean;
}

const defaultFiltersValue: GraphFilter[] = [];

interface GraphViewInternalProps extends Omit<GraphViewProps, 'defaultSources'> {
  sources: GraphSource[];
}

const ChipGroup = styled(Box)({
  display: 'flex',

  '.MuiChip-root': {
    borderRadius: 0,
  },
  '.MuiChip-root:first-child': {
    borderRadius: '16px 0 0 16px',
  },
  '.MuiChip-root:last-child': {
    borderRadius: '0 16px 16px 0',
  },
});

function GraphViewContent({
  height,
  defaultNodeSelection,
  sources,
  defaultFilters = defaultFiltersValue,
}: GraphViewInternalProps) {
  const { t } = useTranslation();

  // List of selected namespaces
  const namespaces = useTypedSelector(state => state.filter).namespaces;

  // Sync namespace and URL
  useSyncNamespaceParam();

  // Filters
  const [hasErrorsFilter, setHasErrorsFilter] = useState(false);

  // Incremental update toggle - allows comparing performance
  const [useIncrementalUpdates, setUseIncrementalUpdates] = useState(true);

  // Graph simplification state
  const [simplificationEnabled, setSimplificationEnabled] = useState(true);

  // Grouping state
  const [groupBy, setGroupBy] = useQueryParamsState<GroupBy | undefined>('group', 'namespace');

  // Keep track if user moved the viewport
  const viewportMovedRef = useRef(false);

  // ID of the selected Node, undefined means nothing is selected
  const [selectedNodeId, _setSelectedNodeId] = useQueryParamsState<string | undefined>(
    'node',
    defaultNodeSelection
  );
  const setSelectedNodeId = useCallback(
    (id: string | undefined) => {
      _setSelectedNodeId(id === 'root' ? undefined : id);
    },
    [_setSelectedNodeId]
  );

  // The details panel and the ?node= history entry are two views of the same selection,
  // so keep them in sync: closing the panel pops the entry that opened it, and popping it
  // (Back) closes the panel. Without this, Back only cleared the highlight of an
  // already-closed panel and looked like a no-op.
  const history = useHistory();
  // A taskbar click minimizes the panel instead of removing it, which counts as closed too.
  const panelState = useTypedSelector(state => {
    const panel = selectedNodeId ? state.activity.activities[selectedNodeId] : undefined;
    return !panel ? 'closed' : panel.minimized ? 'minimized' : 'open';
  });
  const isPanelOpen = panelState === 'open';
  const panelNodeId = useRef<string | undefined>(undefined);
  // Key of the ?node= entry opening the panel pushed. None when the node came from a
  // direct link or was already selected, and popping then would leave the Map.
  const panelEntryKey = useRef<string | undefined>(undefined);
  // A minimized panel stays in the taskbar, so clearing its selection must not close it.
  const keepActivityId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (isPanelOpen) {
      if (panelNodeId.current !== selectedNodeId) {
        panelNodeId.current = selectedNodeId;
        panelEntryKey.current = history.action === 'PUSH' ? history.location.key : undefined;
      }
      return;
    }
    const closedId = panelNodeId.current;
    panelNodeId.current = undefined;
    // Panel closed while its node is still selected: undo the selection too.
    // A different selection means history already moved, so leave it alone.
    if (closedId && closedId === selectedNodeId) {
      if (panelState === 'minimized') {
        keepActivityId.current = closedId;
      }
      // Only pop the entry when it is still current, so newer Map changes such as
      // Group By survive; otherwise drop the node in place.
      if (panelEntryKey.current && panelEntryKey.current === history.location.key) {
        history.goBack();
      } else {
        _setSelectedNodeId(undefined, { replace: true });
      }
    }
  }, [isPanelOpen, panelState, selectedNodeId, history, _setSelectedNodeId]);

  const prevSelectedNodeId = useRef(selectedNodeId);
  useEffect(() => {
    const prevId = prevSelectedNodeId.current;
    prevSelectedNodeId.current = selectedNodeId;
    if (prevId && prevId !== selectedNodeId) {
      if (keepActivityId.current === prevId) {
        keepActivityId.current = undefined;
      } else {
        Activity.close(prevId);
      }
    }
  }, [selectedNodeId]);

  // Expand all groups state
  const [expandAll, setExpandAll] = useState(false);

  // Performance stats visibility
  const [showPerformanceStats, setShowPerformanceStats] = useState(false);
  // Expand by Default
  const expandLargeGraph = useTypedSelector(
    state => selectEffectiveSettings(state).expandLargeGraph
  );

  // Load source data
  const { nodes, edges, selectedSources, sourceData, isLoading, toggleSelection } = useSources();

  // Track previous graph state for incremental update detection.
  // When only a small fraction of nodes change (e.g., WebSocket updates),
  // incremental filtering avoids reprocessing the entire graph.
  const prevNodesRef = useRef<GraphNode[]>([]);
  const prevEdgesRef = useRef<GraphEdge[]>([]);
  const prevFilteredGraphRef = useRef<{ nodes: GraphNode[]; edges: GraphEdge[] }>({
    nodes: [],
    edges: [],
  });
  // Track active filters to detect filter changes (forces full recompute)
  // When filters change, incremental update would give wrong results
  const prevFiltersRef = useRef<string>('');

  // Graph with applied layout, has sizes and positions for all elements.
  // Undefined from when sources start loading until the loaded graph has its first layout.
  const [layoutedGraph, setLayoutedGraph] = useState<{ nodes: Node[]; edges: Edge[] }>();

  // Build the merged filter array from defaultFilters + user-selected filters.
  // Shared between the useMemo (for filtering) and useLayoutEffect (for prevFiltersRef).
  const buildFilters = useCallback((): GraphFilter[] => {
    const filters: GraphFilter[] = [...defaultFilters];
    if (hasErrorsFilter) {
      filters.push({ type: 'hasErrors' });
    }
    if (namespaces?.size > 0) {
      filters.push({ type: 'namespace', namespaces });
    }
    return filters;
  }, [defaultFilters, hasErrorsFilter, namespaces]);

  // Compute a stable JSON signature for a filters array (normalizes Set→sorted array).
  const computeFilterSig = useCallback(
    (filters: GraphFilter[]): string =>
      JSON.stringify(
        filters.map(filter => {
          if (filter.type === 'namespace') {
            return { type: 'namespace', namespaces: Array.from(filter.namespaces).sort() };
          }
          if (filter.type === 'namespaceCluster') {
            return {
              type: 'namespaceCluster',
              namespaceRefs: Array.from(filter.namespaceRefs).sort(),
            };
          }
          return filter;
        })
      ),
    []
  );

  // Apply filters BEFORE simplification to ensure accuracy.
  // Order matters: filter first (accuracy) → simplify second (performance).
  //
  // INCREMENTAL UPDATE OPTIMIZATION (for WebSocket updates):
  // - Detects what changed between previous and current data
  // - If <20% changed AND incremental enabled: processes only changed nodes
  // - If >20% changed OR incremental disabled: full reprocessing
  // Use the Performance Stats panel to observe actual speedups on your data.
  const filteredGraph = useMemo(() => {
    const perfStart = performance.now();

    // Build current filters (shared helper for consistency with useLayoutEffect)
    const filters = buildFilters();

    let result: { nodes: GraphNode[]; edges: GraphEdge[] } = { nodes: [], edges: [] };
    let usedIncremental = false;

    // Create filter signature from the full filters array (including defaultFilters)
    // to detect filter changes. If filters change, incremental update would give wrong results.
    const currentFilterSig = computeFilterSig(filters);

    // Try incremental update if enabled and we have previous data and filters unchanged
    if (
      useIncrementalUpdates &&
      prevNodesRef.current.length > 0 &&
      currentFilterSig === prevFiltersRef.current
    ) {
      const changes = detectGraphChanges(prevNodesRef.current, prevEdgesRef.current, nodes, edges);

      if (
        shouldUseIncrementalUpdate(changes) &&
        // Incremental filtering can expand an existing related-node closure,
        // but deletions or edge topology changes may require shrinking it.
        changes.deletedNodes.size === 0 &&
        changes.addedEdges.size === 0 &&
        changes.deletedEdges.size === 0
      ) {
        // Use incremental filtering (87-92% faster for small node-only changes).
        // Filter and topology changes use a full recompute for correctness.
        result = filterGraphIncremental(
          prevFilteredGraphRef.current.nodes,
          prevFilteredGraphRef.current.edges,
          changes.addedNodes,
          changes.modifiedNodes,
          changes.deletedNodes,
          nodes,
          edges,
          filters
        );
        usedIncremental = true;
      }
    }

    // Fall back to full filtering if incremental not used
    if (!usedIncremental) {
      result = filterGraph(nodes, edges, filters);
    }

    const totalTime = performance.now() - perfStart;

    // Only log to console if debug flag is set
    if (typeof window !== 'undefined' && (window as any).__HEADLAMP_DEBUG_PERFORMANCE__) {
      console.log(
        `[ResourceMap Performance] filteredGraph useMemo: ${totalTime.toFixed(2)}ms ` +
          `(${usedIncremental ? 'INCREMENTAL' : 'FULL'} processing)`
      );
    }

    return result;
  }, [nodes, edges, buildFilters, computeFilterSig, useIncrementalUpdates]);

  // Update refs after render is committed to avoid issues with React 18 concurrent rendering.
  // In concurrent mode, renders can be restarted or discarded, so mutating refs during render
  // (inside useMemo) can lead to incorrect incremental comparisons.
  useLayoutEffect(() => {
    prevNodesRef.current = nodes;
    prevEdgesRef.current = edges;
    prevFilteredGraphRef.current = filteredGraph;
    // Keep this filter signature in sync with the one computed in useMemo above
    // using the same shared helpers.
    prevFiltersRef.current = computeFilterSig(buildFilters());
  }, [filteredGraph, nodes, edges, buildFilters, computeFilterSig]);

  // Simplify graph if it's too large for the browser to render efficiently.
  // Error nodes are always preserved (high priority scoring).
  // Trade-off: intentional information loss, but user has a toggle control.
  const simplifiedGraph = useMemo(() => {
    const shouldSimplify =
      simplificationEnabled && filteredGraph.nodes.length > SIMPLIFICATION_THRESHOLD;

    // Use more aggressive simplification for extreme graphs
    const isExtremeGraph = filteredGraph.nodes.length > EXTREME_SIMPLIFICATION_THRESHOLD;
    const maxNodes = isExtremeGraph ? EXTREME_SIMPLIFIED_NODE_LIMIT : SIMPLIFIED_NODE_LIMIT;

    return simplifyGraph(filteredGraph.nodes, filteredGraph.edges, {
      enabled: shouldSimplify,
      maxNodes,
    });
  }, [filteredGraph, simplificationEnabled]);

  // Group the graph
  const [allNamespaces] = Namespace.useList();
  const [allNodes] = K8sNode.useList();

  const activeNamespaces = groupBy === 'namespace' ? allNamespaces : undefined;
  const activeNodes = groupBy === 'node' ? allNodes : undefined;
  const graphForGrouping = useMemo(
    () =>
      getGraphForNamespaceSelection(
        filteredGraph,
        simplifiedGraph,
        activeNamespaces ?? [],
        selectedNodeId
      ),
    [filteredGraph, simplifiedGraph, activeNamespaces, selectedNodeId]
  );

  const { visibleGraph, fullGraph } = useMemo(() => {
    const perfStart = performance.now();
    const graph = groupGraph(graphForGrouping.nodes, graphForGrouping.edges, {
      groupBy,
      namespaces: activeNamespaces ?? [],
      k8sNodes: activeNodes ?? [],
    });

    const collapseStart = performance.now();
    const visibleGraph = collapseGraph(graph, { selectedNodeId, expandAll, expandLargeGraph });
    const collapseTime = performance.now() - collapseStart;

    const totalTime = performance.now() - perfStart;

    // Only log to console if debug flag is set
    if (typeof window !== 'undefined' && (window as any).__HEADLAMP_DEBUG_PERFORMANCE__) {
      console.log(
        `[ResourceMap Performance] grouping useMemo: ${totalTime.toFixed(
          2
        )}ms (collapse: ${collapseTime.toFixed(2)}ms)`
      );
    }

    return { visibleGraph, fullGraph: graph };
  }, [
    graphForGrouping,
    groupBy,
    selectedNodeId,
    expandAll,
    activeNamespaces,
    expandLargeGraph,
    activeNodes,
  ]);

  const viewport = useGraphViewport();

  useEffect(() => {
    // Drop the previous layout, or it would show again while the loaded graph is being laid out
    if (isLoading) setLayoutedGraph(undefined);

    // The layout of a graph that is still loading is never shown. It only warms up the layout
    // worker, which gets the loaded graph on screen sooner.
    let isCurrent = !isLoading;
    applyGraphLayout(visibleGraph, viewport.aspectRatio).then(
      layout => {
        if (!isCurrent) return;

        setLayoutedGraph(layout);

        // Only fit bounds when user hasn't moved viewport manually
        if (!viewportMovedRef.current) {
          viewport.updateViewport({ nodes: layout.nodes });
        }
      },
      error => {
        console.error('Failed to lay out the graph', error);
        // Without a layout the loader would never go away
        if (isCurrent) setLayoutedGraph(current => current ?? { nodes: [], edges: [] });
      }
    );

    return () => {
      isCurrent = false;
    };
  }, [isLoading, visibleGraph, viewport]);

  // Reset after view change
  useLayoutEffect(() => {
    viewportMovedRef.current = false;
  }, [selectedNodeId, groupBy, expandAll, expandLargeGraph]);

  const selectedGroup = useMemo(() => {
    if (selectedNodeId) {
      return findGroupContaining(visibleGraph, selectedNodeId, true);
    }
  }, [selectedNodeId, visibleGraph]);

  const graphSize = getGraphSize(visibleGraph);
  useEffect(() => {
    if (expandAll && graphSize > 50) {
      setExpandAll(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphSize]);

  const contextValue = useMemo(
    () => ({ nodeSelection: selectedNodeId, setNodeSelection: setSelectedNodeId }),
    [selectedNodeId, setSelectedNodeId]
  );

  const fullGraphContext = useMemo(() => {
    const perfStart = performance.now();
    let nodes: GraphNode[] = [];
    let edges: GraphEdge[] = [];

    forEachNode(visibleGraph, node => {
      if (node.nodes) {
        nodes = nodes.concat(node.nodes);
      }
      if (node.edges) {
        edges = edges.concat(node.edges);
      }
    });

    const lookupStart = performance.now();
    const lookup = makeGraphLookup(nodes, edges);
    const lookupTime = performance.now() - lookupStart;

    const totalTime = performance.now() - perfStart;

    // Only log to console if debug flag is set
    if (typeof window !== 'undefined' && (window as any).__HEADLAMP_DEBUG_PERFORMANCE__) {
      console.log(
        `[ResourceMap Performance] fullGraphContext useMemo: ${totalTime.toFixed(
          2
        )}ms (lookup: ${lookupTime.toFixed(2)}ms, nodes: ${nodes.length}, edges: ${edges.length})`
      );
    }

    return {
      fullGraph,
      visibleGraph,
      lookup,
    };
  }, [fullGraph, visibleGraph]);

  return (
    <GraphViewContext.Provider value={contextValue}>
      <FullGraphContext.Provider value={fullGraphContext}>
        <Box
          sx={{
            position: 'relative',
            height: height ?? defaultGraphHeight,
            display: 'flex',
            flexDirection: 'row',
            flex: 1,
          }}
        >
          <CustomThemeProvider>
            <Box
              sx={{
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                position: 'relative',
                flexGrow: 1,
                background: '#00000002',
              }}
            >
              <Box
                padding={2}
                pb={0}
                display="flex"
                gap={1}
                alignItems="center"
                mb={1}
                flexWrap="wrap"
              >
                <NamespacesAutocomplete />

                <GraphSourcesView
                  sources={sources}
                  selectedSources={selectedSources}
                  toggleSource={toggleSelection}
                  sourceData={sourceData ?? new Map()}
                />
                <Box sx={{ fontSize: '14px', marginLeft: 1 }}>{t('Group By')}</Box>
                <ChipGroup>
                  {namespaces.size !== 1 && (
                    <ChipToggleButton
                      label={t('Namespace')}
                      isActive={groupBy === 'namespace'}
                      onClick={() => setGroupBy(groupBy === 'namespace' ? undefined : 'namespace')}
                    />
                  )}
                  <ChipToggleButton
                    label={t('Instance')}
                    isActive={groupBy === 'instance'}
                    onClick={() => setGroupBy(groupBy === 'instance' ? undefined : 'instance')}
                  />
                  <ChipToggleButton
                    label={t('Node')}
                    isActive={groupBy === 'node'}
                    onClick={() => setGroupBy(groupBy === 'node' ? undefined : 'node')}
                  />
                </ChipGroup>
                <ChipToggleButton
                  label={t('Status: Error or Warning')}
                  isActive={hasErrorsFilter}
                  onClick={() => setHasErrorsFilter(!hasErrorsFilter)}
                />

                {filteredGraph.nodes.length > SIMPLIFICATION_THRESHOLD && (
                  <ChipToggleButton
                    label={t('Simplify ({{count}} most important)', {
                      count:
                        filteredGraph.nodes.length > EXTREME_SIMPLIFICATION_THRESHOLD
                          ? EXTREME_SIMPLIFIED_NODE_LIMIT
                          : SIMPLIFIED_NODE_LIMIT,
                    })}
                    isActive={simplificationEnabled}
                    onClick={() => setSimplificationEnabled(!simplificationEnabled)}
                  />
                )}

                {simplifiedGraph.simplified && (
                  <Chip
                    label={t('Showing {{shown}} of {{total}} nodes', {
                      shown: simplifiedGraph.nodes.length,
                      total: filteredGraph.nodes.length,
                    })}
                    size="small"
                    color="warning"
                    variant="outlined"
                  />
                )}

                {MAP_PERFORMANCE_FEATURES_ENABLED && (
                  <ChipToggleButton
                    label={t('Incremental Updates')}
                    isActive={useIncrementalUpdates}
                    onClick={() => setUseIncrementalUpdates(!useIncrementalUpdates)}
                  />
                )}

                {graphSize < 50 && (
                  <ChipToggleButton
                    label={t('Expand All')}
                    isActive={expandAll}
                    onClick={() => setExpandAll(it => !it)}
                  />
                )}

                {MAP_PERFORMANCE_FEATURES_ENABLED && (
                  <ChipToggleButton
                    label={t('Performance Stats')}
                    isActive={showPerformanceStats}
                    onClick={() => setShowPerformanceStats(!showPerformanceStats)}
                  />
                )}
              </Box>

              <div style={{ flexGrow: 1 }}>
                <GraphRenderer
                  nodes={layoutedGraph?.nodes ?? []}
                  edges={layoutedGraph?.edges ?? []}
                  isLoading={isLoading || !layoutedGraph}
                  onMove={e => {
                    if (e === null) return;
                    viewportMovedRef.current = true;
                  }}
                  controlActions={
                    <>
                      <GraphControlButton
                        title={t('Fit to screen')}
                        onClick={() => viewport.updateViewport({ mode: 'fit' })}
                      >
                        <Icon icon="mdi:fit-to-screen" />
                      </GraphControlButton>
                      <GraphControlButton
                        title={t('Zoom to 100%')}
                        onClick={() => viewport.updateViewport({ mode: '100%' })}
                      >
                        100%
                      </GraphControlButton>
                    </>
                  }
                >
                  <Panel position="top-left">
                    {selectedGroup && (
                      <SelectionBreadcrumbs
                        graph={fullGraph}
                        selectedNodeId={selectedNodeId}
                        onNodeClick={id => setSelectedNodeId(id)}
                      />
                    )}
                  </Panel>
                </GraphRenderer>
              </div>
            </Box>
          </CustomThemeProvider>

          {MAP_PERFORMANCE_FEATURES_ENABLED && showPerformanceStats && (
            <PerformanceStats
              visible={showPerformanceStats}
              onToggle={() => setShowPerformanceStats(false)}
            />
          )}
        </Box>
      </FullGraphContext.Provider>
    </GraphViewContext.Provider>
  );
}

function ChipToggleButton({
  label,
  isActive,
  onClick,
}: {
  label: string;
  isActive?: boolean;
  icon?: ReactNode;
  onClick: () => void;
}): ReactNode {
  return (
    <Chip
      label={label}
      color={isActive ? 'primary' : undefined}
      variant={isActive ? 'filled' : 'outlined'}
      icon={isActive ? <Icon icon="mdi:check" /> : undefined}
      onClick={onClick}
      sx={{
        lineHeight: '2',
      }}
    />
  );
}

function CustomThemeProvider({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider
      theme={(outer: Theme) => ({
        ...outer,
        palette:
          outer?.palette?.mode === 'light'
            ? {
                ...outer.palette,
                primary: {
                  main: '#555',
                  contrastText: '#fff',
                  light: '#666',
                  dark: '#444',
                },
              }
            : {
                ...outer.palette,
                primary: {
                  main: '#fafafa',
                  contrastText: '#444',
                  light: '#fff',
                  dark: '#f0f0f0',
                },
              },
        components: {},
      })}
    >
      {children}
    </ThemeProvider>
  );
}

function GraphViewWithDefinitions({
  props,
  sources: propsSources,
  relations,
}: {
  props: GraphViewProps;
  sources: GraphSource[];
  relations: Relation[];
}) {
  // Load plugin defined sources
  const pluginGraphSources = useTypedSelector(state => state.graphView.graphSources);

  const includePluginSources = props.includePluginSources ?? true;
  const sources = useMemo(
    () => (includePluginSources ? [...propsSources, ...pluginGraphSources] : propsSources),
    [propsSources, pluginGraphSources, includePluginSources]
  );

  return (
    <StrictMode>
      <ReactFlowProvider>
        <GraphSourceManager sources={sources} relations={relations}>
          <GraphViewContent {...props} sources={sources} />
        </GraphSourceManager>
      </ReactFlowProvider>
    </StrictMode>
  );
}

/**
 * Renders a map of Kubernetes resources and their relationships.
 *
 * Sources and relations are discovered only when their corresponding default
 * is omitted. Passing an explicit array, including an empty array, skips that
 * definition's discovery hooks.
 *
 * @param props - Graph display options and optional definition overrides.
 * @param props.height - CSS height of the map container.
 * @param props.defaultNodeSelection - ID of the node selected on first render.
 * @param props.defaultSources - Sources to use instead of built-in discovery.
 * @param props.defaultRelations - Relations to use instead of built-in discovery.
 * @param props.defaultFilters - Filters applied before user-selected filters.
 * @param props.includePluginSources - Set to false to leave out sources registered by plugins.
 * @returns The rendered Kubernetes resource map.
 */
export function GraphView(props: GraphViewProps) {
  return (
    <GraphViewDefinitions
      defaultSources={props.defaultSources}
      defaultRelations={props.defaultRelations}
    >
      {({ sources, relations }) => (
        <GraphViewWithDefinitions props={props} sources={sources} relations={relations} />
      )}
    </GraphViewDefinitions>
  );
}
