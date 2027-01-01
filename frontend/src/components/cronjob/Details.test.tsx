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

import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestContext } from '../../test';
import CronJobDetails from './Details';

const OWNER_CLUSTER = 'owner-cluster';
const OTHER_CLUSTER = 'other-cluster';

const { mockPost, mockPut, capturedAction, mockUseGet, authVisibleProps } = vi.hoisted(() => ({
  mockPost: vi.fn().mockResolvedValue({}),
  mockPut: vi.fn().mockResolvedValue({}),
  authVisibleProps: [] as Array<{ authVerb: string; item: any; cluster?: string }>,
  capturedAction: { current: null as null | (() => Promise<void>) },
  mockUseGet: vi.fn(),
}));

vi.mock('../../lib/k8s/api/v1/clusterRequests', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/k8s/api/v1/clusterRequests')>()),
  clusterRequest: vi.fn().mockResolvedValue({
    resources: [{ kind: 'Job', name: 'jobs', namespaced: true }],
  }),
  post: mockPost,
  put: mockPut,
}));

vi.mock('../../lib/k8s/cronJob', () => ({
  default: { kind: 'CronJob', useGet: mockUseGet },
}));

vi.mock('../../lib/k8s/job', async () => {
  const { apiFactoryWithNamespace } = await import('../../lib/k8s/api/v1/factories');
  return {
    default: {
      kind: 'Job',
      apiEndpoint: apiFactoryWithNamespace('batch', 'v1', 'jobs'),
      useList: () => ({ items: [], errors: null, isLoading: false }),
    },
  };
});

vi.mock('../../redux/clusterActionSlice', async importOriginal => ({
  ...(await importOriginal<typeof import('../../redux/clusterActionSlice')>()),
  clusterAction: vi.fn((action: () => Promise<void>) => {
    capturedAction.current = action;
    return { type: 'clusterAction/test' };
  }),
}));

