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

import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React, { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KubeContainer } from '../../lib/k8s/cluster';
import { createMuiTheme } from '../../lib/themes';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import NodeDetails, { NodeReadyLabel } from './Details';

const {
  useList,
  useGet,
  useMetrics,
  useNodeSummaryStats,
  mockApply,
  mockDrainNode,
  mockDrainNodeStatus,
  mockEnqueueSnackbar,
  conditionsTableRef,
  authResultRef,
  authErrorRef,
  authPendingRef,
  realAuthVisibleRef,
  renderModeRef,
  node,
} = vi.hoisted(() => {
  const sharedSpec = { podCIDR: '10.244.0.0/24', unschedulable: false, taints: [] };
  return {
    useList: vi.fn(),
    useGet: vi.fn(),
    useMetrics: vi.fn(() => [null, null]),
    useNodeSummaryStats: vi.fn(() => [null, null]),
    mockApply: vi.fn(),
    mockDrainNode: vi.fn(),
    mockDrainNodeStatus: vi.fn(),
    mockEnqueueSnackbar: vi.fn(),
    // A stable ref callback is only called on mount and unmount, so it detects remounts.
    conditionsTableRef: vi.fn(),
    authResultRef: {
      current: null as
        | null
        | ((props: { authVerb: string; subresource?: string; item: any }) => boolean),
    },
    authErrorRef: {
      current: null as
        | null
        | ((props: { authVerb: string; subresource?: string; item: any }) => boolean),
    },
    authPendingRef: {
      current: null as
        | null
        | ((props: {
            authVerb: string;
            subresource?: string;
            item: any;
            queryNonce?: string | number;
          }) => boolean),
    },
    realAuthVisibleRef: { current: false },
    renderModeRef: { full: false },
    node: {
      metadata: { name: 'worker' },
      spec: sharedSpec,
      status: {
        allocatable: { cpu: '2', memory: '2Gi' },
        capacity: { cpu: '2', memory: '2Gi' },
        addresses: [{ type: 'InternalIP', address: '10.0.0.1' }],
        conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: '2025-01-01T00:00:00Z' }],
        nodeInfo: {
          architecture: 'amd64',
          bootID: 'boot-1',
          systemUUID: 'uuid-1',
          operatingSystem: 'linux',
          osImage: 'Ubuntu 22.04',
          kernelVersion: '5.15.0',
          machineID: 'machine-1',
          kubeProxyVersion: 'v1.30.0',
          kubeletVersion: 'v1.30.0',
          containerRuntimeVersion: 'containerd://1.7.0',
        },
      },
      jsonData: {
        metadata: { name: 'worker' },
        spec: sharedSpec,
      },
      getRoles: () => ['worker'],
      getNodePool: () => 'default-pool',
    },
  };
});

vi.mock('notistack', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useSnackbar: () => ({ enqueueSnackbar: mockEnqueueSnackbar }),
  };
});

vi.mock('../../lib/k8s/api/v1/apply', () => ({
  apply: (...args: any[]) => mockApply(...args),
}));

vi.mock('../../lib/k8s/api/v1/drainNode', () => ({
  drainNode: (...args: any[]) => mockDrainNode(...args),
  drainNodeStatus: (...args: any[]) => mockDrainNodeStatus(...args),
}));

vi.mock('../../redux/clusterActionSlice', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    clusterAction: (fn: () => Promise<void>, opts: any) => ({ type: 'CLUSTER_ACTION', fn, opts }),
  };
});

vi.mock('../cluster/Charts', () => ({
  CpuCircularChart: () => <div data-testid="cpu-chart" />,
  MemoryCircularChart: () => <div data-testid="memory-chart" />,
  PodCapacityCircularChart: () => <div data-testid="pod-chart" />,
  EphemeralStorageCircularChart: () => <div data-testid="storage-chart" />,
}));

vi.mock('./NodeShellAction', () => ({
  NodeShellAction: () => <div data-testid="node-shell-action" />,
}));

vi.mock('../../lib/k8s/node', () => ({
  default: {
    useGet: (...args: any[]) => useGet(...args),
    useMetrics: () => useMetrics(),
    useNodeSummaryStats: () => useNodeSummaryStats(),
  },
}));
vi.mock('../../lib/k8s/pod', () => ({
  default: {
    useList,
    apiName: 'pods',
    apiVersion: 'v1',
    getAuthorization: vi.fn(async () => ({ status: { allowed: true } })),
  },
}));

// Keep the real allocation section and its table. Other node details and
// actions do not participate in resource accounting.
vi.mock('../common/Resource', () => ({
  ConditionsTable: () => <div data-testid="conditions-table" ref={conditionsTableRef} />,
  OwnedPodsSection: () => <div data-testid="owned-pods-section" />,
  MetadataDictGrid: ({ dict }: any) => (
    <div data-testid="metadata-dict">{JSON.stringify(dict)}</div>
  ),
  DetailsGrid: ({
    headerSection,
    actions,
    extraInfo,
    extraSections,
  }: {
    headerSection?: (item: any) => ReactNode;
    actions?: (item: any) => { id: string; action: ReactNode }[];
    extraInfo?: (item: any) => { name: string; value: ReactNode; hide?: boolean }[];
    extraSections: (item: any) => { id: string; section: ReactNode }[];
  }) => {
    const [currentNode] = useGet();
    if (!renderModeRef.full) {
      return extraSections(node).find(section => section.id === 'headlamp.node-resource-allocation')
        ?.section;
    }
    return (
      <div>
        {headerSection?.(currentNode)}
        <div>
          {actions?.(currentNode)?.map(a => (
            <div key={a.id}>{a.action}</div>
          ))}
        </div>
        <div>
          {extraInfo?.(currentNode)
            ?.filter(r => !r.hide)
            .map((r, i) => (
              <div key={i}>
                <span>{r.name}</span>
                <span>{r.value}</span>
              </div>
            ))}
        </div>
        {extraSections(currentNode)?.map(s => (
          <div key={s.id}>{s.section}</div>
        ))}
      </div>
    );
  },
}));

