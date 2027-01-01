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

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Fade from '@mui/material/Fade';
import { TFunction } from 'i18next';
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import { DEFAULT_LIST_LIMIT } from '../../lib/k8s/api/v2/useKubeObjectList';
import { KubeContainer, KubeContainerStatus } from '../../lib/k8s/cluster';
import Pod from '../../lib/k8s/pod';
import { METRIC_REFETCH_INTERVAL_MS, PodMetrics } from '../../lib/k8s/PodMetrics';
import { parseCpu, parseRam, unparseCpu, unparseRam } from '../../lib/units';
import { localeDate, timeAgo } from '../../lib/util';
import { useNamespaces } from '../../redux/filterSlice';
import { HeadlampEventType, useEventCallback } from '../../redux/headlampEventSlice';
import { CreateResourceButton } from '../common';
import { StatusLabel, StatusLabelProps } from '../common/Label';
import Link from '../common/Link';
import ResourceListView from '../common/Resource/ResourceListView';
import { useThrottle } from '../common/Resource/ResourceTable';
import { useIdentityFilteredItems } from '../common/Resource/useIdentityFilteredItems';
import { SimpleTableProps } from '../common/SimpleTable';
import { TooltipIcon } from '../common/Tooltip';
import LightTooltip from '../common/Tooltip/TooltipLight';

function getPodStatus(pod: Pod) {
  const phase = pod.status?.phase;
  let status: StatusLabelProps['status'] = '';

  if (phase === 'Failed') {
    status = 'error';
  } else if (phase === 'Succeeded' || phase === 'Running') {
    const readyCondition = (pod.status?.conditions || []).find(
      condition => condition.type === 'Ready'
    );
    if (readyCondition?.status === 'True' || phase === 'Succeeded') {
      status = 'success';
    } else {
      status = 'warning';
    }
  }

  return status;
}

function hasOOMKilledContainer(pod: Pod): boolean {
  const allContainerStatuses = [
    ...(pod.status?.initContainerStatuses ?? []),
    ...(pod.status?.containerStatuses ?? []),
    ...(pod.status?.ephemeralContainerStatuses ?? []),
  ];
  return allContainerStatuses.some(
    cs =>
      cs.state?.terminated?.reason === 'OOMKilled' ||
      cs.lastState?.terminated?.reason === 'OOMKilled'
  );
}

/**
 * Returns the human-readable status values for a pod used by the Status column's
 * multi-select filter (the detailed status reason, plus `OOMKilled` when a container
 * was OOMKilled and the primary reason does not already end with `OOMKilled`).
 */
export function getPodStatusFilterValues(pod: Pod): string[] {
  const { reason } = pod.getDetailedStatus?.() ?? { reason: '' };
  const values: string[] = [];
  if (reason) {
    values.push(reason);
  }
  if (hasOOMKilledContainer(pod) && !reason.endsWith('OOMKilled')) {
    values.push('OOMKilled');
  }
  return values;
}