vi.mock('react-i18next', async importOriginal => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

// Render only the action buttons; the rest of the details view is irrelevant here.
vi.mock('../common/Resource', () => ({
  DetailsGrid: ({ actions }: { actions: React.ReactNode[] }) => <div>{actions}</div>,
}));

vi.mock('../common/Resource/AuthVisible', () => ({
  __esModule: true,
  default: ({ children, ...props }: { children: React.ReactNode } & Record<string, any>) => {
    authVisibleProps.push(props as any);
    return <>{children}</>;
  },
}));

vi.mock('../job/List', () => ({ JobsListRenderer: () => null }));

// Only the two schedule formatters are used, and the details grid is stubbed out
// above; importing the real list module drags in an unrelated module cycle.
vi.mock('./List', () => ({
  getSchedule: () => '',
  getLastScheduleTime: () => '',
}));

function makeCronJob(cluster = OWNER_CLUSTER) {
  const jsonData = {
    kind: 'CronJob',
    apiVersion: 'batch/v1',
    metadata: {
      name: 'test-cronjob',
      namespace: 'default',
      uid: 'cronjob-uid-1',
    },
    spec: {
      schedule: '0 0 1 1 *',
      suspend: false,
      jobTemplate: {
        spec: {
          template: {
            spec: {
              restartPolicy: 'Never',
              containers: [{ name: 'hello', image: 'busybox:1.36' }],
            },
          },
        },
      },
    },
  };

  return {
    ...jsonData,
    jsonData,
    // The cluster the CronJob was actually loaded from. getCluster() would report
    // whatever the URL says, which is not necessarily this one.
    cluster,
    getName: () => jsonData.metadata.name,
    getNamespace: () => jsonData.metadata.namespace,
    patch: vi.fn().mockResolvedValue({}),
  };
}

describe('CronJobDetails: Spawn Job', () => {
  beforeEach(() => {
    capturedAction.current = null;
    authVisibleProps.length = 0;
    mockPost.mockClear();
    mockPut.mockClear();
    mockUseGet.mockClear();
    mockUseGet.mockReturnValue([makeCronJob(), null]);
  });

  it('creates the Job to the cluster owning the CronJob', async () => {
    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" cluster={OWNER_CLUSTER} />
      </TestContext>
    );

    fireEvent.click(screen.getByLabelText('translation|Spawn Job'));
    fireEvent.click(screen.getByRole('button', { name: 'translation|Spawn' }));

    // clusterAction defers the callback by CLUSTER_ACTION_GRACE_PERIOD, so the
    // cluster has to be resolved before then rather than when the request runs.
    expect(capturedAction.current).not.toBeNull();
    await capturedAction.current!();

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][3]).toEqual({ cluster: OWNER_CLUSTER });
  });

  it('prefers the cluster prop over the one on a rebuilt CronJob object', async () => {
    // A watched object can come back rebuilt without its cluster, in which case
    // KubeObject falls back to getCluster() — the URL cluster, which is not the
    // owner when the details view was opened with an explicit cluster (resource
    // map, or a `/c/a+b` URL where only the first cluster is reported).
    mockUseGet.mockReturnValue([makeCronJob(OTHER_CLUSTER), null]);

    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" cluster={OWNER_CLUSTER} />
      </TestContext>
    );

    fireEvent.click(screen.getByLabelText('translation|Spawn Job'));
    fireEvent.click(screen.getByRole('button', { name: 'translation|Spawn' }));

    expect(capturedAction.current).not.toBeNull();
    await capturedAction.current!();

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][3]).toEqual({ cluster: OWNER_CLUSTER });
  });

  it('passes the cluster prop through when fetching the CronJob', () => {
    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" cluster={OWNER_CLUSTER} />
      </TestContext>
    );

    expect(mockUseGet).toHaveBeenCalledWith('test-cronjob', 'default', {
      cluster: OWNER_CLUSTER,
    });
  });

  // The Spawn action is gated on AuthVisible with the Job class, which has no
  // cluster of its own; it has to be told which cluster to check against.
  function spawnAuthCluster() {
    const spawnAuth = authVisibleProps.filter(p => p.authVerb === 'create');
    expect(spawnAuth.length).toBeGreaterThan(0);
    return spawnAuth[spawnAuth.length - 1].cluster;
  }

  it('checks Job creation permission on the cluster prop (resource map)', () => {
    mockUseGet.mockReturnValue([makeCronJob(OTHER_CLUSTER), null]);

    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" cluster={OWNER_CLUSTER} />
      </TestContext>
    );

    expect(spawnAuthCluster()).toBe(OWNER_CLUSTER);
  });

  it("checks Job creation permission on the CronJob's cluster without a cluster prop", () => {
    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" />
      </TestContext>
    );

    expect(spawnAuthCluster()).toBe(OWNER_CLUSTER);
  });

  function openSpawnDialogWithName(name: string) {
    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" cluster={OWNER_CLUSTER} />
      </TestContext>
    );

    fireEvent.click(screen.getByLabelText('translation|Spawn Job'));
    fireEvent.change(screen.getByLabelText('translation|Job Name'), { target: { value: name } });
    return screen.getByRole('button', { name: 'translation|Spawn' });
  }

  const formatMessage =
    "translation|Job names must contain only lowercase alphanumeric characters, '-' or '.', and must start and end with an alphanumeric character.";

  // The API server rejects these names, but only after the dialog has closed and the
  // undo grace period has passed, so the dialog has to catch them.
  it.each([
    ['capitals and spaces', 'Nightly Report', formatMessage],
    ['a trailing dash', 'nightly-report-', formatMessage],
    [
      'more than 63 characters',
      'a'.repeat(64),
      'translation|Job names must be under 64 characters.',
    ],
  ])('keeps Spawn disabled for a name with %s', (_case, name, message) => {
    const spawn = openSpawnDialogWithName(name);

    expect(spawn).toBeDisabled();
    expect(screen.getByText(message)).toBeInTheDocument();
    fireEvent.click(spawn);
    expect(capturedAction.current).toBeNull();
  });

  it('keeps Spawn disabled for an empty name', () => {
    const spawn = openSpawnDialogWithName('');

    expect(spawn).toBeDisabled();
    fireEvent.click(spawn);
    expect(capturedAction.current).toBeNull();
  });

  it('spawns the Job with an edited name the API accepts', async () => {
    const spawn = openSpawnDialogWithName('nightly.report-2');

    expect(spawn).toBeEnabled();
    expect(screen.queryByText(formatMessage)).not.toBeInTheDocument();
    fireEvent.click(spawn);
    expect(capturedAction.current).not.toBeNull();
    await capturedAction.current!();

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].metadata.name).toBe('nightly.report-2');
  });

  it.each([
    [409, 'Job nightly-report already exists'],
    [403, 'Job creation is forbidden'],
  ])('surfaces a %i response without issuing an update', async (status, message) => {
    const error = Object.assign(new Error(message), { status });
    mockPost.mockRejectedValueOnce(error);

    fireEvent.click(openSpawnDialogWithName('nightly-report'));

    expect(capturedAction.current).not.toBeNull();
    await expect(capturedAction.current!()).rejects.toBe(error);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][0]).toBe('/apis/batch/v1/namespaces/default/jobs');
    expect(mockPut).not.toHaveBeenCalled();
  });

  it('spawns the Job when pressing Enter with a valid name', async () => {
    openSpawnDialogWithName('nightly.report-2');
    const input = screen.getByLabelText('translation|Job Name');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(capturedAction.current).not.toBeNull();
    await capturedAction.current!();

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost.mock.calls[0][1].metadata.name).toBe('nightly.report-2');
  });

  it('does not spawn the Job when pressing Enter with an invalid name', () => {
    openSpawnDialogWithName('Nightly Report');
    const input = screen.getByLabelText('translation|Job Name');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(capturedAction.current).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('CronJobDetails: Suspend / Resume', () => {
  beforeEach(() => {
    capturedAction.current = null;
    authVisibleProps.length = 0;
    mockUseGet.mockClear();
  });

  it('checks patch RBAC permission on the CronJob and patches spec.suspend', async () => {
    const cronJob = makeCronJob();
    mockUseGet.mockReturnValue([cronJob, null]);

    render(
      <TestContext>
        <CronJobDetails name="test-cronjob" namespace="default" cluster={OWNER_CLUSTER} />
      </TestContext>
    );

    const suspendAuth = authVisibleProps.find(p => p.item === cronJob);
    expect(suspendAuth).toBeDefined();
    expect(suspendAuth?.authVerb).toBe('patch');

    fireEvent.click(screen.getByLabelText('translation|Suspend'));
    expect(capturedAction.current).not.toBeNull();
    await act(async () => {
      await capturedAction.current!();
    });

    expect(cronJob.patch).toHaveBeenCalledWith({ spec: { suspend: true } });
  });
});
