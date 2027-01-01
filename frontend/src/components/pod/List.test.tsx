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

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type Pod from '../../lib/k8s/pod';
import {
  filterPod,
  getMaxContainerCpuLimitPercent,
  getMaxContainerMemoryLimitPercent,
  getPodStatusFilterValues,
  getReadinessGatesStatus,
  makePodStatusLabel,
  PodListRenderer,
  resourceCellValue,
} from './List';

const { mockTranslation, listViewProps } = vi.hoisted(() => ({
  listViewProps: { current: null as any },
  mockTranslation: vi.fn((key: string, values?: Record<string, string>) => {
    const label = key.split('|').at(-1)!;
    return Object.entries(values ?? {}).reduce(
      (result, [name, value]) => result.replace(`{{ ${name} }}`, value),
      label
    );
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mockTranslation }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@iconify/react', () => ({
  Icon: (props: any) => <span data-icon={props.icon} style={props.style} />,
}));

vi.mock('../../lib/k8s/pod', () => ({
  default: class Pod {},
}));

vi.mock('../../lib/k8s/PodMetrics', () => ({
  METRIC_REFETCH_INTERVAL_MS: 30_000,
  PodMetrics: class PodMetrics {},
}));

vi.mock('../common', () => ({
  CreateResourceButton: () => null,
}));

vi.mock('../common/Tooltip', async importOriginal => {
  const original = await importOriginal();
  if (typeof original !== 'object' || original === null) {
    throw new Error('Tooltip module is not an object');
  }

  return {
    ...original,
    TooltipIcon: ({ children }: any) => <div>{children}</div>,
  };
});

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    listViewProps.current = props;
    return (
      <>
        <div data-testid="title-side-actions">{props.headerProps?.titleSideActions}</div>
        <div data-testid="header-actions">{props.headerProps?.actions}</div>
      </>
    );
  },
}));

vi.mock('../common/Resource/ResourceTable', () => ({
  useThrottle: (value: unknown) => value,
}));

describe('PodListRenderer', () => {
  it('preserves incomplete snapshot state for derived empty pod rows', () => {
    const error = new Error('initial pod LIST failed') as any;

    render(
      <PodListRenderer pods={[]} metrics={null} errors={[error]} hasCompleteSnapshot={false} />
    );

    expect(listViewProps.current.data).toEqual([]);
    expect(listViewProps.current.errors).toEqual([error]);
    expect(listViewProps.current.hasCompleteSnapshot).toBe(false);
  });

  it('shows loaded counts and disables load more while a page is loading', async () => {
    let finishLoading!: () => void;
    const onLoadMore = vi.fn(() => new Promise<void>(resolve => (finishLoading = resolve)));

    render(
      <PodListRenderer
        pods={[{} as Pod]}
        metrics={null}
        hideCreateButton
        hasMore
        remainingItemCount={4}
        onLoadMore={onLoadMore}
      />
    );

    expect(screen.getByTestId('title-side-actions')).toBeEmptyDOMElement();
    expect(screen.getByText('1 of ~5')).toBeVisible();
    const headerActions = screen.getByTestId('header-actions');
    expect(headerActions).toContainElement(screen.getByText('1 of ~5'));

    const button = screen.getByRole('button', { name: 'Load more' });
    expect(headerActions).toContainElement(button);
    expect(mockTranslation).toHaveBeenCalledWith('glossary|Load more');

    fireEvent.click(button);

    expect(onLoadMore).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Loading...' })).toBeDisabled();
    expect(mockTranslation).toHaveBeenCalledWith('translation|Loading...');

    finishLoading();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled());
  });
});

