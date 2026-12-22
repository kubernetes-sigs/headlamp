/*
 * Copyright 2026 The Kubernetes Authors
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
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import CronJob from '../../lib/k8s/cronJob';
import DaemonSet from '../../lib/k8s/daemonSet';
import Deployment from '../../lib/k8s/deployment';
import Job from '../../lib/k8s/job';
import JobSet from '../../lib/k8s/jobSet';
import LeaderWorkerSet from '../../lib/k8s/leaderWorkerSet';
import Namespace from '../../lib/k8s/namespace';
import Pod from '../../lib/k8s/pod';
import ReplicaSet from '../../lib/k8s/replicaSet';
import StatefulSet from '../../lib/k8s/statefulSet';
import type { Workload, WorkloadClass } from '../../lib/k8s/Workload';
import { createMuiTheme } from '../../lib/themes';
import { setNamespaceFilter } from '../../redux/filterSlice';
import defaultStore from '../../redux/stores/store';
import { TestContext } from '../../test';
import Overview from './Overview';

const theme = createMuiTheme({ name: 'light', base: 'light' });

const WORKLOAD_CLASSES: WorkloadClass[] = [
  Pod,
  Deployment,
  StatefulSet,
  DaemonSet,
  ReplicaSet,
  Job,
  CronJob,
  JobSet,
  LeaderWorkerSet,
];

const TILE_LABELS = [
  'Pods',
  'Deployments',
  'Stateful Sets',
  'Daemon Sets',
  'Replica Sets',
  'Jobs',
  'Cron Jobs',
  'Job Sets',
  'Leader Worker Sets',
];

function makeListResult(
  items: Workload[] | null,
  options: {
    error?: ApiError | null;
    errors?: ApiError[] | null;
    clusterResults?: Record<string, unknown>;
    isFetching?: boolean;
  } = {}
) {
  const {
    error = null,
    errors = error ? [error] : null,
    clusterResults,
    isFetching = false,
  } = options;
  return {
    data: items === null ? null : ([] as unknown[]),
    dataUpdatedAt: items === null ? 0 : 1,
    items,
    error,
    errors,
    watchErrors: [],
    clusterResults,
    isFetching,
    isError: !!error,
    isLoading: items === null && !error,
    isSuccess: items !== null && !error,
    status: error
      ? ('error' as const)
      : items !== null
      ? ('success' as const)
      : ('pending' as const),
    *[Symbol.iterator]() {
      yield items;
      yield error;
    },
  } as unknown as ReturnType<WorkloadClass['useList']>;
}

function mockWorkloadLists(
  overrides: Partial<Record<string, ReturnType<typeof makeListResult>>> = {},
  fallbackItems: Workload[] | null = null
) {
  vi.spyOn(Namespace, 'useList').mockReturnValue(makeListResult([]) as any);
  for (const workloadClass of WORKLOAD_CLASSES) {
    const result = overrides[workloadClass.className] ?? makeListResult(fallbackItems);
    vi.spyOn(workloadClass, 'useList').mockReturnValue(result as any);
  }
}

function renderOverview(queryClient?: QueryClient) {
  const client =
    queryClient ??
    new QueryClient({
      defaultOptions: {
        queries: { retry: false },
      },
    });

  return render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={theme}>
        <TestContext>
          <Overview />
        </TestContext>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

function makePod(name: string) {
  return new Pod(
    {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        namespace: 'default',
        uid: `${name}-uid`,
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      spec: { containers: [] },
      status: {
        phase: 'Running',
        conditions: [{ type: 'Ready', status: 'True' }],
      },
    } as any,
    'test-cluster'
  );
}

function makeDeployment(
  name: string,
  readyReplicas: number,
  replicas: number,
  namespace = 'default'
) {
  return new Deployment(
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: {
        name,
        namespace,
        uid: `${name}-uid`,
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      spec: { replicas, selector: { matchLabels: { app: name } }, template: {} },
      status: { replicas, readyReplicas },
    } as any,
    'test-cluster'
  );
}

function makeJob(name: string) {
  return new Job(
    {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name,
        namespace: 'default',
        uid: `${name}-uid`,
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      spec: { template: { spec: { containers: [], nodeName: 'node-1' } } },
      status: {
        succeeded: 1,
        conditions: [{ type: 'Complete', status: 'True' }],
      },
    } as any,
    'test-cluster'
  );
}

describe('Workload Overview', () => {
  afterEach(() => {
    cleanup();
    defaultStore.dispatch(setNamespaceFilter([]));
    vi.restoreAllMocks();
  });

  it('(a) shows loaders on all 9 tiles and the table while all lists are null', () => {
    mockWorkloadLists({}, null);

    renderOverview();

    for (const label of TILE_LABELS) {
      expect(screen.getByRole('progressbar', { name: `Loading data for ${label}` })).toBeVisible();
    }
    expect(screen.getAllByText('…')).toHaveLength(TILE_LABELS.length);
    expect(screen.queryByText('0 Healthy')).not.toBeInTheDocument();
    expect(screen.queryByText('0 Running')).not.toBeInTheDocument();

    expect(screen.getByRole('progressbar', { name: 'Loading table data' })).toBeVisible();
    expect(screen.queryByText('No data to be shown.')).not.toBeInTheDocument();
  });

  it('(b) keeps the table loading while some lists are loaded and one is still null', () => {
    mockWorkloadLists(
      {
        CronJob: makeListResult(null),
        Deployment: makeListResult([makeDeployment('web-deploy', 1, 1)]),
      },
      []
    );

    renderOverview();

    expect(screen.getByText('1 Running')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Loading data for Cron Jobs' })).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Loading table data' })).toBeVisible();
    expect(screen.queryByText('web-deploy')).not.toBeInTheDocument();
    expect(screen.queryByText('No data to be shown.')).not.toBeInTheDocument();
  });

  it('(c) shows zero counts and empty table message when all lists resolve to []', () => {
    mockWorkloadLists({}, []);

    renderOverview();

    expect(screen.getAllByText('0 Healthy')).toHaveLength(5);
    expect(screen.getAllByText('0 Running')).toHaveLength(4);
    expect(screen.queryByText('…')).not.toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();

    expect(screen.getByRole('status')).toHaveTextContent('No data to be shown.');
    expect(screen.getAllByText('No data to be shown.')).toHaveLength(2);
  });

  it('(d) settles JobSet and LeaderWorkerSet 404s to 0 without hanging in loading', () => {
    const missingCrdError = new ApiError('the server could not find the requested resource', {
      status: 404,
    });

    mockWorkloadLists(
      {
        Pod: makeListResult([makePod('api-pod')]),
        Deployment: makeListResult([makeDeployment('web-deployment', 1, 1)]),
        JobSet: makeListResult(null, { error: missingCrdError }),
        LeaderWorkerSet: makeListResult(null, { error: missingCrdError }),
      },
      []
    );

    renderOverview();

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading table data')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('web-deployment')).toBeVisible();
    expect(screen.getAllByText('0 Healthy')).toHaveLength(4);
  });

  it('(e) ends loading and surfaces blockingError for a non-404 error on a required list with null items', () => {
    const serverError = new ApiError('Internal server error', { status: 500 });

    mockWorkloadLists(
      {
        Deployment: makeListResult(null, { error: serverError }),
      },
      []
    );

    renderOverview();

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByText('…')).not.toBeInTheDocument();
    expect(screen.getAllByText('Internal server error').length).toBeGreaterThan(0);
  });

  it('(f) renders tile counts and table rows when lists resolve with data', () => {
    mockWorkloadLists(
      {
        Pod: makeListResult([makePod('api-pod-1'), makePod('api-pod-2')]),
        Deployment: makeListResult([
          makeDeployment('nginx-deployment', 2, 2),
          makeDeployment('broken-deployment', 0, 1),
        ]),
        Job: makeListResult([makeJob('nightly-backup')]),
      },
      []
    );

    renderOverview();

    expect(screen.getByText('2 Healthy')).toBeVisible();
    expect(screen.getByText('1 Failed / 1 Running')).toBeVisible();
    expect(screen.getByText('1 Healthy')).toBeVisible();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();

    expect(screen.getByText('nginx-deployment')).toBeVisible();
    expect(screen.getByText('broken-deployment')).toBeVisible();
    expect(screen.getByText('nightly-backup')).toBeVisible();
  });

  it('transitions from loading to loaded when lists resolve out of order and handles one list erroring mid-load', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const serverError = new ApiError('Jobs backend error', { status: 500 });

    mockWorkloadLists(
      {
        Pod: makeListResult([makePod('api-pod')]),
        Job: makeListResult(null, { error: serverError }),
        DaemonSet: makeListResult(null),
      },
      []
    );

    const view = renderOverview(queryClient);

    // DaemonSet is still null, so the table keeps its loader instead of prematurely showing blockingError.
    expect(screen.getByRole('progressbar', { name: 'Loading table data' })).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Loading data for Daemon Sets' })).toBeVisible();
    expect(screen.queryByText('Jobs backend error')).not.toBeInTheDocument();

    // Once DaemonSet resolves empty, all lists are settled and blockingError is displayed.
    mockWorkloadLists(
      {
        Pod: makeListResult([makePod('api-pod')]),
        Job: makeListResult(null, { error: serverError }),
        DaemonSet: makeListResult([]),
      },
      []
    );

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider theme={theme}>
          <TestContext>
            <Overview />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getAllByText('Jobs backend error').length).toBeGreaterThan(0);
  });

  it('keeps rows visible in multi-cluster partial failure without blocking the table', () => {
    const forbidden = new ApiError('Forbidden on cluster-b', {
      status: 403,
      cluster: 'cluster-b',
    });

    mockWorkloadLists(
      {
        Deployment: makeListResult([makeDeployment('healthy-deploy', 1, 1)], {
          error: forbidden,
          errors: [forbidden],
          clusterResults: {
            'cluster-a': { data: { list: { items: [makeDeployment('healthy-deploy', 1, 1)] } } },
          },
        }),
      },
      []
    );

    renderOverview();

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('healthy-deploy')).toBeVisible();
    expect(screen.getByRole('alert')).toBeVisible();
  });

  it('keeps table loading on namespace filter change mid-load and filters once resolved', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockWorkloadLists({ Deployment: makeListResult(null) }, []);

    const view = renderOverview(queryClient);

    act(() => {
      defaultStore.dispatch(setNamespaceFilter(['kube-system']));
    });

    expect(screen.getByRole('progressbar', { name: 'Loading table data' })).toBeVisible();

    mockWorkloadLists(
      {
        Deployment: makeListResult([
          makeDeployment('default-deploy', 1, 1, 'default'),
          makeDeployment('system-deploy', 1, 1, 'kube-system'),
        ]),
      },
      []
    );

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider theme={theme}>
          <TestContext>
            <Overview />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('system-deploy')).toBeVisible();
    expect(screen.queryByText('default-deploy')).not.toBeInTheDocument();
  });

  it('does not flash spinners during background refetch and cleanly renders on remount', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const deploy = makeDeployment('refetch-deploy', 1, 1);
    mockWorkloadLists({ Deployment: makeListResult([deploy]) }, []);

    const view = renderOverview(queryClient);
    expect(screen.getByText('refetch-deploy')).toBeVisible();

    mockWorkloadLists({ Deployment: makeListResult([deploy], { isFetching: true }) }, []);
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider theme={theme}>
          <TestContext>
            <Overview />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('refetch-deploy')).toBeVisible();

    view.unmount();
    renderOverview(queryClient);
    expect(screen.getByText('refetch-deploy')).toBeVisible();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });
});