export function makePodStatusLabel(pod: Pod, showContainerStatus: boolean, t: TFunction) {
  const status = getPodStatus(pod);
  const { reason, message: tooltip } = pod.getDetailedStatus();

  const containerStatuses = pod.status?.containerStatuses || [];
  const isOOMKilled = hasOOMKilledContainer(pod);

  const containerIndicators = containerStatuses.map((cs, index) => {
    const { color, tooltip } = getContainerDisplayStatus(cs, t);
    return (
      <LightTooltip
        title={tooltip}
        key={index}
        TransitionComponent={Fade}
        TransitionProps={{ timeout: 0 }}
        slotProps={{
          popper: {
            modifiers: [{ name: 'computeStyles', options: { gpuAcceleration: false } }],
          },
          tooltip: { sx: { maxWidth: 'none', willChange: 'opacity' } },
        }}
      >
        <Icon icon="mdi:circle" style={{ color }} width="1rem" height="1rem" />
      </LightTooltip>
    );
  });

  return (
    <Box display="flex" alignItems="center" gap={1}>
      <LightTooltip
        title={tooltip}
        interactive
        TransitionComponent={Fade}
        TransitionProps={{ timeout: 0 }}
        slotProps={{
          popper: {
            modifiers: [{ name: 'computeStyles', options: { gpuAcceleration: false } }],
          },
          tooltip: { sx: { maxWidth: 'none', willChange: 'opacity' } },
        }}
      >
        <Box display="inline">
          <StatusLabel status={status}>
            {(status === 'warning' || status === 'error') && (
              <Icon aria-hidden="true" icon="mdi:alert-outline" width="1.2rem" height="1.2rem" />
            )}
            {reason}
          </StatusLabel>
        </Box>
      </LightTooltip>
      {isOOMKilled && !reason.endsWith('OOMKilled') && (
        <LightTooltip
          title={t('translation|Container was terminated due to OOMKilled (Out of Memory)')}
        >
          <Box display="inline" tabIndex={0}>
            <StatusLabel status="error">
              <Icon aria-hidden="true" icon="mdi:alert-circle" width="1.2rem" height="1.2rem" />
              {t('translation|OOMKilled')}
            </StatusLabel>
          </Box>
        </LightTooltip>
      )}
      {showContainerStatus && containerIndicators.length > 0 && (
        <Box display="flex" gap={0.5}>
          {containerIndicators}
        </Box>
      )}
    </Box>
  );
}

function getReadinessGatesStatus(pods: Pod) {
  const readinessGates = pods?.spec?.readinessGates?.map(gate => gate.conditionType) || [];
  const readinessGatesMap: { [key: string]: string } = {};
  if (readinessGates.length === 0) {
    return readinessGatesMap;
  }

  pods?.status?.conditions?.forEach(condition => {
    if (readinessGates.includes(condition.type)) {
      readinessGatesMap[condition.type] = condition.status;
    }
  });

  return readinessGatesMap;
}

function getContainerDisplayStatus(container: KubeContainerStatus, t: TFunction) {
  const state = container.state || {};
  let color = 'grey';
  let label = '';
  const tooltipLines: string[] = [t('translation|Name: {{ name }}', { name: container.name })];

  if (state.waiting) {
    color = 'orange';
    label = t('translation|Waiting');
    if (state.waiting.reason) {
      tooltipLines.push(t('translation|Reason: {{ reason }}', { reason: state.waiting.reason }));
    }
  } else if (state.terminated) {
    label = t('translation|Terminated');
    // A non-zero exit code means the container failed, whatever the reason
    // (Error, OOMKilled, ContainerCannotRun, ...). A reason of "Error" stays
    // red even with exit code 0, as it was before. Anything else is green.
    const exitedCleanly = state.terminated.exitCode === 0 && state.terminated.reason !== 'Error';
    color = exitedCleanly ? 'green' : 'red';
    if (state.terminated.reason) {
      tooltipLines.push(t('translation|Reason: {{ reason }}', { reason: state.terminated.reason }));
    }
    if (state.terminated.exitCode !== undefined) {
      tooltipLines.push(
        t('translation|Exit Code: {{ code }}', { code: state.terminated.exitCode })
      );
    }
    if (state.terminated.startedAt) {
      tooltipLines.push(
        t('translation|Started: {{ date }}', { date: localeDate(state.terminated.startedAt) })
      );
    }
    if (state.terminated.finishedAt) {
      tooltipLines.push(
        t('translation|Finished: {{ date }}', { date: localeDate(state.terminated.finishedAt) })
      );
    }
    if (container.restartCount > 0) {
      tooltipLines.push(t('translation|Restarts: {{ count }}', { count: container.restartCount }));
    }
  } else if (state.running) {
    color = 'green';
    label = t('translation|Running');
    if (state.running.startedAt) {
      tooltipLines.push(
        t('translation|Started: {{ date }}', { date: localeDate(state.running.startedAt) })
      );
    }
    if (container.restartCount > 0) {
      tooltipLines.push(t('translation|Restarts: {{ count }}', { count: container.restartCount }));
    }
  }

  tooltipLines.splice(1, 0, t('translation|Status: {{ status }}', { status: label }));

  return {
    color,
    label,
    tooltip: <span style={{ whiteSpace: 'pre-line' }}>{tooltipLines.join('\n')}</span>,
  };
}