describe('filterPod', () => {
  const readyPod = {
    status: {
      conditions: [{ type: 'Ready', status: 'True' }],
    },
  } as unknown as Pod;

  const notReadyPod = {
    status: {
      conditions: [{ type: 'Ready', status: 'False' }],
    },
  } as unknown as Pod;

  const pendingPod = {
    status: {
      conditions: [],
    },
  } as unknown as Pod;

  const succeededPod = {
    status: {
      phase: 'Succeeded',
      conditions: [],
    },
  } as unknown as Pod;

  it('filters ready pods correctly', () => {
    expect(filterPod(readyPod, 'Ready')).toBe(true);
    expect(filterPod(readyPod, 'ready')).toBe(true);
    expect(filterPod(succeededPod, 'Ready')).toBe(true);
    expect(filterPod(notReadyPod, 'Ready')).toBe(false);
    expect(filterPod(pendingPod, 'Ready')).toBe(false);
  });

  it('filters not ready pods correctly', () => {
    expect(filterPod(notReadyPod, 'NotReady')).toBe(true);
    expect(filterPod(notReadyPod, 'not ready')).toBe(true);
    expect(filterPod(notReadyPod, 'not-ready')).toBe(true);
    expect(filterPod(pendingPod, 'NotReady')).toBe(true);
    expect(filterPod(readyPod, 'NotReady')).toBe(false);
    expect(filterPod(succeededPod, 'NotReady')).toBe(false);
  });

  it('returns undefined for unrelated search terms so default fuzzy column matching applies', () => {
    expect(filterPod(readyPod, 'nginx')).toBeUndefined();
    expect(filterPod(notReadyPod, 'nginx')).toBeUndefined();
  });
});

describe('makePodStatusLabel', () => {
  it('suppresses the supplemental OOMKilled badge when reason already reports OOMKilled', () => {
    const pod = {
      getDetailedStatus: () => ({ reason: 'OOMKilled', message: 'Container failed' }),
      status: {
        phase: 'Failed',
        containerStatuses: [
          {
            state: { terminated: { reason: 'OOMKilled' } },
          },
        ],
      },
    } as any;

    render(makePodStatusLabel(pod, false, mockTranslation as any));
    const labels = screen.getAllByText('OOMKilled');
    expect(labels).toHaveLength(1);
  });

  it('suppresses the supplemental OOMKilled badge when reason reports Init:OOMKilled', () => {
    const pod = {
      getDetailedStatus: () => ({ reason: 'Init:OOMKilled', message: 'Init container failed' }),
      status: {
        phase: 'Failed',
        initContainerStatuses: [
          {
            state: { terminated: { reason: 'OOMKilled' } },
          },
        ],
      },
    } as any;

    render(makePodStatusLabel(pod, false, mockTranslation as any));
    expect(screen.getByText('Init:OOMKilled')).toBeInTheDocument();
    expect(screen.queryByText('OOMKilled')).not.toBeInTheDocument();
  });

  it('renders supplemental OOMKilled badge when reason is CrashLoopBackOff', () => {
    const pod = {
      getDetailedStatus: () => ({ reason: 'CrashLoopBackOff', message: 'Back-off restarting' }),
      status: {
        phase: 'Running',
        containerStatuses: [
          {
            lastState: { terminated: { reason: 'OOMKilled' } },
          },
        ],
      },
    } as any;

    render(makePodStatusLabel(pod, false, mockTranslation as any));
    expect(screen.getByText('CrashLoopBackOff')).toBeInTheDocument();
    expect(screen.getByText('OOMKilled')).toBeInTheDocument();
  });

  it('renders supplemental OOMKilled badge for currently terminated container when primary reason is Running', () => {
    const pod = {
      getDetailedStatus: () => ({ reason: 'Running', message: 'Running' }),
      status: {
        phase: 'Running',
        containerStatuses: [
          {
            state: { terminated: { reason: 'OOMKilled' } },
          },
        ],
      },
    } as any;

    render(makePodStatusLabel(pod, false, mockTranslation as any));
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('OOMKilled')).toBeInTheDocument();
  });

  it('renders supplemental OOMKilled badge for ephemeral containers with OOM termination', () => {
    const pod = {
      getDetailedStatus: () => ({ reason: 'Running', message: 'Running' }),
      status: {
        phase: 'Running',
        ephemeralContainerStatuses: [
          {
            state: { terminated: { reason: 'OOMKilled' } },
          },
        ],
      },
    } as any;

    render(makePodStatusLabel(pod, false, mockTranslation as any));
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByText('OOMKilled')).toBeInTheDocument();
  });
});