vi.mock('../common/Resource/AuthVisible', async importOriginal => {
  const actual = (await importOriginal()) as { default: React.ComponentType<any> };

  function MockAuthVisible({
    onAuthResult,
    onError: _onError,
    children,
    authVerb,
    subresource,
    item,
    queryNonce,
  }: any) {
    const allowed =
      !authResultRef.current || authResultRef.current({ authVerb, subresource, item });
    const requestFailed =
      !!authErrorRef.current && authErrorRef.current({ authVerb, subresource, item });
    const requestPending =
      !!authPendingRef.current &&
      authPendingRef.current({ authVerb, subresource, item, queryNonce });

    React.useEffect(() => {
      if (requestPending) {
        return;
      }

      if (requestFailed) {
        _onError?.(new Error('request failed'));
        return;
      }

      onAuthResult?.({ allowed, reason: allowed ? '' : 'denied' });
    }, [allowed, onAuthResult, requestFailed, requestPending, _onError]);

    if (!allowed) {
      return null;
    }

    return (
      <div data-authverb={authVerb} data-subresource={subresource}>
        {children}
      </div>
    );
  }

  return {
    default: function AuthVisibleSwitch(props: any) {
      return realAuthVisibleRef.current ? (
        React.createElement(actual.default, props)
      ) : (
        <MockAuthVisible {...props} />
      );
    },
  };
});

function container(resources: KubeContainer['resources']): KubeContainer {
  return { name: 'app', image: 'nginx:stable', imagePullPolicy: 'IfNotPresent', resources };
}

function pod({
  overhead,
  containers = [
    container({
      requests: { cpu: '500m', memory: '512Mi' },
      limits: { cpu: '1', memory: '1Gi' },
    }),
  ],
  initContainers,
}: {
  overhead?: Record<string, string>;
  containers?: KubeContainer[];
  initContainers?: KubeContainer[];
} = {}) {
  // An admitted Pod includes the overhead copied from its RuntimeClass.
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name: 'sandboxed', namespace: 'default', uid: 'pod-1' },
    spec: {
      nodeName: 'worker',
      runtimeClassName: 'sandboxed-runtime',
      containers,
      initContainers,
      overhead,
    },
    status: { phase: 'Running', conditions: [], containerStatuses: [] },
  };
}

function renderAllocation(pods: ReturnType<typeof pod>[] | null) {
  useList.mockReturnValue({ items: pods, isSuccess: true });
  render(
    <TestContext>
      <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
        <NodeDetails name="worker" cluster="cluster-a" />
      </ThemeProvider>
    </TestContext>
  );
}

function expectRow(name: string, value: string, percent: string) {
  const row = screen.getByText(name).closest('dt')?.nextElementSibling as HTMLElement | null;
  expect(row).not.toBeNull();
  expect(within(row!).getByText(value)).toBeInTheDocument();
  expect(within(row!).getByText(percent)).toBeInTheDocument();
}