/**
 * Gets the currently applied Pod-level quantity, falling back to the desired quantity.
 * @param pod - The Pod whose aggregate resources are checked.
 * @param kind - Whether to read requests or limits.
 * @param resource - The aggregate CPU or memory quantity to read.
 * @returns The applied quantity, desired quantity, or undefined.
 */
function getPodResourceQuantity(
  pod: Pod,
  kind: 'limits' | 'requests',
  resource: 'cpu' | 'memory'
): string | undefined {
  return pod.status?.resources
    ? pod.status.resources[kind]?.[resource]
    : pod.spec.resources?.[kind]?.[resource];
}

// During a resize the spec can lead the kubelet. An empty applied resource
// set means there is no limit, so fall back only when resources are absent.
function getContainerResources(pod: Pod, container: KubeContainer) {
  const status =
    pod.status?.containerStatuses?.find(item => item.name === container.name) ??
    pod.status?.initContainerStatuses?.find(item => item.name === container.name);
  return status?.resources ?? container.resources;
}

/**
 * Returns the highest CPU limit usage for a Pod. Container usage is compared with each
 * container's limit, and total Pod usage is also compared with the optional applied Pod-level
 * limit, falling back to the desired limit when applied resources are not reported.
 * The CPU column shows a near-limit warning when either percentage reaches 95%.
 *
 * @param pod - The pod whose containers and init containers are checked.
 * @param metric - The pod's metrics from the metrics server, if available.
 * @returns The highest container or Pod-level CPU usage percentage, which can be above 100,
 * or 0 when there are no metrics or no applicable limit.
 */
export function getMaxContainerCpuLimitPercent(pod: Pod, metric?: PodMetrics): number {
  if (!metric) return 0;
  let maxPercent = 0;
  const containers = [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])];
  for (const container of containers) {
    const limit = parseCpu(getContainerResources(pod, container)?.limits?.cpu || '0');
    if (limit > 0) {
      const cMetric = metric.jsonData?.containers?.find(c => c.name === container.name);
      if (cMetric) {
        const usage = parseCpu(cMetric.usage?.cpu || '0');
        const percent = (usage / limit) * 100;
        if (percent > maxPercent) {
          maxPercent = percent;
        }
      }
    }
  }

  const podLimit = parseCpu(getPodResourceQuantity(pod, 'limits', 'cpu') || '0');
  if (podLimit > 0) {
    const usage = (metric.jsonData?.containers ?? [])
      .map(container => parseCpu(container.usage?.cpu || '0'))
      .reduce((total, containerUsage) => total + containerUsage, 0);
    maxPercent = Math.max(maxPercent, (usage / podLimit) * 100);
  }

  return maxPercent;
}

/**
 * Returns the highest memory limit usage for a Pod. Container usage is compared with each
 * container's limit, and total Pod usage is also compared with the optional applied Pod-level
 * limit, falling back to the desired limit when applied resources are not reported.
 * The memory column shows a high warning from 75% and an OOM risk alert from 90%.
 *
 * @param pod - The pod whose containers and init containers are checked.
 * @param metric - The pod's metrics from the metrics server, if available.
 * @returns The highest container or Pod-level memory usage percentage, which can be above 100,
 * or 0 when there are no metrics or no applicable limit.
 */
export function getMaxContainerMemoryLimitPercent(pod: Pod, metric?: PodMetrics): number {
  if (!metric) return 0;
  let maxPercent = 0;
  const containers = [...(pod.spec?.containers ?? []), ...(pod.spec?.initContainers ?? [])];
  for (const container of containers) {
    const limit = parseRam(getContainerResources(pod, container)?.limits?.memory || '0');
    if (limit > 0) {
      const cMetric = metric.jsonData?.containers?.find(c => c.name === container.name);
      if (cMetric) {
        const usage = parseRam(cMetric.usage?.memory || '0');
        const percent = (usage / limit) * 100;
        if (percent > maxPercent) {
          maxPercent = percent;
        }
      }
    }
  }

  const podLimit = parseRam(getPodResourceQuantity(pod, 'limits', 'memory') || '0');
  if (podLimit > 0) {
    const usage = (metric.jsonData?.containers ?? [])
      .map(container => parseRam(container.usage?.memory || '0'))
      .reduce((total, containerUsage) => total + containerUsage, 0);
    maxPercent = Math.max(maxPercent, (usage / podLimit) * 100);
  }

  return maxPercent;
}