describe('getMaxContainerCpuLimitPercent', () => {
  it('returns 0 when metric is missing or no containers have CPU limits', () => {
    const pod = {
      spec: {
        containers: [{ name: 'unlimited', resources: {} }],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [{ name: 'unlimited', usage: { cpu: '500m' } }],
      },
    } as any;

    expect(getMaxContainerCpuLimitPercent(pod, undefined)).toBe(0);
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(0);
  });

  it('returns 0 for a Pod-level limit when container metrics are absent', () => {
    const pod = {
      spec: {
        resources: { limits: { cpu: '1' } },
        containers: [{ name: 'app' }],
      },
    } as any;

    expect(getMaxContainerCpuLimitPercent(pod, { jsonData: {} } as any)).toBe(0);
  });

  it('evaluates boundary at 94.9% vs 95% CPU limit', () => {
    const pod = {
      spec: {
        containers: [{ name: 'app', resources: { limits: { cpu: '1000m' } } }],
      },
    } as any;
    const metricBelow = {
      jsonData: {
        containers: [{ name: 'app', usage: { cpu: '949m' } }],
      },
    } as any;
    const metricAt = {
      jsonData: {
        containers: [{ name: 'app', usage: { cpu: '950m' } }],
      },
    } as any;

    const pctBelow = getMaxContainerCpuLimitPercent(pod, metricBelow);
    const pctAt = getMaxContainerCpuLimitPercent(pod, metricAt);

    expect(pctBelow).toBeCloseTo(94.9, 1);
    expect(pctBelow >= 95).toBe(false);

    expect(pctAt).toBe(95);
    expect(pctAt >= 95).toBe(true);
  });

  it('computes percentage per named container and ignores unlimited container usage', () => {
    const pod = {
      spec: {
        containers: [
          { name: 'limited', resources: { limits: { cpu: '200m' } } },
          { name: 'unlimited', resources: {} },
        ],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'limited', usage: { cpu: '40m' } },
          { name: 'unlimited', usage: { cpu: '800m' } },
        ],
      },
    } as any;

    // limited is 40m / 200m = 20%, unlimited is ignored
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(20);
  });

  it('returns highest percentage among multiple limited containers', () => {
    const pod = {
      spec: {
        containers: [
          { name: 'app', resources: { limits: { cpu: '100m' } } },
          { name: 'sidecar', resources: { limits: { cpu: '50m' } } },
        ],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'app', usage: { cpu: '96m' } },
          { name: 'sidecar', usage: { cpu: '10m' } },
        ],
      },
    } as any;

    // app is 96%, sidecar is 20% -> returns 96%
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(96);
  });

  it('computes percentage including initContainers', () => {
    const pod = {
      spec: {
        containers: [{ name: 'app', resources: { limits: { cpu: '100m' } } }],
        initContainers: [{ name: 'init-sidecar', resources: { limits: { cpu: '50m' } } }],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'app', usage: { cpu: '10m' } },
          { name: 'init-sidecar', usage: { cpu: '48m' } },
        ],
      },
    } as any;

    // app is 10%, init-sidecar is 48m / 50m = 96% -> returns 96%
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(96);
  });

  it('includes the Pod-level CPU limit in aggregate usage', () => {
    const pod = {
      spec: {
        resources: { limits: { cpu: '1' } },
        containers: [
          { name: 'app', resources: {} },
          { name: 'sidecar', resources: {} },
        ],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'app', usage: { cpu: '500m' } },
          { name: 'sidecar', usage: { cpu: '450m' } },
        ],
      },
    } as any;

    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(95);
  });

  it('uses the applied Pod CPU limit while a resize is pending', () => {
    const pod = {
      spec: { resources: { limits: { cpu: '2' } }, containers: [{ name: 'app' }] },
      status: { resources: { limits: { cpu: '1' } } },
    } as any;
    const metric = { jsonData: { containers: [{ name: 'app', usage: { cpu: '960m' } }] } } as any;
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(96);
    delete pod.status.resources;
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(48);
    pod.status.resources = { limits: {} };
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(0);
    pod.status.resources = {};
    expect(getMaxContainerCpuLimitPercent(pod, metric)).toBe(0);
  });
});

