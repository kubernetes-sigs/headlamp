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

import Node from '../../lib/k8s/node';
import Pod from '../../lib/k8s/pod';
import { OverviewChart } from '../../redux/overviewChartsSlice';
import {
  CpuCircularChart,
  MemoryCircularChart,
  NodesStatusCircleChart,
  PodsStatusCircleChart,
} from './Charts';

const OVERVIEW_REFETCH_INTERVAL_MS = 60_000;

export function useClusterCharts(cluster?: string) {
  // The overview only needs periodic snapshots for aggregate charts. Avoid long-lived
  // watches here because large clusters can stream enough events to exhaust the tab.
  const listOptions = {
    refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS,
    ...(cluster ? { cluster } : {}),
  };
  const podsQuery = Pod.useList(listOptions);
  const [pods] = podsQuery;
  const [nodes] = Node.useList(listOptions);
  const [nodeMetrics, metricsError] = Node.useMetrics(cluster);

  const noPermissions = metricsError?.status === 403;
  const noMetrics = metricsError !== null && !noPermissions;

  const defaultCharts: OverviewChart[] = [
    {
      id: 'cpu',
      component: () => (
        <CpuCircularChart
          items={nodes}
          itemsMetrics={nodeMetrics}
          noMetrics={noMetrics}
          metricsError={metricsError}
        />
      ),
    },
    {
      id: 'memory',
      component: () => (
        <MemoryCircularChart
          items={nodes}
          itemsMetrics={nodeMetrics}
          noMetrics={noMetrics}
          metricsError={metricsError}
        />
      ),
    },
    {
      id: 'pods',
      component: () => <PodsStatusCircleChart items={pods} cluster={cluster} />,
    },
    {
      id: 'nodes',
      component: () => (
        <NodesStatusCircleChart
          items={nodes}
          pods={pods}
          podsLoaded={podsQuery.isSuccess}
          cluster={cluster}
        />
      ),
    },
  ];
  return { defaultCharts, metricsError };
}