/**
 * Returns the table value of a CPU or memory cell. Table cells only re-render when this value
 * changes, so it also holds the per-container limit usage behind the cell's alert, which can
 * change while the pod's total usage does not. The columns sort by their own sort function.
 */
export function resourceCellValue(usage: number, limitPercent: number): string {
  return `${usage}:${Math.floor(limitPercent * 10)}`;
}

function podMetricKey(cluster: string, namespace: string | undefined, name: string) {
  return `${cluster}/${namespace ?? ''}/${name}`;
}

export interface PodListProps {
  pods: Pod[] | null;
  metrics: PodMetrics[] | null;
  hideColumns?: ('namespace' | 'restarts')[];
  reflectTableInURL?: SimpleTableProps['reflectInURL'];
  noNamespaceFilter?: boolean;
  errors?: ApiError[] | null;
  watchErrors?: ApiError[];
  hideCreateButton?: boolean;
  enableRowActions?: boolean;
  enableRowSelection?: boolean;
  hasMore?: boolean;
  hasCompleteSnapshot?: boolean;
  remainingItemCount?: number;
  onLoadMore?: () => Promise<void>;
}

export function filterPod(pod: Pod, search: string) {
  const lowerSearch = search.trim().toLowerCase();
  const isReadyOrSucceeded =
    pod.status?.phase === 'Succeeded' ||
    (pod.status?.conditions || []).find(condition => condition.type === 'Ready')?.status === 'True';

  if (lowerSearch === 'ready') {
    return isReadyOrSucceeded;
  }
  if (lowerSearch === 'notready' || lowerSearch === 'not ready' || lowerSearch === 'not-ready') {
    return !isReadyOrSucceeded;
  }
  return undefined;
}