describe('getMaxContainerMemoryLimitPercent', () => {
  it('returns 0 when metric is missing or no containers have memory limits', () => {
    const pod = {
      spec: {
        containers: [{ name: 'unlimited', resources: {} }],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [{ name: 'unlimited', usage: { memory: '500Mi' } }],
      },
    } as any;

    expect(getMaxContainerMemoryLimitPercent(pod, undefined)).toBe(0);
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(0);
  });

  it('returns 0 for a Pod-level limit when container metrics are absent', () => {
    const pod = {
      spec: {
        resources: { limits: { memory: '1Gi' } },
        containers: [{ name: 'app' }],
      },
    } as any;

    expect(getMaxContainerMemoryLimitPercent(pod, { jsonData: {} } as any)).toBe(0);
  });

  it('evaluates boundary at 74.9% vs 75% and 89.9% vs 90% memory limits', () => {
    const pod = {
      spec: {
        containers: [{ name: 'app', resources: { limits: { memory: '1000Mi' } } }],
      },
    } as any;
    const metricBelow75 = {
      jsonData: { containers: [{ name: 'app', usage: { memory: '749Mi' } }] },
    } as any;
    const metricAt75 = {
      jsonData: { containers: [{ name: 'app', usage: { memory: '750Mi' } }] },
    } as any;
    const metricBelow90 = {
      jsonData: { containers: [{ name: 'app', usage: { memory: '899Mi' } }] },
    } as any;
    const metricAt90 = {
      jsonData: { containers: [{ name: 'app', usage: { memory: '900Mi' } }] },
    } as any;

    const pctBelow75 = getMaxContainerMemoryLimitPercent(pod, metricBelow75);
    expect(pctBelow75).toBeCloseTo(74.9, 1);
    expect(pctBelow75 >= 75).toBe(false);

    const pctAt75 = getMaxContainerMemoryLimitPercent(pod, metricAt75);
    expect(pctAt75).toBe(75);
    expect(pctAt75 >= 75 && pctAt75 < 90).toBe(true);

    const pctBelow90 = getMaxContainerMemoryLimitPercent(pod, metricBelow90);
    expect(pctBelow90).toBeCloseTo(89.9, 1);
    expect(pctBelow90 >= 75 && pctBelow90 < 90).toBe(true);
    expect(pctBelow90 >= 90).toBe(false);

    const pctAt90 = getMaxContainerMemoryLimitPercent(pod, metricAt90);
    expect(pctAt90).toBe(90);
    expect(pctAt90 >= 90).toBe(true);
  });

  it('computes percentage per named container and ignores unlimited container usage', () => {
    const pod = {
      spec: {
        containers: [
          { name: 'limited', resources: { limits: { memory: '100Mi' } } },
          { name: 'unlimited', resources: {} },
        ],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'limited', usage: { memory: '92Mi' } },
          { name: 'unlimited', usage: { memory: '500Mi' } },
        ],
      },
    } as any;

    // limited is 92Mi / 100Mi = 92%, unlimited is ignored
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(92);
  });

  it('computes percentage including initContainers', () => {
    const pod = {
      spec: {
        containers: [{ name: 'app', resources: { limits: { memory: '100Mi' } } }],
        initContainers: [{ name: 'init-sidecar', resources: { limits: { memory: '50Mi' } } }],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'app', usage: { memory: '10Mi' } },
          { name: 'init-sidecar', usage: { memory: '45Mi' } },
        ],
      },
    } as any;

    // app is 10%, init-sidecar is 45Mi / 50Mi = 90% -> returns 90%
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(90);
  });

  it('includes the Pod-level memory limit in aggregate usage', () => {
    const pod = {
      spec: {
        resources: { limits: { memory: '1Gi' } },
        containers: [
          { name: 'app', resources: {} },
          { name: 'sidecar', resources: {} },
        ],
      },
    } as any;
    const metric = {
      jsonData: {
        containers: [
          { name: 'app', usage: { memory: '512Mi' } },
          { name: 'sidecar', usage: { memory: '256Mi' } },
        ],
      },
    } as any;

    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(75);
  });

  it('uses the applied Pod memory limit while a resize is pending', () => {
    const pod = {
      spec: { resources: { limits: { memory: '2Gi' } }, containers: [{ name: 'app' }] },
      status: { resources: { limits: { memory: '1Gi' } } },
    } as any;
    const metric = {
      jsonData: { containers: [{ name: 'app', usage: { memory: '768Mi' } }] },
    } as any;
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(75);
    delete pod.status.resources;
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(37.5);
    pod.status.resources = { limits: {} };
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(0);
    pod.status.resources = {};
    expect(getMaxContainerMemoryLimitPercent(pod, metric)).toBe(0);
  });
});

