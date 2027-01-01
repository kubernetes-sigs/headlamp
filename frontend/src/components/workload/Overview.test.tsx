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
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import Overview from './Overview';

const theme = createMuiTheme({ name: 'light', base: 'light' });

function makeListResult<T>(
  items: T[] | null,
  overrides: {
    errors?: any[] | null;
    clusterResults?: Record<string, any>;
    hasCompleteSnapshot?: boolean;
  } = {}
) {
  const tuple: any = [items, null, () => {}, () => {}];
  tuple.items = items;
  tuple.errors = overrides.errors ?? null;
  tuple.watchErrors = [];
  tuple.clusterResults = overrides.clusterResults;
  tuple.hasCompleteSnapshot = overrides.hasCompleteSnapshot ?? items !== null;
  return tuple;
}

function makePod(
  name: string,
  {
    cluster = 'cluster-a',
    namespace = 'default',
    jobSetName,
    phase = 'Running',
    ready = true,
    deletionTimestamp,
  }: {
    cluster?: string;
    namespace?: string;
    jobSetName?: string;
    phase?: string;
    ready?: boolean;
    deletionTimestamp?: string;
  } = {}
) {
  return new Pod(
    {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: {
        name,
        namespace,
        uid: `${name}-uid`,
        creationTimestamp: '2026-01-01T00:00:00Z',
        labels: jobSetName ? { 'jobset.sigs.k8s.io/jobset-name': jobSetName } : {},
        ...(deletionTimestamp ? { deletionTimestamp } : {}),
      },
      spec: { containers: [] },
      status: {
        phase,
        conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }],
      },
    } as any,
    cluster
  );
}

function mockWorkloadLists({
  pods = [],
  podsOverrides,
  jobs = [],
  cronJobs = [],
  jobSets = [],
}: {
  pods?: Pod[] | null;
  podsOverrides?: Parameters<typeof makeListResult>[1];
  jobs?: Job[];
  cronJobs?: CronJob[];
  jobSets?: JobSet[];
}) {
  vi.spyOn(Namespace, 'useList').mockReturnValue(makeListResult([]));
  vi.spyOn(Pod, 'useList').mockReturnValue(makeListResult(pods, podsOverrides));
  vi.spyOn(Deployment, 'useList').mockReturnValue(makeListResult([]));
  vi.spyOn(StatefulSet, 'useList').mockReturnValue(makeListResult([]));
  vi.spyOn(DaemonSet, 'useList').mockReturnValue(makeListResult([]));
  vi.spyOn(ReplicaSet, 'useList').mockReturnValue(makeListResult([]));
  vi.spyOn(Job, 'useList').mockReturnValue(makeListResult(jobs));
  vi.spyOn(CronJob, 'useList').mockReturnValue(makeListResult(cronJobs));
  vi.spyOn(JobSet, 'useList').mockReturnValue(makeListResult(jobSets));
  vi.spyOn(LeaderWorkerSet, 'useList').mockReturnValue(makeListResult([]));
}

function getPodsCell(rowName: string) {
  const link = screen.getByRole('link', { name: rowName });
  const row = link.closest('tr');
  expect(row).not.toBeNull();
  const cells = within(row!).getAllByRole('cell');
  // Checkbox, Kind, Name, Namespace, Pods, Age, Row Actions
  return cells[4].textContent;
}

function renderOverview() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider theme={theme}>
        <TestContext>
          <Overview />
        </TestContext>
      </ThemeProvider>
    </QueryClientProvider>
  );
}

