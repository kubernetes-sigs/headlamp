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

import Box from '@mui/material/Box';
import { createContext, useContext, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { KubeMetrics } from '../../lib/k8s/cluster';
import Node from '../../lib/k8s/node';
import { getResourceMetrics } from '../../lib/util';
import { HoverInfoLabel, StatusLabel } from '../common/Label';
import ResourceListView from '../common/Resource/ResourceListView';
import { UsageBarChart } from './Charts';
import { NodeReadyLabel } from './Details';
import UpgradeVisualizationPanel from './UpgradeVisualizationPanel';
import { formatTaint, isNodeCordoned, NodeTaintsLabel } from './utils';

export function filterNode(node: Node, search: string) {
  const lowerSearch = search.trim().toLowerCase();
  const isReady = !!node.status?.conditions?.find(
    condition => condition.type === 'Ready' && condition.status === 'True'
  );
  const isCordoned = isNodeCordoned(node);

  if (lowerSearch === 'ready' || lowerSearch === 'schedulable') {
    return isReady && !isCordoned;
  }
  // Ready cordoned nodes, matching the cluster chart's Cordoned slice (not-ready ones count as NotReady).
  // Drained nodes are also cordoned, so they are listed too.
  if (lowerSearch === 'cordoned') {
    return isReady && isCordoned;
  }
  if (lowerSearch === 'notready' || lowerSearch === 'not ready' || lowerSearch === 'not-ready') {
    return !isReady;
  }
  return undefined;
}

/**
 * The table keeps its cells while their value and row are unchanged, so a cell cannot get new
 * metrics from the column definition. It reads them from this context instead, which reaches it
 * whenever they change.
 */
const NodeMetricsContext = createContext<{
  metricsByName: ReadonlyMap<string, KubeMetrics[]>;
  noMetrics: boolean;
}>({ metricsByName: new Map(), noMetrics: false });

function NodeUsageBar({ node, resourceType }: { node: Node; resourceType: 'cpu' | 'memory' }) {
  const { metricsByName, noMetrics } = useContext(NodeMetricsContext);

  return (
    <UsageBarChart
      node={node}
      nodeMetrics={metricsByName.get(node.getName()) ?? null}
      resourceType={resourceType}
      noMetrics={noMetrics}
    />
  );
}

export default function NodeList() {
  const [nodeMetrics, metricsError] = Node.useMetrics();
  const { items } = Node.useList();
  const { t } = useTranslation(['glossary', 'translation']);

  const noMetrics = metricsError?.status === 404;
  const metricsByName = useMemo(() => {
    const index = new Map<string, KubeMetrics[]>();
    for (const sample of nodeMetrics ?? []) {
      const name = sample.metadata.name;
      // Preserve the first matching sample, as getResourceMetrics does.
      if (!index.has(name)) {
        index.set(name, [sample]);
      }
    }
    return index;
  }, [nodeMetrics]);
  const metricsContext = useMemo(() => ({ metricsByName, noMetrics }), [metricsByName, noMetrics]);

  const hasNodePools = useMemo(() => {
    if (!items || items.length === 0) return false;
    return items.some(node => node.getNodePool() !== '');
  }, [items]);

  return (
    <NodeMetricsContext.Provider value={metricsContext}>
      <ResourceListView
        title={t('Nodes')}
        resourceClass={Node}
        searchFilter={filterNode}
        reflectInURL="nodes"
        headerProps={{
          noNamespaceFilter: true,
        }}
        columns={[
          'name',
          'cluster',
          {
            id: 'cpu',
            label: t('CPU'),
            gridTemplate: 'min-content',
            disableFiltering: true,
            getValue: node => {
              const [used] = getResourceMetrics(
                node,
                metricsByName.get(node.getName()) ?? [],
                'cpu'
              );
              return used;
            },
            render: node => <NodeUsageBar node={node} resourceType="cpu" />,
          },
          {
            id: 'memory',
            label: t('Memory'),
            disableFiltering: true,
            getValue: node => {
              const [used] = getResourceMetrics(
                node,
                metricsByName.get(node.getName()) ?? [],
                'memory'
              );
              return used;
            },
            render: node => <NodeUsageBar node={node} resourceType="memory" />,
          },
          {
            id: 'ready',
            label: t('translation|Ready'),
            filterVariant: 'multi-select',
            getValue: node => {
              const isReady = !!node.status.conditions?.find(
                condition => condition.type === 'Ready' && condition.status === 'True'
              );
              return isReady ? t('translation|Yes') : t('translation|No');
            },
            render: node => (
              <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center', flexWrap: 'wrap' }}>
                <NodeReadyLabel node={node} />
                {isNodeCordoned(node) && (
                  <StatusLabel status="warning">{t('translation|Cordoned')}</StatusLabel>
                )}
              </Box>
            ),
          },
          {
            id: 'taints',
            label: t('translation|Taints'),
            getValue: node => node.spec?.taints?.map(taint => formatTaint(taint))?.join(', '),
            render: (item: Node) => <NodeTaintsLabel node={item} />,
          },
          {
            id: 'roles',
            label: t('Roles'),
            gridTemplate: 'minmax(150px, .5fr)',
            getValue: node => {
              return Object.keys(node.metadata.labels ?? {})
                .filter((t: String) => t.startsWith('node-role.kubernetes.io/'))
                .map(t => t.replace('node-role.kubernetes.io/', ''))
                .join(', ');
            },
          },
          ...(hasNodePools
            ? [
                {
                  id: 'nodePool',
                  label: t('Node Pool'),
                  gridTemplate: 'minmax(150px, .5fr)',
                  getValue: (node: Node) => node.getNodePool(),
                  filterVariant: 'multi-select' as const,
                },
              ]
            : []),
          {
            id: 'internalIP',
            label: t('translation|Internal IP'),
            getValue: node => node.getInternalIP(),
            copyable: true,
          },
          {
            id: 'externalIP',
            label: t('External IP'),
            getValue: node => node.getExternalIP() || '',
            render: node => node.getExternalIP() || t('translation|None'),
            copyable: true,
          },
          {
            id: 'version',
            label: t('translation|Version'),
            gridTemplate: 'minmax(150px, .5fr)',
            getValue: node => node.status.nodeInfo?.kubeletVersion,
            filterVariant: 'multi-select',
          },
          {
            id: 'software',
            label: t('translation|Software'),
            gridTemplate: 'minmax(200px, 1.5fr)',
            getValue: node => node.status.nodeInfo?.operatingSystem,
            render: node => {
              if (node.status.nodeInfo === undefined) {
                return <></>;
              }
              let osIcon = 'mdi:desktop-classic';
              if (node.status.nodeInfo.operatingSystem === 'linux') {
                osIcon = 'mdi:linux';
              } else if (node.status.nodeInfo.operatingSystem === 'windows') {
                osIcon = 'mdi:microsoft-windows';
              }

              return (
                <>
                  <HoverInfoLabel
                    label={node.status.nodeInfo.osImage}
                    hoverInfo={t('OS image')}
                    labelProps={{ variant: 'body2' }}
                    iconPosition="start"
                    icon={osIcon}
                  />
                  {node.status.nodeInfo.kernelVersion && (
                    <HoverInfoLabel
                      label={node.status.nodeInfo.kernelVersion}
                      hoverInfo={t('Kernel version')}
                      labelProps={{ variant: 'body2' }}
                      iconPosition="start"
                      icon="mdi:nut"
                    />
                  )}
                  <HoverInfoLabel
                    label={node.status.nodeInfo.containerRuntimeVersion}
                    hoverInfo={t('Container Runtime')}
                    labelProps={{ variant: 'body2' }}
                    iconPosition="start"
                    icon="mdi:train-car-container"
                  />
                </>
              );
            },
            show: false,
          },
          'labels',
          'age',
        ]}
      />
      <UpgradeVisualizationPanel />
    </NodeMetricsContext.Provider>
  );
}