describe('PodListRenderer resource columns', () => {
  function makePod(name: string) {
    return {
      cluster: 'test',
      getName: () => name,
      getNamespace: () => 'default',
      spec: {
        containers: [
          { name: 'app', resources: { limits: { cpu: '100m', memory: '100Mi' } } },
          { name: 'sidecar' },
        ],
      },
    } as unknown as Pod;
  }

  function makeMetrics(name: string, app: [string, string], sidecar: [string, string]) {
    return {
      cluster: 'test',
      getName: () => name,
      getNamespace: () => 'default',
      jsonData: {
        containers: [
          { name: 'app', usage: { cpu: app[0], memory: app[1] } },
          { name: 'sidecar', usage: { cpu: sidecar[0], memory: sidecar[1] } },
        ],
      },
    } as any;
  }

  function renderColumns(pods: Pod[], metrics: any[]) {
    render(<PodListRenderer pods={pods} metrics={metrics} hideCreateButton />);
    const columns = listViewProps.current.columns;
    return {
      cpu: columns.find((column: any) => column.id === 'cpu'),
      memory: columns.find((column: any) => column.id === 'memory'),
    };
  }

  it('invalidates cells when usage moves between containers with an unchanged total', () => {
    const pod = makePod('web');
    const before = renderColumns([pod], [makeMetrics('web', ['40m', '40Mi'], ['60m', '60Mi'])]);
    const after = renderColumns([pod], [makeMetrics('web', ['96m', '92Mi'], ['4m', '8Mi'])]);

    expect(after.memory.getValue(pod)).not.toBe(before.memory.getValue(pod));
    expect(after.cpu.getValue(pod)).not.toBe(before.cpu.getValue(pod));
  });

  it('sorts largest first on the first click', () => {
    const { cpu, memory } = renderColumns(
      [makePod('web')],
      [makeMetrics('web', ['40m', '40Mi'], ['60m', '60Mi'])]
    );
    expect(cpu.sortDescFirst).toBe(true);
    expect(memory.sortDescFirst).toBe(true);
  });

  it('sorts by total usage', () => {
    const small = makePod('small');
    const large = makePod('large');
    const { cpu, memory } = renderColumns(
      [small, large],
      [
        makeMetrics('small', ['5m', '5Mi'], ['4m', '4Mi']),
        makeMetrics('large', ['5m', '5Mi'], ['5m', '5Mi']),
      ]
    );

    expect(memory.sort(small, large)).toBeLessThan(0);
    expect(cpu.sort(small, large)).toBeLessThan(0);
  });

  it('does not crash when PodMetrics omits containers', () => {
    const pod = makePod('web');
    const metric = {
      ...makeMetrics('web', ['40m', '40Mi'], ['60m', '60Mi']),
      jsonData: {},
    } as any;
    const { cpu, memory } = renderColumns([pod], [metric]);

    expect(() => cpu.getValue(pod)).not.toThrow();
    expect(() => memory.getValue(pod)).not.toThrow();
    expect(() => cpu.render(pod)).not.toThrow();
    expect(() => memory.render(pod)).not.toThrow();
    expect(cpu.sort(pod, pod)).toBe(0);
    expect(memory.sort(pod, pod)).toBe(0);
  });

  it('does not crash when a container metric omits usage', () => {
    const pod = makePod('web');
    const metric = {
      ...makeMetrics('web', ['40m', '40Mi'], ['60m', '60Mi']),
      jsonData: {
        containers: [{ name: 'app', usage: { cpu: '40m', memory: '40Mi' } }, { name: 'sidecar' }],
      },
    } as any;
    const { cpu, memory } = renderColumns([pod], [metric]);

    expect(() => cpu.getValue(pod)).not.toThrow();
    expect(() => memory.getValue(pod)).not.toThrow();
    expect(() => cpu.render(pod)).not.toThrow();
    expect(() => memory.render(pod)).not.toThrow();
  });

  it('does not crash when pod.spec.containers is missing', () => {
    const pod = {
      cluster: 'test',
      getName: () => 'web',
      getNamespace: () => 'default',
      spec: {},
    } as unknown as Pod;
    const { cpu, memory } = renderColumns(
      [pod],
      [makeMetrics('web', ['40m', '40Mi'], ['60m', '60Mi'])]
    );

    expect(() => cpu.getValue(pod)).not.toThrow();
    expect(() => memory.getValue(pod)).not.toThrow();
    expect(() => cpu.render(pod)).not.toThrow();
    expect(() => memory.render(pod)).not.toThrow();
    expect(cpu.getValue(pod)).toContain(':0');
    expect(memory.getValue(pod)).toContain(':0');
  });

  it('uses applied Pod resources in CPU and memory tooltips during resize', () => {
    const pod = makePod('web');
    pod.spec.containers = [{ name: 'app' }, { name: 'sidecar' }] as any;
    pod.spec.resources = { limits: { cpu: '2', memory: '2Gi' } };
    (pod as any).status = { resources: { limits: { cpu: '1', memory: '1Gi' } } };
    const { cpu, memory } = renderColumns(
      [pod],
      [makeMetrics('web', ['960m', '768Mi'], ['0', '0'])]
    );
    render(
      <>
        {cpu.render(pod)}
        {memory.render(pod)}
      </>
    );
    expect(screen.getByText(/Limit: 96\.0%/)).toBeInTheDocument();
    expect(screen.getByText(/Limit: 75\.0%/)).toBeInTheDocument();
  });
});

