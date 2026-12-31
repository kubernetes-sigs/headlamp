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

import { render, screen } from '@testing-library/react';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OverviewChartsProcessor } from '../../redux/overviewChartsSlice';
import Overview from './Overview';

const {
  chartMocks,
  chartMounts,
  eventUseList,
  nodeUseList,
  nodeUseMetrics,
  podUseList,
  overviewState,
} = vi.hoisted(() => {
  const chartMounts = { cpu: 0 };

  return {
    chartMocks: {
      CpuCircularChart: () => {
        React.useEffect(() => {
          chartMounts.cpu += 1;
        }, []);

        return <div>cpu</div>;
      },
      MemoryCircularChart: () => <div>memory</div>,
      NodesStatusCircleChart: () => <div>nodes</div>,
      PodsStatusCircleChart: () => <div>pods</div>,
    },
    chartMounts,
    eventUseList: vi.fn(() => ({ items: [], errors: null })),
    nodeUseList: vi.fn(() => [[]]),
    nodeUseMetrics: vi.fn(() => [[], null]),
    podUseList: vi.fn(() => [[]]),
    overviewState: { processors: [] as OverviewChartsProcessor[] },
  };
});

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('../../lib/k8s/event', () => ({
  default: {
    maxLimit: 2000,
    useList: eventUseList,
  },
}));

vi.mock('../../lib/k8s/node', () => ({
  default: {
    useList: nodeUseList,
    useMetrics: nodeUseMetrics,
  },
}));

vi.mock('../../lib/k8s/pod', () => ({
  default: {
    useList: podUseList,
  },
}));

vi.mock('../../lib/util', () => ({
  useFilterFunc: () => () => true,
}));

vi.mock('../../redux/filterSlice', async importOriginal => ({
  ...(await importOriginal<typeof import('../../redux/filterSlice')>()),
  useNamespaces: () => [],
}));

vi.mock('../../redux/hooks', () => ({
  useTypedSelector: (selector: any) => selector({ overviewCharts: overviewState }),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: ({ title }: { title: string }) => <div>{title}</div>,
}));

vi.mock('../common/Resource', () => ({
  PageGrid: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../common/SectionBox', () => ({
  default: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
  SectionBox: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  ),
}));

vi.mock('./Charts', () => chartMocks);
vi.mock('./Charts/index', () => chartMocks);

describe('Overview', () => {
  beforeEach(() => {
    overviewState.processors = [];
  });

  it('polls overview resources instead of opening watch streams', () => {
    const OVERVIEW_REFETCH_INTERVAL_MS = 60_000;

    render(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(podUseList).toHaveBeenCalledWith({ refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS });
    expect(nodeUseList).toHaveBeenCalledWith({ refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS });
    expect(eventUseList).toHaveBeenCalledWith({
      limit: 2000,
      namespace: [],
      refetchInterval: OVERVIEW_REFETCH_INTERVAL_MS,
    });
  });

  it('keeps default chart components mounted across Overview rerenders', () => {
    chartMounts.cpu = 0;

    const { rerender } = render(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(chartMounts.cpu).toBe(1);

    rerender(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(chartMounts.cpu).toBe(1);
  });

  it('lets processors wrap a default chart element before the provider is rendered', () => {
    overviewState.processors = [
      {
        id: 'wrap-cpu',
        processor: charts =>
          charts.map(chart => {
            if (chart.id !== 'cpu') {
              return chart;
            }

            // Capture the element while processing charts, before Overview renders
            // the data provider.
            const defaultChart = chart.component();

            return {
              ...chart,
              component: () => <div data-testid="wrapped-cpu">{defaultChart}</div>,
            };
          }),
      },
    ];

    render(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(screen.getByTestId('wrapped-cpu').textContent).toBe('cpu');
  });

  it('reevaluates chart processors when their live inputs change', () => {
    let showExtraChart = true;
    overviewState.processors = [
      {
        id: 'live-setting',
        processor: charts =>
          showExtraChart
            ? [...charts, { id: 'live-chart', component: () => <div>live-chart</div> }]
            : charts,
      },
    ];

    const { rerender } = render(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(screen.getByText('live-chart')).toBeTruthy();

    showExtraChart = false;

    rerender(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(screen.queryByText('live-chart')).toBeNull();
  });

  it('does not let in-place processor mutations leak into later Overview mounts', () => {
    const receivedIds: string[][] = [];
    overviewState.processors = [
      {
        id: 'mutate-defaults',
        processor: charts => {
          receivedIds.push(charts.map(chart => chart.id));
          const cpuChart = charts.find(chart => chart.id === 'cpu');
          if (cpuChart) {
            cpuChart.id = 'mutated-cpu';
          }
          return charts;
        },
      },
    ];

    render(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(receivedIds[0]).toContain('cpu');

    render(
      <MemoryRouter>
        <Overview />
      </MemoryRouter>
    );

    expect(receivedIds[1]).toContain('cpu');
  });
});