describe('Node resource allocation: pod overhead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    renderModeRef.full = false;
    useGet.mockReturnValue([node, null]);
  });

  it('includes RuntimeClass overhead in requests, nonzero limits and percentages', () => {
    renderAllocation([pod({ overhead: { cpu: '250m', memory: '128Mi' } })]);
    expectRow('CPU Requests', '750 m', '37.5 %');
    expectRow('CPU Limits', '1250 m', '62.5 %');
    expectRow('Memory Requests', '640 Mi', '31.3 %');
    expectRow('Memory Limits', '1.1 Gi', '56.3 %');
  });

  it('adds overhead after taking the maximum init container requirement', () => {
    renderAllocation([
      pod({
        overhead: { cpu: '250m', memory: '128Mi' },
        initContainers: [
          container({
            requests: { cpu: '1', memory: '1Gi' },
            limits: { cpu: '1500m', memory: '1536Mi' },
          }),
        ],
      }),
    ]);
    expectRow('CPU Requests', '1250 m', '62.5 %');
    expectRow('CPU Limits', '1750 m', '87.5 %');
    expectRow('Memory Requests', '1.1 Gi', '56.3 %');
    expectRow('Memory Limits', '1.6 Gi', '81.3 %');
  });

  it('keeps an absent or zero resource limit at zero', () => {
    renderAllocation([
      pod({
        overhead: { cpu: '250m', memory: '128Mi' },
        containers: [container({ limits: { cpu: '0' } })],
      }),
    ]);
    expectRow('CPU Requests', '250 m', '12.5 %');
    expectRow('Memory Requests', '128 Mi', '6.3 %');
    expectRow('CPU Limits', '0 m', '0.0 %');
    expectRow('Memory Limits', '0 Bi', '0.0 %');
  });

  it('adds overhead only to the resource with a nonzero limit', () => {
    renderAllocation([
      pod({
        overhead: { cpu: '250m', memory: '128Mi' },
        containers: [container({ limits: { cpu: '1' } })],
      }),
    ]);
    expectRow('CPU Limits', '1250 m', '62.5 %');
    expectRow('Memory Limits', '0 Bi', '0.0 %');
  });

  it('preserves totals for pods without overhead', () => {
    renderAllocation([pod()]);
    expectRow('CPU Requests', '500 m', '25.0 %');
    expectRow('CPU Limits', '1000 m', '50.0 %');
    expectRow('Memory Requests', '512 Mi', '25.0 %');
    expectRow('Memory Limits', '1 Gi', '50.0 %');
  });

  it("sums pod totals without applying one pod's overhead to another pod's limits", () => {
    renderAllocation([
      pod(),
      pod({
        overhead: { cpu: '250m', memory: '128Mi' },
        containers: [container({ requests: { cpu: '100m', memory: '128Mi' } })],
      }),
    ]);
    expectRow('CPU Requests', '850 m', '42.5 %');
    expectRow('CPU Limits', '1000 m', '50.0 %');
    expectRow('Memory Requests', '768 Mi', '37.5 %');
    expectRow('Memory Limits', '1 Gi', '50.0 %');
  });

  it('accepts overhead for just one resource', () => {
    renderAllocation([pod({ overhead: { memory: '128Mi' } })]);
    expectRow('CPU Requests', '500 m', '25.0 %');
    expectRow('CPU Limits', '1000 m', '50.0 %');
    expectRow('Memory Requests', '640 Mi', '31.3 %');
    expectRow('Memory Limits', '1.1 Gi', '56.3 %');
  });

  it.each([null, []])('shows zero allocations with no pods (%s)', pods => {
    renderAllocation(pods);
    expectRow('CPU Requests', '0 m', '0.0 %');
    expectRow('CPU Limits', '0 m', '0.0 %');
    expectRow('Memory Requests', '0 Bi', '0.0 %');
    expectRow('Memory Limits', '0 Bi', '0.0 %');
  });
});