describe('resourceCellValue', () => {
  it('changes with the displayed limit usage even for very large totals', () => {
    const usage = 2 ** 50;
    expect(resourceCellValue(usage, 89.96)).not.toBe(resourceCellValue(usage, 90.04));
    expect(resourceCellValue(usage, 90.44)).not.toBe(resourceCellValue(usage, 90.56));
  });

  it('differs for samples whose usage and limit usage would combine to the same number', () => {
    // A 100m-limited app at 95% next to an unlimited sidecar, against the same total
    // with no limit usage: only the first shows a CPU warning.
    expect(resourceCellValue(100000000, 95)).not.toBe(resourceCellValue(100000095, 0));
  });
});

describe('PodListRenderer status column', () => {
  function makeStatusPod(
    name: string,
    {
      phase = 'Running',
      reason = 'Running',
      ready = 'True',
      oomKilled = false,
    }: { phase?: string; reason?: string; ready?: string; oomKilled?: boolean } = {}
  ) {
    return {
      cluster: 'test',
      getName: () => name,
      getNamespace: () => 'default',
      getDetailedStatus: () => ({ reason, message: '' }),
      spec: { containers: [{ name: 'app' }] },
      status: {
        phase,
        conditions: ready ? [{ type: 'Ready', status: ready }] : [],
        containerStatuses: oomKilled
          ? [{ lastState: { terminated: { reason: 'OOMKilled' } } }]
          : [],
      },
    } as unknown as Pod;
  }

  it('makes the supplemental OOMKilled status searchable', () => {
    const pod = makeStatusPod('web', { reason: 'CrashLoopBackOff', oomKilled: true });

    render(<PodListRenderer pods={[pod]} metrics={null} hideCreateButton />);
    const status = listViewProps.current.columns.find((column: any) => column.id === 'status');

    expect(status.getValue(pod)).toContain('OOMKilled');
  });

  it('exposes clean human-readable status values via getUniqueValues without eager filterSelectOptions', () => {
    const readyPod = makeStatusPod('ready', { reason: 'Running', ready: 'True' });
    const notReadyPod = makeStatusPod('not-ready', { reason: 'Running', ready: 'False' });
    const oomPod = makeStatusPod('oom', { reason: 'Running', ready: 'True', oomKilled: true });
    const pendingPod = makeStatusPod('pending', { phase: 'Pending', reason: 'Pending', ready: '' });

    render(
      <PodListRenderer
        pods={[readyPod, notReadyPod, oomPod, pendingPod]}
        metrics={null}
        hideCreateButton
      />
    );
    const status = listViewProps.current.columns.find((column: any) => column.id === 'status');

    expect(status.filterSelectOptions).toBeUndefined();
    expect(status.getUniqueValues(readyPod)).toEqual(['Running']);
    expect(status.getUniqueValues(notReadyPod)).toEqual(['Running']);
    expect(status.getUniqueValues(oomPod)).toEqual(['Running', 'OOMKilled']);
    expect(status.getUniqueValues(pendingPod)).toEqual(['Pending']);
  });

  it('filters pods by selected status labels including supplemental OOMKilled', () => {
    const readyPod = makeStatusPod('ready', { reason: 'Running', ready: 'True' });
    const notReadyPod = makeStatusPod('not-ready', { reason: 'Running', ready: 'False' });
    const oomPod = makeStatusPod('oom', { reason: 'Running', ready: 'True', oomKilled: true });
    const pendingPod = makeStatusPod('pending', { phase: 'Pending', reason: 'Pending', ready: '' });

    render(
      <PodListRenderer
        pods={[readyPod, notReadyPod, oomPod, pendingPod]}
        metrics={null}
        hideCreateButton
      />
    );
    const status = listViewProps.current.columns.find((column: any) => column.id === 'status');
    const matches = (pod: Pod, selected: string[]) =>
      status.filterFn({ original: pod }, 'status', selected);

    expect(matches(readyPod, ['Running'])).toBe(true);
    expect(matches(notReadyPod, ['Running'])).toBe(true);
    expect(matches(oomPod, ['Running'])).toBe(true);
    expect(matches(pendingPod, ['Running'])).toBe(false);

    expect(matches(oomPod, ['OOMKilled'])).toBe(true);
    expect(matches(readyPod, ['OOMKilled'])).toBe(false);

    expect(matches(pendingPod, ['Pending', 'OOMKilled'])).toBe(true);
    expect(matches(oomPod, ['Pending', 'OOMKilled'])).toBe(true);
    expect(matches(readyPod, ['Pending', 'OOMKilled'])).toBe(false);

    expect(matches(pendingPod, [])).toBe(true);
  });

  it('does not duplicate OOMKilled when the detailed reason already ends with OOMKilled', () => {
    const initOomPod = makeStatusPod('init-oom', {
      phase: 'Pending',
      reason: 'Init:OOMKilled',
      oomKilled: true,
    });
    expect(getPodStatusFilterValues(initOomPod)).toEqual(['Init:OOMKilled']);
  });
});