describe('Workloads Overview Pods column', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows ready/total for Jobs using default parallelism and - for CronJobs', () => {
    const runningJob = new Job(
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: 'demo-running-job',
          namespace: 'default',
          uid: 'job-1',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: { parallelism: 3, completions: 5 },
        status: { active: 2, ready: 1 },
      } as any,
      'cluster-a'
    );
    const completionsOnlyJob = new Job(
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: 'demo-completions-only-job',
          namespace: 'default',
          uid: 'job-3',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: { completions: 4 },
        status: {},
      } as any,
      'cluster-a'
    );
    const completedJob = new Job(
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: 'demo-completed-job',
          namespace: 'default',
          uid: 'job-2',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {},
        status: { succeeded: 1 },
      } as any,
      'cluster-a'
    );
    const cronJob = new CronJob(
      {
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: {
          name: 'demo-cronjob',
          namespace: 'default',
          uid: 'cj-1',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: { suspend: false, schedule: '0 * * * *' },
        status: { active: [{ name: 'demo-running-job' }] },
      } as any,
      'cluster-a'
    );

    mockWorkloadLists({
      jobs: [runningJob, completionsOnlyJob, completedJob],
      cronJobs: [cronJob],
    });

    renderOverview();

    expect(getPodsCell('demo-running-job')).toBe('1/3');
    expect(getPodsCell('demo-completions-only-job')).toBe('0/1');
    expect(getPodsCell('demo-completed-job')).toBe('0/1');
    expect(getPodsCell('demo-cronjob')).toBe('-');
  });

  it('aggregates JobSet pod counts from matching ready Pods and replicatedJobs spec', () => {
    const trainingSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'training',
          namespace: 'default',
          uid: 'js-1',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'leader', replicas: 1, template: { spec: { parallelism: 1 } } },
            {
              name: 'workers',
              replicas: 2,
              template: { spec: { parallelism: 3, completions: 6 } },
            },
          ],
        },
        // Child job readiness reports 1, which must not be shown as pod count.
        status: {
          replicatedJobsStatus: [
            { name: 'leader', ready: 1 },
            { name: 'workers', ready: 0 },
          ],
        },
      } as any,
      'cluster-a'
    );
    const cappedSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'capped',
          namespace: 'default',
          uid: 'js-2',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            {
              name: 'workers',
              replicas: 1,
              template: { spec: { parallelism: 3, completions: 1 } },
            },
          ],
        },
      } as any,
      'cluster-a'
    );
    const defaultParallelismSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'default-parallelism',
          namespace: 'default',
          uid: 'js-4',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            {
              name: 'workers',
              replicas: 1,
              template: { spec: { completions: 4 } },
            },
          ],
        },
      } as any,
      'cluster-a'
    );
    const emptySet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'empty',
          namespace: 'default',
          uid: 'js-3',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 0, template: { spec: { parallelism: 3 } } },
          ],
        },
      } as any,
      'cluster-a'
    );

    mockWorkloadLists({
      jobSets: [trainingSet, cappedSet, defaultParallelismSet, emptySet],
      pods: [
        makePod('training-leader-0', { jobSetName: 'training', ready: true }),
        makePod('training-worker-0', { jobSetName: 'training', ready: true }),
        makePod('training-worker-1', { jobSetName: 'training', ready: true }),
        makePod('training-worker-2', { jobSetName: 'training', ready: false }),
        makePod('training-worker-3', {
          jobSetName: 'training',
          ready: true,
          deletionTimestamp: '2026-01-01T00:01:00Z',
        }),
        makePod('training-other-ns', {
          namespace: 'other',
          jobSetName: 'training',
          ready: true,
        }),
        makePod('training-other-cluster', {
          cluster: 'cluster-b',
          jobSetName: 'training',
          ready: true,
        }),
        makePod('training-succeeded', {
          jobSetName: 'training',
          phase: 'Succeeded',
          ready: false,
        }),
      ],
    });

    renderOverview();

    // 1 leader + 2 workers ready out of (1*1 + 2*min(3,6)) = 7 pods.
    expect(getPodsCell('training')).toBe('3/7');
    // min(parallelism=3, completions=1) = 1 pod.
    expect(getPodsCell('capped')).toBe('0/1');
    // Omitted parallelism defaults to 1, matching standalone Jobs.
    expect(getPodsCell('default-parallelism')).toBe('0/1');
    // Explicit replicas: 0 stays 0.
    expect(getPodsCell('empty')).toBe('0/0');
  });

  it('shows - for JobSet when the cluster pod list is unavailable or incomplete', () => {
    const jobSetA = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'set-a',
          namespace: 'default',
          uid: 'js-a',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const jobSetB = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'set-b',
          namespace: 'default',
          uid: 'js-b',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-b'
    );

    mockWorkloadLists({
      jobSets: [jobSetA, jobSetB],
      pods: [makePod('set-a-pod-0', { cluster: 'cluster-a', jobSetName: 'set-a', ready: true })],
      podsOverrides: {
        clusterResults: {
          'cluster-a': { hasCompleteSnapshot: true, isError: false, loadedNamespaces: [''] },
          'cluster-b': { hasCompleteSnapshot: false, isError: true },
        },
      },
    });

    renderOverview();

    expect(getPodsCell('set-a')).toBe('1/2');
    expect(getPodsCell('set-b')).toBe('-');
  });

  it('shows - for JobSet when clusterResults omits the cluster entry despite hasCompleteSnapshot', () => {
    const jobSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'suppressed-set',
          namespace: 'default',
          uid: 'js-suppressed',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );

    mockWorkloadLists({
      jobSets: [jobSet],
      pods: [],
      podsOverrides: {
        hasCompleteSnapshot: true,
        clusterResults: {},
      },
    });

    renderOverview();

    expect(getPodsCell('suppressed-set')).toBe('-');
  });

  it('shows - for JobSets in unqueried namespaces when Pod queries are restricted', () => {
    const teamASet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'team-a-set',
          namespace: 'team-a',
          uid: 'js-team-a',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const teamAEmptySet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'team-a-empty-set',
          namespace: 'team-a',
          uid: 'js-team-a-empty',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const teamBSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'team-b-set',
          namespace: 'team-b',
          uid: 'js-team-b',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );

    mockWorkloadLists({
      jobSets: [teamASet, teamAEmptySet, teamBSet],
      pods: [
        makePod('team-a-pod-0', {
          cluster: 'cluster-a',
          namespace: 'team-a',
          jobSetName: 'team-a-set',
          ready: true,
        }),
      ],
      podsOverrides: {
        hasCompleteSnapshot: true,
        clusterResults: {
          'cluster-a': {
            hasCompleteSnapshot: true,
            isError: false,
            loadedNamespaces: ['team-a'],
          },
        },
      },
    });

    renderOverview();

    expect(getPodsCell('team-a-set')).toBe('1/2');
    expect(getPodsCell('team-a-empty-set')).toBe('0/2');
    expect(getPodsCell('team-b-set')).toBe('-');
  });

  it('covers multiple queried namespaces and fails closed when loadedNamespaces is absent', () => {
    const teamASet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'multi-ns-a',
          namespace: 'team-a',
          uid: 'js-multi-a',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const teamCSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'multi-ns-c',
          namespace: 'team-c',
          uid: 'js-multi-c',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const teamBSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'multi-ns-b',
          namespace: 'team-b',
          uid: 'js-multi-b',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const unknownScopeSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'unknown-scope-set',
          namespace: 'team-a',
          uid: 'js-unknown-scope',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-c'
    );

    mockWorkloadLists({
      jobSets: [teamASet, teamCSet, teamBSet, unknownScopeSet],
      pods: [
        makePod('team-a-pod-0', {
          cluster: 'cluster-a',
          namespace: 'team-a',
          jobSetName: 'multi-ns-a',
          ready: true,
        }),
        makePod('team-c-pod-0', {
          cluster: 'cluster-a',
          namespace: 'team-c',
          jobSetName: 'multi-ns-c',
          ready: true,
        }),
      ],
      podsOverrides: {
        hasCompleteSnapshot: true,
        clusterResults: {
          'cluster-a': {
            hasCompleteSnapshot: true,
            isError: false,
            loadedNamespaces: ['team-a', 'team-c'],
          },
          'cluster-c': {
            hasCompleteSnapshot: true,
            isError: false,
          },
        },
      },
    });

    renderOverview();

    expect(getPodsCell('multi-ns-a')).toBe('1/2');
    expect(getPodsCell('multi-ns-c')).toBe('1/2');
    expect(getPodsCell('multi-ns-b')).toBe('-');
    expect(getPodsCell('unknown-scope-set')).toBe('-');
  });

  it('updates JobSet pod counts when Pod coverage metadata changes with identical item arrays', () => {
    const jobSet = new JobSet(
      {
        apiVersion: 'jobset.x-k8s.io/v1alpha2',
        kind: 'JobSet',
        metadata: {
          name: 'rerender-set',
          namespace: 'team-a',
          uid: 'js-rerender',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: {
          replicatedJobs: [
            { name: 'workers', replicas: 1, template: { spec: { parallelism: 2 } } },
          ],
        },
      } as any,
      'cluster-a'
    );
    const pods = [
      makePod('rerender-pod-0', {
        cluster: 'cluster-a',
        namespace: 'team-a',
        jobSetName: 'rerender-set',
        ready: true,
      }),
    ];
    const jobSets = [jobSet];
    const empty: any[] = [];

    const setPodOverrides = (podsOverrides: Parameters<typeof makeListResult>[1]) => {
      vi.spyOn(Pod, 'useList').mockReturnValue(makeListResult(pods, podsOverrides));
    };

    vi.spyOn(Namespace, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(Deployment, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(StatefulSet, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(DaemonSet, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(ReplicaSet, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(Job, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(CronJob, 'useList').mockReturnValue(makeListResult(empty));
    vi.spyOn(JobSet, 'useList').mockReturnValue(makeListResult(jobSets));
    vi.spyOn(LeaderWorkerSet, 'useList').mockReturnValue(makeListResult(empty));

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renderTree = () => (
      <QueryClientProvider client={queryClient}>
        <ThemeProvider theme={theme}>
          <TestContext>
            <Overview />
          </TestContext>
        </ThemeProvider>
      </QueryClientProvider>
    );

    setPodOverrides({
      hasCompleteSnapshot: false,
      clusterResults: {
        'cluster-a': { hasCompleteSnapshot: false, isError: false },
      },
    });
    const { rerender } = render(renderTree());
    expect(getPodsCell('rerender-set')).toBe('-');

    setPodOverrides({
      hasCompleteSnapshot: true,
      clusterResults: {
        'cluster-a': {
          hasCompleteSnapshot: true,
          isError: false,
          loadedNamespaces: ['team-a'],
        },
      },
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('1/2');

    setPodOverrides({
      hasCompleteSnapshot: true,
      clusterResults: {
        'cluster-a': {
          hasCompleteSnapshot: true,
          isError: false,
          loadedNamespaces: ['team-b'],
        },
      },
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('-');

    setPodOverrides({
      hasCompleteSnapshot: true,
      clusterResults: {
        'cluster-a': {
          hasCompleteSnapshot: true,
          isError: false,
          loadedNamespaces: ['team-a'],
        },
      },
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('1/2');

    setPodOverrides({
      hasCompleteSnapshot: true,
      clusterResults: {
        'cluster-a': {
          hasCompleteSnapshot: true,
          isError: true,
          loadedNamespaces: ['team-a'],
        },
      },
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('-');

    setPodOverrides({
      hasCompleteSnapshot: true,
      errors: null,
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('1/2');

    setPodOverrides({
      hasCompleteSnapshot: true,
      errors: [{ message: 'pod list failed', cluster: 'cluster-a' }],
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('-');

    setPodOverrides({
      hasCompleteSnapshot: false,
      errors: null,
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('-');

    setPodOverrides({
      hasCompleteSnapshot: true,
      errors: null,
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('1/2');

    setPodOverrides({
      hasCompleteSnapshot: true,
      errors: [{ message: 'global pod list failed' }],
    });
    rerender(renderTree());
    expect(getPodsCell('rerender-set')).toBe('-');
  });

  it('sorts CronJobs (-) separately from 0/0 workloads in the Pods column', async () => {
    const cronJob = new CronJob(
      {
        apiVersion: 'batch/v1',
        kind: 'CronJob',
        metadata: {
          name: 'sort-cronjob',
          namespace: 'default',
          uid: 'cj-sort',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: { suspend: false, schedule: '0 * * * *' },
        status: {},
      } as any,
      'cluster-a'
    );
    const zeroJob = new Job(
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: 'sort-zero-job',
          namespace: 'default',
          uid: 'job-zero',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: { parallelism: 0 },
        status: {},
      } as any,
      'cluster-a'
    );
    const runningJob = new Job(
      {
        apiVersion: 'batch/v1',
        kind: 'Job',
        metadata: {
          name: 'sort-running-job',
          namespace: 'default',
          uid: 'job-run',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        spec: { parallelism: 3 },
        status: { ready: 2 },
      } as any,
      'cluster-a'
    );

    mockWorkloadLists({ jobs: [runningJob, zeroJob], cronJobs: [cronJob] });

    renderOverview();

    const podsHeader = screen.getByRole('columnheader', { name: /Pods/i });
    const sortButton = within(podsHeader).getByRole('button', { name: /Sort by Pods/i });
    fireEvent.click(sortButton);

    const rowsAsc = await screen.findAllByRole('row');
    const namesAsc = rowsAsc.slice(1).map(row => within(row).getAllByRole('cell')[2].textContent);
    expect(namesAsc).toEqual(['sort-cronjob', 'sort-zero-job', 'sort-running-job']);

    fireEvent.click(sortButton);

    const rowsDesc = await screen.findAllByRole('row');
    const namesDesc = rowsDesc.slice(1).map(row => within(row).getAllByRole('cell')[2].textContent);
    expect(namesDesc).toEqual(['sort-running-job', 'sort-zero-job', 'sort-cronjob']);
  });
});