describe('NodeDetails sections and actions', () => {
  let dispatchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    renderModeRef.full = true;
    authResultRef.current = null;
    authErrorRef.current = null;
    authPendingRef.current = null;
    realAuthVisibleRef.current = false;
    useGet.mockReturnValue([node, null]);
    useList.mockReturnValue({ items: [], isSuccess: true });
    mockApply.mockResolvedValue({});
    mockDrainNode.mockResolvedValue({});
    mockDrainNodeStatus.mockResolvedValue({ id: 'success' });
    dispatchSpy = vi.spyOn(store, 'dispatch').mockImplementation((action: any) => action);
  });

  afterEach(() => {
    dispatchSpy.mockRestore();
  });

  it('gates the Drain action on "update", not "delete" (draining cordons and evicts, never deletes the node)', () => {
    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    screen.getByRole('button', { name: 'Drain' });
    const gate = document.querySelector('[data-authverb="update"]');

    expect(gate).not.toBeNull();
    expect(gate).toHaveAttribute('data-authverb', 'update');
    expect(gate).not.toHaveAttribute('data-authverb', 'delete');
  });

  it('requires eviction authorization for terminal pods included by the drain query', () => {
    const terminal = pod();
    terminal.status.phase = 'Succeeded';
    useList.mockReturnValue({ items: [terminal], isSuccess: true });
    authResultRef.current = ({ authVerb, subresource }) =>
      authVerb === 'update' || (authVerb === 'create' && subresource !== 'eviction');

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();
    expect(useList).toHaveBeenLastCalledWith({
      fieldSelector: 'spec.nodeName=worker',
      cluster: 'cluster-a',
      requests: [{ cluster: 'cluster-a', namespaces: [] }],
      refetchInterval: 60 * 1000,
    });
  });

  it('does not expose Drain while the cluster-wide pod list is still loading', async () => {
    let drainPodsReady = false;
    useList.mockImplementation((args: any) =>
      args.requests
        ? { items: drainPodsReady ? [] : null, isSuccess: true }
        : { items: [], isSuccess: true }
    );

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();

    drainPodsReady = true;
    rerender(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument());
  });

  it('shows Drain with update and eviction permissions even when node delete is denied', () => {
    const workload = pod();
    let evictionChecked = false;
    useList.mockReturnValue({ items: [workload], isSuccess: true });
    authResultRef.current = ({ authVerb, subresource }) => {
      evictionChecked ||= authVerb === 'create' && subresource === 'eviction';
      return authVerb !== 'delete' && (authVerb !== 'create' || subresource === 'eviction');
    };

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    screen.getByRole('button', { name: 'Drain' });
    expect(document.querySelector('[data-authverb="update"]')).not.toBeNull();
    expect(document.querySelector('[data-authverb="delete"]')).toBeNull();
    expect(evictionChecked).toBe(true);
  });

  it.each([
    {
      name: 'node update is denied',
      allowed: ({ authVerb }: { authVerb: string }) =>
        authVerb === 'delete' || authVerb === 'create',
    },
    {
      name: 'pod eviction is denied',
      allowed: ({ authVerb, subresource }: { authVerb: string; subresource?: string }) =>
        authVerb === 'update' || (authVerb === 'create' && subresource !== 'eviction'),
    },
  ])('hides Drain when $name', ({ allowed }) => {
    useList.mockReturnValue({ items: [pod()], isSuccess: true });
    authResultRef.current = allowed;

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();
  });

  it('does not issue pod eviction reviews without node update permission', () => {
    let evictionChecks = 0;
    useList.mockReturnValue({ items: [pod()], isSuccess: true });
    authResultRef.current = ({ authVerb, subresource }) => {
      if (authVerb === 'create' && subresource === 'eviction') {
        evictionChecks++;
      }

      return authVerb !== 'update';
    };

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(evictionChecks).toBe(0);
    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();
  });

  it('requires a named pod review even when an unnamed review would allow eviction', () => {
    const workloads = Array.from({ length: 20 }, (_, index) => {
      const workload = pod() as any;
      workload.metadata.name = `workload-${index}`;
      workload.metadata.uid = `workload-${index}`;
      return workload;
    });
    const podReviews = new Set<string>();
    useList.mockReturnValue({ items: workloads, isSuccess: true });
    authResultRef.current = ({ authVerb, subresource, item }) => {
      if (authVerb === 'create' && subresource === 'eviction') {
        podReviews.add(item.metadata?.name);

        return !item.metadata?.name;
      }

      return true;
    };

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();
    expect(podReviews.size).toBeGreaterThan(0);
    expect([...podReviews].every(name => !!name)).toBe(true);
  });

  it('keeps pending eviction reviews mounted while node update permission changes', async () => {
    let nodeUpdateAllowed = true;
    useList.mockReturnValue({ items: [pod()], isSuccess: true });
    authResultRef.current = ({ authVerb }) => (authVerb === 'update' ? nodeUpdateAllowed : true);
    authPendingRef.current = ({ authVerb, subresource }) =>
      authVerb === 'create' && subresource === 'eviction';

    const view = () => (
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );
    const { rerender } = render(view());
    const reviewer = await waitFor(() => {
      const element = document.querySelector('[data-subresource="eviction"]');
      expect(element).not.toBeNull();

      return element;
    });

    nodeUpdateAllowed = false;
    rerender(view());
    await waitFor(() => expect(document.querySelector('[data-authverb="update"]')).toBeNull());
    expect(document.querySelector('[data-subresource="eviction"]')).toBe(reviewer);

    nodeUpdateAllowed = true;
    rerender(view());
    await waitFor(() => expect(document.querySelector('[data-authverb="update"]')).not.toBeNull());
    expect(document.querySelector('[data-subresource="eviction"]')).toBe(reviewer);
  });

  it('keeps pending authorization slots occupied while pods churn', () => {
    const originals = Array.from({ length: 5 }, (_, index) => {
      const workload = pod() as any;
      workload.metadata.name = `original-${index}`;
      workload.metadata.uid = `original-${index}`;
      return workload;
    });
    const replacements = Array.from({ length: 5 }, (_, index) => {
      const workload = pod() as any;
      workload.metadata.name = `replacement-${index}`;
      workload.metadata.uid = `replacement-${index}`;
      return workload;
    });
    const mounted = new Set<string>();
    useList.mockReturnValue({ items: originals, isSuccess: true });
    authResultRef.current = () => true;
    authPendingRef.current = ({ authVerb, subresource, item }) => {
      if (authVerb !== 'create' || subresource !== 'eviction') {
        return false;
      }

      if (!item.metadata) {
        return false;
      }

      mounted.add(item.metadata.name);
      return true;
    };

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(mounted.size).toBe(5);
    useList.mockReturnValue({ items: replacements, isSuccess: true });
    rerender(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(mounted.size).toBe(5);
    expect([...mounted].every(name => name.startsWith('original-'))).toBe(true);
  });

  it('preserves the refresh deadline across sustained pod arrivals', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });

    try {
      const nodeItem = {
        ...node,
        _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
        getName: () => 'worker',
        getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
      };
      const firstPod = {
        ...pod(),
        metadata: { ...pod().metadata, name: 'first-pod', uid: 'first-pod' },
        _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
        getName: () => 'first-pod',
        getNamespace: () => 'default',
        getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
      };
      let resolveArrival: () => void = () => {};
      const arrival = {
        ...pod(),
        metadata: { ...pod().metadata, name: 'arrival', uid: 'arrival' },
        _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
        getName: () => 'arrival',
        getNamespace: () => 'default',
        getAuthorization: vi.fn(
          () =>
            new Promise(resolve => {
              resolveArrival = () => resolve({ status: { allowed: true } });
            })
        ),
      };

      realAuthVisibleRef.current = true;
      useGet.mockReturnValue([nodeItem, null]);
      useList.mockReturnValue({ items: [firstPod], isSuccess: true });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = () => (
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
              <NodeDetails name="worker" cluster="cluster-a" />
            </ThemeProvider>
          </TestContext>
        </QueryClientProvider>
      );

      const { rerender } = render(view());
      await waitFor(() => expect(firstPod.getAuthorization).toHaveBeenCalledTimes(1));

      await act(async () => {
        vi.advanceTimersByTime(30 * 1000);
      });
      useList.mockReturnValue({ items: [firstPod, arrival], isSuccess: true });
      rerender(view());
      await waitFor(() => expect(arrival.getAuthorization).toHaveBeenCalledTimes(1));

      await act(async () => {
        vi.advanceTimersByTime(31 * 1000);
      });
      expect(firstPod.getAuthorization).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveArrival();
      });
      await waitFor(() => expect(firstPod.getAuthorization).toHaveBeenCalledTimes(2));
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes authorization state for pods that leave the node', async () => {
    const workload = pod() as any;
    workload.metadata.name = 'churned';
    workload.metadata.uid = 'churned-uid';
    let checks = 0;
    useList.mockReturnValue({ items: [workload], isSuccess: true });
    authResultRef.current = ({ authVerb, subresource, item }) => {
      if (authVerb === 'create' && subresource === 'eviction' && item.metadata) {
        checks++;
      }

      return true;
    };

    const view = () => (
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );
    const { rerender } = render(view());
    await waitFor(() => expect(checks).toBe(1));

    useList.mockReturnValue({ items: [], isSuccess: true });
    rerender(view());
    await act(async () => {});

    useList.mockReturnValue({ items: [workload], isSuccess: true });
    rerender(view());
    await waitFor(() => expect(checks).toBe(2));
  });

  it('does not start a refresh round while an authorization request is still pending', () => {
    vi.useFakeTimers();

    try {
      const workloads = Array.from({ length: 6 }, (_, index) => {
        const workload = pod() as any;
        workload.metadata.name = `slow-${index}`;
        workload.metadata.uid = `slow-${index}`;
        return workload;
      });
      const slowNonces = new Set<string>();
      useList.mockReturnValue({ items: workloads, isSuccess: true });
      authResultRef.current = () => true;
      authPendingRef.current = ({ authVerb, subresource, item, queryNonce }) => {
        if (authVerb !== 'create' || subresource !== 'eviction') {
          return false;
        }

        if (item.metadata?.name === 'slow-0') {
          slowNonces.add(String(queryNonce));
          return true;
        }

        return false;
      };

      render(
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      );

      act(() => vi.advanceTimersByTime(61 * 1000));

      expect(slowNonces.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not require eviction permission for DaemonSet or mirror pods', () => {
    const daemonSetPod = pod() as any;
    daemonSetPod.metadata.ownerReferences = [
      { kind: 'DaemonSet', name: 'agent', apiVersion: 'apps/v1', controller: true },
    ];
    const mirrorPod = pod() as any;
    mirrorPod.metadata.name = 'mirror';
    mirrorPod.metadata.annotations = { 'kubernetes.io/config.mirror': 'hash' };
    useList.mockReturnValue({ items: [daemonSetPod, mirrorPod], isSuccess: true });
    authResultRef.current = ({ authVerb }) => authVerb === 'update';

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument();
  });

  it('authorizes pods added after earlier authorization batches complete', async () => {
    const workloads = Array.from({ length: 6 }, (_, index) => {
      const workload = pod() as any;
      workload.metadata.name = `workload-${index}`;
      workload.metadata.uid = `uid-${index}`;
      return workload;
    });
    const checked = new Set<string>();
    useList.mockReturnValue({ items: workloads, isSuccess: true });
    authResultRef.current = ({ authVerb, subresource, item }) => {
      if (authVerb === 'create' && subresource === 'eviction') {
        if (item.metadata?.name) {
          checked.add(item.metadata.name);
        }
      }

      return true;
    };

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(checked.size).toBe(6));
    expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument();

    const added = pod() as any;
    added.metadata.name = 'added-after-refresh';
    added.metadata.uid = 'uid-added';
    useList.mockReturnValue({ items: [added, ...workloads.slice(1)], isSuccess: true });

    rerender(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(checked).toContain('added-after-refresh'));
    expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument();
  });

  it('reviews pods arriving after existing eviction permission is allowed', async () => {
    const initial = pod() as any;
    initial.metadata.name = 'initial';
    initial.metadata.uid = 'initial';
    const arrival = pod() as any;
    arrival.metadata.name = 'arrival';
    arrival.metadata.uid = 'arrival';
    let arrivalChecks = 0;

    authResultRef.current = ({ authVerb, subresource, item }) => {
      if (
        authVerb === 'create' &&
        subresource === 'eviction' &&
        item.metadata?.uid === arrival.metadata.uid
      ) {
        arrivalChecks++;
      }

      return true;
    };
    useList.mockReturnValue({ items: [initial], isSuccess: true });

    const view = () => (
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );
    const { rerender } = render(view());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument());

    useList.mockReturnValue({ items: [initial, arrival], isSuccess: true });
    rerender(view());

    await waitFor(() => expect(arrivalChecks).toBe(1));
    expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument();
  });

  it('retries a transient eviction authorization failure', async () => {
    let evictionAttempts = 0;
    useList.mockReturnValue({ items: [pod()], isSuccess: true });
    authResultRef.current = () => true;
    authErrorRef.current = ({ authVerb, subresource }) => {
      if (authVerb !== 'create' || subresource !== 'eviction') {
        return false;
      }

      return evictionAttempts++ === 0;
    };

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument());
    expect(evictionAttempts).toBeGreaterThanOrEqual(2);
  });

  it('restarts the real AuthVisible authorization request after a transient failure', async () => {
    const nodeItem = {
      ...node,
      _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
      getName: () => 'worker',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    const workload = {
      ...pod(),
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      getName: () => 'sandboxed',
      getNamespace: () => 'default',
      getAuthorization: vi
        .fn()
        .mockRejectedValueOnce(new Error('temporary review failure'))
        .mockResolvedValue({ status: { allowed: true } }),
    };

    realAuthVisibleRef.current = true;
    useGet.mockReturnValue([nodeItem, null]);
    useList.mockReturnValue({ items: [workload], isSuccess: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      </QueryClientProvider>
    );

    await waitFor(() => expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument());
    expect(workload.getAuthorization).toHaveBeenCalledTimes(2);
  });

  it('refreshes a stale real eviction decision while the action stays mounted', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const nodeItem = {
      ...node,
      _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
      getName: () => 'worker',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    const workload = {
      ...pod(),
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      getName: () => 'sandboxed',
      getNamespace: () => 'default',
      getAuthorization: vi
        .fn()
        .mockResolvedValueOnce({ status: { allowed: false, reason: 'stale denial' } })
        .mockResolvedValue({ status: { allowed: true } }),
    };

    realAuthVisibleRef.current = true;
    useGet.mockReturnValue([nodeItem, null]);
    useList.mockReturnValue({ items: [workload], isSuccess: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
              <NodeDetails name="worker" cluster="cluster-a" />
            </ThemeProvider>
          </TestContext>
        </QueryClientProvider>
      );

      await waitFor(() => expect(workload.getAuthorization).toHaveBeenCalledTimes(1));
      expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();

      await act(async () => {
        vi.advanceTimersByTime(60 * 1000);
      });

      await waitFor(() => expect(workload.getAuthorization).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument()
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows Drain again when a refresh recovers after retries were exhausted', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const nodeItem = {
      ...node,
      _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
      getName: () => 'worker',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    let failing = true;
    const workload = {
      ...pod(),
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      getName: () => 'sandboxed',
      getNamespace: () => 'default',
      getAuthorization: vi.fn(async () => {
        if (failing) {
          throw new Error('temporary review failure');
        }

        return { status: { allowed: true } };
      }),
    };

    realAuthVisibleRef.current = true;
    useGet.mockReturnValue([nodeItem, null]);
    useList.mockReturnValue({ items: [workload], isSuccess: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
              <NodeDetails name="worker" cluster="cluster-a" />
            </ThemeProvider>
          </TestContext>
        </QueryClientProvider>
      );

      // The first attempt and both retries fail, so the pod counts as not authorized.
      await waitFor(() => expect(workload.getAuthorization).toHaveBeenCalledTimes(3));
      expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();

      failing = false;
      await act(async () => {
        vi.advanceTimersByTime(60 * 1000);
      });

      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument()
      );
      expect(workload.getAuthorization).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps refresh rounds within the authorization concurrency limit', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const nodeItem = {
      ...node,
      _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
      getName: () => 'worker',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const calls: Record<string, number> = {};
    const workloads = Array.from({ length: 8 }, (_, index) => ({
      ...pod(),
      metadata: { ...pod().metadata, name: `workload-${index}`, uid: `uid-${index}` },
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      getName: () => `workload-${index}`,
      getNamespace: () => 'default',
      getAuthorization: vi.fn(async () => {
        calls[index] = (calls[index] ?? 0) + 1;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 20));
        inFlight--;
        return { status: { allowed: true } };
      }),
    }));

    realAuthVisibleRef.current = true;
    useGet.mockReturnValue([nodeItem, null]);
    useList.mockReturnValue({ items: workloads, isSuccess: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TestContext>
            <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
              <NodeDetails name="worker" cluster="cluster-a" />
            </ThemeProvider>
          </TestContext>
        </QueryClientProvider>
      );

      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument()
      );
      expect(maxInFlight).toBeLessThanOrEqual(5);
      maxInFlight = 0;

      await act(async () => {
        vi.advanceTimersByTime(60 * 1000);
      });

      // The previous decisions keep Drain visible while the new round runs.
      expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument();
      await waitFor(() => expect(Object.values(calls).every(count => count === 2)).toBe(true));
      expect(Object.keys(calls)).toHaveLength(8);
      expect(maxInFlight).toBeGreaterThan(0);
      expect(maxInFlight).toBeLessThanOrEqual(5);
      expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes a refresh when real authorization checks settle in adjacent renders', async () => {
    const nodeItem = {
      ...node,
      _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
      getName: () => 'worker',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    const resolvers = new Map<number, () => void>();
    const workloads = Array.from({ length: 6 }, (_, index) => ({
      ...pod(),
      metadata: { ...pod().metadata, name: `workload-${index}`, uid: `uid-${index}` },
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      getName: () => `workload-${index}`,
      getNamespace: () => 'default',
      getAuthorization: vi.fn(
        () =>
          new Promise(resolve => {
            resolvers.set(index, () => resolve({ status: { allowed: true } }));
          })
      ),
    }));

    realAuthVisibleRef.current = true;
    useGet.mockReturnValue([nodeItem, null]);
    useList.mockReturnValue({ items: workloads, isSuccess: true });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      </QueryClientProvider>
    );

    await waitFor(() => expect(resolvers.size).toBe(5));

    await act(async () => {
      resolvers.get(0)!();
      resolvers.get(1)!();
    });
    await waitFor(() => expect(resolvers.size).toBe(6));

    await act(async () => {
      resolvers.get(5)!();
      resolvers.get(2)!();
      resolvers.get(3)!();
      resolvers.get(4)!();
    });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument());
    expect(workloads.every(workload => workload.getAuthorization.mock.calls.length === 1)).toBe(
      true
    );
  });

  it('does not reuse a stale cached eviction decision after remounting', async () => {
    const nodeItem = {
      ...node,
      _class: () => ({ apiName: 'nodes', apiVersion: 'v1' }),
      getName: () => 'worker',
      getAuthorization: vi.fn().mockResolvedValue({ status: { allowed: true } }),
    };
    let resolveFresh: (value: unknown) => void = () => {};
    const workload = {
      ...pod(),
      _class: () => ({ apiName: 'pods', apiVersion: 'v1' }),
      getName: () => 'sandboxed',
      getNamespace: () => 'default',
      getAuthorization: vi
        .fn()
        .mockResolvedValueOnce({ status: { allowed: true } })
        .mockImplementationOnce(() => new Promise(resolve => (resolveFresh = resolve))),
    };

    realAuthVisibleRef.current = true;
    useGet.mockReturnValue([nodeItem, null]);
    useList.mockReturnValue({ items: [workload], isSuccess: true });
    // A long staleTime keeps the first decision cached, as the app's query client does.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 3 * 60 * 1000 } },
    });
    const view = () => (
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      </QueryClientProvider>
    );

    const first = render(view());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Drain' })).toBeInTheDocument());
    first.unmount();

    render(view());
    await waitFor(() => expect(workload.getAuthorization).toHaveBeenCalledTimes(2));
    // The cached "allowed" from the first mount must not show Drain while the fresh check runs.
    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();

    await act(async () => {
      resolveFresh({ status: { allowed: false, reason: 'revoked' } });
    });
    expect(screen.queryByRole('button', { name: 'Drain' })).not.toBeInTheDocument();
  });

  it('renders charts, system info, extraInfo, and Ready/Conditions labels', () => {
    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByTestId('cpu-chart')).toBeInTheDocument();
    expect(screen.getByText('amd64')).toBeInTheDocument();
    expect(screen.getByText('linux')).toBeInTheDocument();
    expect(screen.getByText('10.244.0.0/24')).toBeInTheDocument();
    expect(screen.getByText('10.0.0.1')).toBeInTheDocument();
    expect(screen.getByText('default-pool')).toBeInTheDocument();
    expect(screen.getByText('Scheduling Enabled')).toBeInTheDocument();
    expect(screen.getByText('Yes')).toBeInTheDocument();
  });

  it('shows every pod CIDR of a dual-stack node and hides the row when there is none', () => {
    const renderNode = (spec: Record<string, unknown>) => {
      useGet.mockReturnValue([{ ...node, spec: { ...node.spec, ...spec } }, null]);
      return render(
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      );
    };

    // podCIDR only holds the first range; podCIDRs has one per IP family.
    const { unmount } = renderNode({
      podCIDR: '10.244.0.0/24',
      podCIDRs: ['10.244.0.0/24', 'fd00:10:244::/64'],
    });
    expect(screen.getByText('10.244.0.0/24, fd00:10:244::/64')).toBeInTheDocument();
    unmount();

    // Clusters whose CNI does its own IPAM leave both fields empty.
    renderNode({ podCIDR: '', podCIDRs: [] });
    expect(screen.queryByText('Pod CIDR')).not.toBeInTheDocument();
  });

  it('shows the Kube Proxy Version only when the node reports one', () => {
    const renderNode = (kubeProxyVersion: string) => {
      useGet.mockReturnValue([
        {
          ...node,
          status: { ...node.status, nodeInfo: { ...node.status.nodeInfo, kubeProxyVersion } },
        },
        null,
      ]);
      return render(
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      );
    };

    // Newer kubelets leave the deprecated field empty.
    const { unmount } = renderNode('');
    expect(screen.queryByText('Kube Proxy Version')).not.toBeInTheDocument();
    expect(screen.getByText('Kubelet Version')).toBeInTheDocument();
    unmount();

    renderNode('v1.29.0');
    const row = screen.getByText('Kube Proxy Version').closest('dt')?.nextElementSibling;
    expect(row).toHaveTextContent('v1.29.0');
  });

  it('renders unschedulable drained/undrained labels and Not ready state', () => {
    const cordonedNode = {
      ...node,
      spec: { ...node.spec, unschedulable: true },
      status: { ...node.status, conditions: [], nodeInfo: undefined },
      jsonData: { ...node.jsonData, spec: { unschedulable: true } },
    };
    useGet.mockReturnValue([cordonedNode, null]);
    useList.mockReturnValue({ items: [], isSuccess: true });

    const { rerender } = render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByText('Not ready yet!')).toBeInTheDocument();
    expect(screen.getByText('Scheduling Disabled (Drained)')).toBeInTheDocument();
    expect(screen.getByText('No')).toBeInTheDocument();

    // With non-daemonset pod, shows Scheduling Disabled (not drained)
    useList.mockReturnValue({
      items: [pod()],
      isSuccess: true,
    });
    rerender(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );
    expect(screen.getByText('Scheduling Disabled')).toBeInTheDocument();
  });

  it('explains reported drain conditions without interpreting them as current state', () => {
    useGet.mockReturnValue([
      {
        ...node,
        status: {
          ...node.status,
          conditions: [
            { type: 'DrainInProgress', status: 'False' },
            { type: 'Drained', status: 'True' },
          ],
        },
      },
      null,
    ]);

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    expect(screen.getByTestId('conditions-table')).toBeInTheDocument();
    expect(screen.getByText(/Drain conditions are best-effort observations/)).toBeInTheDocument();
    expect(screen.getByText('Scheduling Enabled')).toBeInTheDocument();
  });

  it('hides the drain explanation when drain conditions are absent or cleared', () => {
    const renderWithConditions = (conditions: { type: string; status: string }[]) => {
      useGet.mockReturnValue([{ ...node, status: { ...node.status, conditions } }, null]);
      return render(
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      );
    };

    const { unmount } = renderWithConditions([{ type: 'Ready', status: 'True' }]);
    expect(screen.getByTestId('conditions-table')).toBeInTheDocument();
    expect(screen.queryByText(/Drain conditions are best-effort/)).not.toBeInTheDocument();
    unmount();

    // kubectl uncordon leaves both conditions behind with status False.
    renderWithConditions([
      { type: 'DrainInProgress', status: 'False' },
      { type: 'Drained', status: 'False' },
    ]);
    expect(screen.getByTestId('conditions-table')).toBeInTheDocument();
    expect(screen.queryByText(/Drain conditions are best-effort/)).not.toBeInTheDocument();
  });

  it('keeps the conditions table mounted when the drain explanation toggles', () => {
    const renderWithStatus = (status: string) => {
      useGet.mockReturnValue([
        { ...node, status: { ...node.status, conditions: [{ type: 'DrainInProgress', status }] } },
        null,
      ]);
      return (
        <TestContext>
          <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
            <NodeDetails name="worker" cluster="cluster-a" />
          </ThemeProvider>
        </TestContext>
      );
    };

    const { rerender } = render(renderWithStatus('False'));
    expect(screen.queryByText(/Drain conditions are best-effort/)).not.toBeInTheDocument();

    rerender(renderWithStatus('True'));
    expect(screen.getByText(/Drain conditions are best-effort/)).toBeInTheDocument();

    rerender(renderWithStatus('False'));
    expect(screen.queryByText(/Drain conditions are best-effort/)).not.toBeInTheDocument();

    expect(conditionsTableRef).toHaveBeenCalledTimes(1);
    expect(conditionsTableRef).toHaveBeenCalledWith(screen.getByTestId('conditions-table'));
  });

  it('handles cordon and drain actions with status polling', async () => {
    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    // Click Cordon
    fireEvent.click(screen.getByRole('button', { name: 'Cordon' }));
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
    await dispatchSpy.mock.calls[0][0].fn();
    expect(mockApply).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { name: 'worker' },
        spec: expect.objectContaining({ unschedulable: true }),
      }),
      'cluster-a'
    );

    // Click Drain -> opens ConfirmDialog -> confirm
    mockDrainNodeStatus
      .mockResolvedValueOnce({ id: 'in-progress' })
      .mockResolvedValueOnce({ id: 'success' });

    fireEvent.click(screen.getByRole('button', { name: 'Drain' }));
    expect(screen.getByText(/Are you sure you want to drain the node worker/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

    expect(dispatchSpy).toHaveBeenCalledTimes(2);
    await dispatchSpy.mock.calls[1][0].fn();
    expect(mockDrainNode).toHaveBeenCalledWith('cluster-a', 'worker');
    await waitFor(() => {
      expect(mockDrainNodeStatus).toHaveBeenCalledWith('cluster-a', 'worker');
    });
    await waitFor(
      () => {
        expect(mockDrainNodeStatus).toHaveBeenCalledTimes(2);
      },
      { timeout: 3000 }
    );
  });

  it('handles drain status error and rejection', async () => {
    mockDrainNodeStatus
      .mockResolvedValueOnce({ id: 'error: failed to evict' })
      .mockRejectedValueOnce(new Error('network error'));

    render(
      <TestContext>
        <ThemeProvider theme={createMuiTheme({ name: 'test' })}>
          <NodeDetails name="worker" cluster="cluster-a" />
        </ThemeProvider>
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Drain' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await dispatchSpy.mock.calls[0][0].fn();

    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith('error: failed to evict', {
        variant: 'error',
      });
    });

    mockEnqueueSnackbar.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Drain' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await dispatchSpy.mock.calls[1][0].fn();

    await waitFor(() => {
      expect(mockEnqueueSnackbar).toHaveBeenCalledWith('network error', {
        variant: 'error',
      });
    });
  });

  it('renders NodeReadyLabel directly for ready and not-ready nodes', () => {
    const { rerender } = render(
      <TestContext>
        <NodeReadyLabel node={node as any} />
      </TestContext>
    );
    expect(screen.getByText('Yes')).toBeInTheDocument();

    rerender(
      <TestContext>
        <NodeReadyLabel node={{ status: { conditions: [] } } as any} />
      </TestContext>
    );
    expect(screen.getByText('No')).toBeInTheDocument();
  });
});