describe('makePodStatusLabel container indicators', () => {
  function podWithTerminatedContainer(terminated: { exitCode: number; reason?: string }) {
    return {
      status: {
        phase: 'Running',
        conditions: [],
        containerStatuses: [{ name: 'app', restartCount: 0, state: { terminated } }],
      },
      getDetailedStatus: () => ({ reason: 'Terminated', message: '' }),
    } as unknown as Pod;
  }

  function renderIndicatorColor(pod: Pod) {
    const { container } = render(<>{makePodStatusLabel(pod, true, mockTranslation as any)}</>);
    const indicators = Array.from(
      container.querySelectorAll('[data-icon="mdi:circle"]')
    ) as HTMLElement[];
    return indicators.map(el => el.style.color);
  }

  it.each([
    ['OOMKilled', 137],
    ['Error', 1],
    ['ContainerCannotRun', 128],
    [undefined, 2],
  ])(
    'shows a red indicator for a container terminated with reason %s, exit code %i',
    (reason, exitCode) => {
      expect(renderIndicatorColor(podWithTerminatedContainer({ reason, exitCode }))).toEqual([
        'red',
      ]);
    }
  );

  it('keeps a red indicator for reason Error even with exit code 0', () => {
    expect(
      renderIndicatorColor(podWithTerminatedContainer({ reason: 'Error', exitCode: 0 }))
    ).toEqual(['red']);
  });

  it('shows a green indicator for a container that completed with exit code 0', () => {
    expect(
      renderIndicatorColor(podWithTerminatedContainer({ reason: 'Completed', exitCode: 0 }))
    ).toEqual(['green']);
  });
});