export function PodListRenderer(props: PodListProps) {
  const {
    pods,
    metrics,
    hideColumns = [],
    reflectTableInURL = 'pods',
    noNamespaceFilter,
    errors,
    watchErrors,
    hideCreateButton,
    enableRowActions,
    enableRowSelection,
    hasMore,
    hasCompleteSnapshot,
    remainingItemCount,
    onLoadMore,
  } = props;
  const [loadingMore, setLoadingMore] = useState(false);

  async function handleLoadMore() {
    if (!onLoadMore) return;
    setLoadingMore(true);
    try {
      await onLoadMore();
    } finally {
      setLoadingMore(false);
    }
  }
  const { t } = useTranslation(['glossary', 'translation']);
  const loadedCount = pods?.length ?? 0;
  const loadMoreLabel =
    remainingItemCount === undefined
      ? t('{{ loaded }} loaded', { loaded: loadedCount.toLocaleString() })
      : t('{{ loaded }} of ~{{ total }}', {
          loaded: loadedCount.toLocaleString(),
          total: (loadedCount + remainingItemCount).toLocaleString(),
        });

  // The table keeps the values it read from a row until its data changes, so it gets a new
  // array along with the metrics. Otherwise usage and its alerts would stay as they were when
  // the pods last changed.
  const [metricsMap, tableData] = useMemo(() => {
    const map = new Map<string, PodMetrics>();
    metrics?.forEach(m => map.set(podMetricKey(m.cluster, m.getNamespace(), m.getName()), m));
    return [map, pods && [...pods]] as const;
  }, [metrics, pods]);

  const getCpuUsage = (pod: Pod) => {
    const metric = metricsMap.get(podMetricKey(pod.cluster, pod.getNamespace(), pod.getName()));
    if (!metric) return;
    return metric.jsonData?.containers
      ?.map(it => parseCpu(it.usage?.cpu || '0'))
      ?.reduce((a, b) => a + b, 0);
  };

  const getMemoryUsage = (pod: Pod) => {
    const metric = metricsMap.get(podMetricKey(pod.cluster, pod.getNamespace(), pod.getName()));
    if (!metric) return;
    return metric.jsonData?.containers
      ?.map(it => parseRam(it.usage?.memory || '0'))
      ?.reduce((a, b) => a + b, 0);
  };

  return (
    <ResourceListView
      title={t('Pods')}
      searchFilter={filterPod}
      headerProps={{
        noNamespaceFilter,
        titleSideActions: hideCreateButton
          ? []
          : [<CreateResourceButton resourceClass={Pod} key="create-pod-button" />],
        actions: hasMore
          ? [
              <Box key="load-more" display="flex" alignItems="center" gap={1}>
                <span style={{ fontSize: '0.85rem', whiteSpace: 'nowrap' }}>{loadMoreLabel}</span>
                <Button
                  size="small"
                  variant="outlined"
                  disabled={loadingMore}
                  onClick={handleLoadMore}
                >
                  {loadingMore ? t('translation|Loading...') : t('glossary|Load more')}
                </Button>
              </Box>,
            ]
          : [],
      }}
      hideColumns={hideColumns}
      errors={errors}
      watchErrors={watchErrors}
      columns={[
        'name',
        'namespace',
        'cluster',
        {
          id: 'restarts',
          label: t('Restarts'),
          gridTemplate: 'min-content',
          disableFiltering: true,
          getValue: pod => {
            const { restarts, lastRestartDate } = pod.getDetailedStatus();
            return lastRestartDate.getTime() !== 0
              ? t('{{ restarts }} ({{ abbrevTime }} ago)', {
                  restarts: restarts,
                  abbrevTime: timeAgo(lastRestartDate, { format: 'mini' }),
                })
              : restarts;
          },
          sort: (a, b) => a.getDetailedStatus().restarts - b.getDetailedStatus().restarts,
        },
        {
          id: 'ready',
          gridTemplate: 'min-content',
          label: t('translation|Ready'),
          disableFiltering: true,
          getValue: pod => {
            const podRow = pod.getDetailedStatus();
            return `${podRow.readyContainers}/${podRow.totalContainers}`;
          },
          sort: (a, b) => {
            const aStatus = a.getDetailedStatus();
            const bStatus = b.getDetailedStatus();
            const aRatio =
              aStatus.totalContainers > 0 ? aStatus.readyContainers / aStatus.totalContainers : 0;
            const bRatio =
              bStatus.totalContainers > 0 ? bStatus.readyContainers / bStatus.totalContainers : 0;
            return aRatio - bRatio;
          },
        },
        {
          id: 'status',
          gridTemplate: 'min-content',
          filterVariant: 'multi-select',
          getUniqueValues: pod => getPodStatusFilterValues(pod),
          filterFn: (row, _id, filterValue) => {
            if (!Array.isArray(filterValue) || filterValue.length === 0) {
              return true;
            }
            const podStatuses = getPodStatusFilterValues(row.original);
            return filterValue.some((selected: string) => podStatuses.includes(selected));
          },
          label: t('translation|Status'),
          // Include the ready condition and OOMKilled status so the cell re-renders when its icons
          // change, and a search for OOMKilled finds pods showing that badge.
          getValue: pod => {
            const status = pod.getDetailedStatus();
            const readyCondition = (pod.status?.conditions || []).find(c => c.type === 'Ready');
            const phase = pod.status?.phase || '';
            const isOOMKilled = hasOOMKilledContainer(pod);
            return `${phase}:${status.reason}:${readyCondition?.status ?? ''}${
              isOOMKilled ? ':OOMKilled' : ''
            }`;
          },
          render: pod => makePodStatusLabel(pod, true, t),
        },
        ...(metrics?.length
          ? [
              {
                id: 'cpu',
                label: t('CPU'),
                gridTemplate: 'min-content',
                disableFiltering: true,
                render: (pod: Pod) => {
                  const cpu = getCpuUsage(pod);
                  if (cpu === undefined) return;

                  const { value: aValue, unit: aUnit } = unparseCpu(String(cpu));

                  const podRequest = getPodResourceQuantity(pod, 'requests', 'cpu');
                  const request = podRequest
                    ? parseCpu(podRequest)
                    : (pod.spec?.containers ?? [])
                        .map(c => parseCpu(getContainerResources(pod, c)?.requests?.cpu || '0'))
                        .reduce((a, b) => a + b, 0);
                  const podLimit = getPodResourceQuantity(pod, 'limits', 'cpu');
                  const limit = podLimit
                    ? parseCpu(podLimit)
                    : (pod.spec?.containers ?? [])
                        .map(c => parseCpu(getContainerResources(pod, c)?.limits?.cpu || '0'))
                        .reduce((a, b) => a + b, 0);

                  const tooltipLines = [];
                  if (request > 0) {
                    const { value: rValue, unit: rUnit } = unparseCpu(String(request));
                    const percentOfRequest = ((cpu / request) * 100).toFixed(1);
                    tooltipLines.push(
                      t('Request') +
                        `: ${percentOfRequest}% (${aValue} ${aUnit}/${rValue} ${rUnit})`
                    );
                  }
                  if (limit > 0) {
                    const { value: lValue, unit: lUnit } = unparseCpu(String(limit));
                    const percentOfLimit = ((cpu / limit) * 100).toFixed(1);
                    tooltipLines.push(
                      t('Limit') + `: ${percentOfLimit}% (${aValue} ${aUnit}/${lValue} ${lUnit})`
                    );
                  }

                  const metric = metricsMap.get(
                    podMetricKey(pod.cluster, pod.getNamespace(), pod.getName())
                  );
                  const limitPercent = getMaxContainerCpuLimitPercent(pod, metric);
                  const isHighCpu = limitPercent >= 95;

                  return (
                    <Box display="flex" alignItems="center" width="100%">
                      <span style={{ whiteSpace: 'nowrap' }}>{`${aValue} ${aUnit}`}</span>
                      {isHighCpu && (
                        <LightTooltip
                          title={t('translation|CPU Near Limit: {{ percent }}% of limit', {
                            percent: limitPercent.toFixed(0),
                          })}
                        >
                          <Box
                            component="span"
                            tabIndex={0}
                            sx={{ display: 'inline-flex', ml: 0.5, color: 'warning.main' }}
                          >
                            <Icon
                              icon="mdi:alert-outline"
                              width="16"
                              height="16"
                              aria-label={t('translation|CPU Near Limit')}
                            />
                          </Box>
                        </LightTooltip>
                      )}
                      {tooltipLines.length > 0 && (
                        <Box component="span" sx={{ display: 'inline-flex', ml: 'auto' }}>
                          <TooltipIcon>
                            <span style={{ whiteSpace: 'pre-line' }}>
                              {tooltipLines.join('\n')}
                            </span>
                          </TooltipIcon>
                        </Box>
                      )}
                    </Box>
                  );
                },
                sort: (a: Pod, b: Pod) => (getCpuUsage(a) ?? 0) - (getCpuUsage(b) ?? 0),
                sortDescFirst: true,
                getValue: (pod: Pod) =>
                  resourceCellValue(
                    getCpuUsage(pod) ?? 0,
                    getMaxContainerCpuLimitPercent(
                      pod,
                      metricsMap.get(podMetricKey(pod.cluster, pod.getNamespace(), pod.getName()))
                    )
                  ),
              },
              {
                id: 'memory',
                label: t('Memory'),
                gridTemplate: 'min-content',
                disableFiltering: true,
                render: (pod: Pod) => {
                  const memory = getMemoryUsage(pod);
                  if (memory === undefined) return;
                  const { value: aValue, unit: aUnit } = unparseRam(memory);

                  const podRequest = getPodResourceQuantity(pod, 'requests', 'memory');
                  const request = podRequest
                    ? parseRam(podRequest)
                    : (pod.spec?.containers ?? [])
                        .map(c => parseRam(getContainerResources(pod, c)?.requests?.memory || '0'))
                        .reduce((a, b) => a + b, 0);
                  const podLimit = getPodResourceQuantity(pod, 'limits', 'memory');
                  const limit = podLimit
                    ? parseRam(podLimit)
                    : (pod.spec?.containers ?? [])
                        .map(c => parseRam(getContainerResources(pod, c)?.limits?.memory || '0'))
                        .reduce((a, b) => a + b, 0);

                  const tooltipLines = [];
                  if (request > 0) {
                    const { value: rValue, unit: rUnit } = unparseRam(request);
                    const percentOfRequest = ((memory / request) * 100).toFixed(1);
                    tooltipLines.push(
                      t('Request') +
                        `: ${percentOfRequest}% (${aValue} ${aUnit}/${rValue} ${rUnit})`
                    );
                  }
                  if (limit > 0) {
                    const { value: lValue, unit: lUnit } = unparseRam(limit);
                    const percentOfLimit = ((memory / limit) * 100).toFixed(1);
                    tooltipLines.push(
                      t('Limit') + `: ${percentOfLimit}% (${aValue} ${aUnit}/${lValue} ${lUnit})`
                    );
                  }

                  const metric = metricsMap.get(
                    podMetricKey(pod.cluster, pod.getNamespace(), pod.getName())
                  );
                  const limitPercent = getMaxContainerMemoryLimitPercent(pod, metric);
                  const isOOMRisk = limitPercent >= 90;
                  const isHighMemory = limitPercent >= 75 && limitPercent < 90;

                  return (
                    <Box display="flex" alignItems="center" width="100%">
                      <span style={{ whiteSpace: 'nowrap' }}>{`${aValue} ${aUnit}`}</span>
                      {isOOMRisk && (
                        <LightTooltip
                          title={t('translation|OOM Risk: {{ percent }}% of limit', {
                            percent: limitPercent.toFixed(0),
                          })}
                        >
                          <Box
                            component="span"
                            tabIndex={0}
                            sx={{ display: 'inline-flex', ml: 0.5, color: 'error.main' }}
                          >
                            <Icon
                              icon="mdi:alert-circle"
                              width="16"
                              height="16"
                              aria-label={t('translation|OOM Risk')}
                            />
                          </Box>
                        </LightTooltip>
                      )}
                      {isHighMemory && (
                        <LightTooltip
                          title={t('translation|High Memory: {{ percent }}% of limit', {
                            percent: Math.floor(limitPercent),
                          })}
                        >
                          <Box
                            component="span"
                            tabIndex={0}
                            sx={{ display: 'inline-flex', ml: 0.5, color: 'warning.main' }}
                          >
                            <Icon
                              icon="mdi:alert-outline"
                              width="16"
                              height="16"
                              aria-label={t('translation|High Memory')}
                            />
                          </Box>
                        </LightTooltip>
                      )}
                      {tooltipLines.length > 0 && (
                        <Box component="span" sx={{ display: 'inline-flex', ml: 'auto' }}>
                          <TooltipIcon>
                            <span style={{ whiteSpace: 'pre-line' }}>
                              {tooltipLines.join('\n')}
                            </span>
                          </TooltipIcon>
                        </Box>
                      )}
                    </Box>
                  );
                },
                sort: (a: Pod, b: Pod) => (getMemoryUsage(a) ?? 0) - (getMemoryUsage(b) ?? 0),
                sortDescFirst: true,
                getValue: (pod: Pod) =>
                  resourceCellValue(
                    getMemoryUsage(pod) ?? 0,
                    getMaxContainerMemoryLimitPercent(
                      pod,
                      metricsMap.get(podMetricKey(pod.cluster, pod.getNamespace(), pod.getName()))
                    )
                  ),
              },
            ]
          : []),
        {
          id: 'ip',
          gridTemplate: 'min-content',
          label: t('glossary|IP'),
          getValue: pod => pod.status?.podIP ?? '',
          copyable: true,
        },
        {
          id: 'node',
          label: t('glossary|Node'),
          gridTemplate: 'auto',
          filterVariant: 'multi-select',
          getValue: pod => pod?.spec?.nodeName,
          render: pod =>
            pod?.spec?.nodeName && (
              <Link
                routeName="node"
                params={{ name: pod.spec.nodeName }}
                activeCluster={pod.cluster}
                tooltip
              >
                {pod.spec.nodeName}
              </Link>
            ),
        },
        {
          id: 'nominatedNode',
          label: t('glossary|Nominated Node'),
          getValue: pod => pod?.status?.nominatedNodeName,
          render: pod =>
            !!pod?.status?.nominatedNodeName && (
              <Link
                routeName="node"
                params={{ name: pod?.status?.nominatedNodeName }}
                activeCluster={pod.cluster}
                tooltip
              >
                {pod?.status?.nominatedNodeName}
              </Link>
            ),
          show: false,
        },
        {
          id: 'readinessGates',
          label: t('glossary|Readiness Gates'),
          getValue: pod => {
            const readinessGatesStatus = getReadinessGatesStatus(pod);
            const total = Object.keys(readinessGatesStatus).length;

            if (total === 0) {
              return '';
            }

            const statusTrueCount = Object.values(readinessGatesStatus).filter(
              status => status === 'True'
            ).length;

            return statusTrueCount;
          },
          render: pod => {
            const readinessGatesStatus = getReadinessGatesStatus(pod);
            const total = Object.keys(readinessGatesStatus).length;

            if (total === 0) {
              return null;
            }

            const statusTrueCount = Object.values(readinessGatesStatus).filter(
              status => status === 'True'
            ).length;

            return (
              <LightTooltip
                title={Object.keys(readinessGatesStatus)
                  .map(conditionType => `${conditionType}: ${readinessGatesStatus[conditionType]}`)
                  .join('\n')}
                interactive
              >
                <span>{`${statusTrueCount}/${total}`}</span>
              </LightTooltip>
            );
          },
          sort: (p1: Pod, p2: Pod) => {
            const readinessGatesStatus1 = getReadinessGatesStatus(p1);
            const readinessGatesStatus2 = getReadinessGatesStatus(p2);
            const total1 = Object.keys(readinessGatesStatus1).length;
            const total2 = Object.keys(readinessGatesStatus2).length;

            if (total1 !== total2) {
              return total1 - total2;
            }

            const statusTrueCount1 = Object.values(readinessGatesStatus1).filter(
              status => status === 'True'
            ).length;
            const statusTrueCount2 = Object.values(readinessGatesStatus2).filter(
              status => status === 'True'
            ).length;

            return statusTrueCount1 - statusTrueCount2;
          },
          show: false,
        },
        'labels',
        'age',
      ]}
      data={tableData}
      hasCompleteSnapshot={hasCompleteSnapshot}
      reflectInURL={reflectTableInURL}
      id="headlamp-pods"
      enableRowActions={enableRowActions}
      enableRowSelection={enableRowSelection}
    />
  );
}