describe('getReadinessGatesStatus', () => {
  const makePod = (gates: string[], conditions: { type: string; status: string }[]) =>
    ({
      spec: { readinessGates: gates.map(conditionType => ({ conditionType })) },
      status: { conditions },
    } as unknown as Pod);

  it('counts a gate that has no condition yet, like kubectl', () => {
    const status = getReadinessGatesStatus(
      makePod(
        ['example.com/gate-a', 'example.com/gate-b'],
        [{ type: 'example.com/gate-a', status: 'True' }]
      )
    );
    expect(status).toEqual([
      { conditionType: 'example.com/gate-a', status: 'True' },
      { conditionType: 'example.com/gate-b', status: '<none>' },
    ]);
  });

  it('lists every gate when no gate condition is set yet', () => {
    const status = getReadinessGatesStatus(
      makePod(['example.com/gate-a', 'example.com/gate-b'], [{ type: 'Ready', status: 'False' }])
    );
    expect(status.map(gate => gate.status)).toEqual(['<none>', '<none>']);
  });

  it('counts a repeated gate once per spec entry, like kubectl', () => {
    const gates = ['example.com/gate-a', 'example.com/gate-a'];
    expect(getReadinessGatesStatus(makePod(gates, [])).map(gate => gate.status)).toEqual([
      '<none>',
      '<none>',
    ]);
    expect(
      getReadinessGatesStatus(makePod(gates, [{ type: 'example.com/gate-a', status: 'True' }])).map(
        gate => gate.status
      )
    ).toEqual(['True', 'True']);
  });

  it('uses the first condition when a type is listed twice, like kubectl', () => {
    const status = getReadinessGatesStatus(
      makePod(
        ['example.com/gate-a', 'example.com/gate-b'],
        [
          { type: 'example.com/gate-a', status: 'False' },
          { type: 'example.com/gate-a', status: 'True' },
        ]
      )
    );
    expect(status.map(gate => gate.status)).toEqual(['False', '<none>']);
  });

  it('returns an empty list for a pod without readiness gates', () => {
    expect(getReadinessGatesStatus(makePod([], [{ type: 'Ready', status: 'True' }]))).toEqual([]);
  });

  it.each([
    ['1/2', 1, [{ type: 'example.com/gate-a', status: 'True' }]],
    ['0/2', 0, []],
  ])('shows %s in the Readiness Gates column', (text, value, conditions) => {
    const pod = makePod(['example.com/gate-a', 'example.com/gate-b'], conditions);
    render(<PodListRenderer pods={[pod]} metrics={null} />);
    const column = listViewProps.current.columns.find(
      (column: any) => column.id === 'readinessGates'
    );

    expect(column.getValue(pod)).toBe(value);
    render(column.render(pod));
    expect(screen.getByText(text)).toBeInTheDocument();
  });
});