export default function PodList() {
  const namespaces = useNamespaces();
  const { items, errors, watchErrors, hasMore, hasCompleteSnapshot, remainingItemCount, loadMore } =
    Pod.useList({
      namespace: namespaces,
      limit: DEFAULT_LIST_LIMIT,
    });
  const { items: podMetrics, loadMore: loadMoreMetrics } = PodMetrics.useList({
    namespace: namespaces,
    limit: DEFAULT_LIST_LIMIT,
    refetchInterval: METRIC_REFETCH_INTERVAL_MS,
  });

  const throttledItems = useThrottle(items, 1000);
  const currentItems = useIdentityFilteredItems<Pod>(throttledItems);
  const loadMorePodsAndMetrics = React.useCallback(async () => {
    await loadMore?.();
    await loadMoreMetrics?.();
  }, [loadMore, loadMoreMetrics]);

  const dispatchHeadlampEvent = useEventCallback(HeadlampEventType.LIST_VIEW);

  React.useEffect(() => {
    dispatchHeadlampEvent({
      resources: currentItems ?? [],
      resourceKind: 'Pod',
      error: errors?.[0] || undefined,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentItems, errors]);

  return (
    <PodListRenderer
      pods={currentItems}
      errors={errors}
      watchErrors={watchErrors}
      metrics={podMetrics}
      reflectTableInURL
      hasMore={hasMore}
      hasCompleteSnapshot={hasCompleteSnapshot}
      remainingItemCount={remainingItemCount}
      onLoadMore={loadMore ? loadMorePodsAndMetrics : undefined}
    />
  );
}
