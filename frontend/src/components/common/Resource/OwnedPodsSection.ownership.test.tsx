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

import { render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import type { KubeOwnerReference } from '../../../lib/k8s/cluster';
import Deployment from '../../../lib/k8s/deployment';
import Job from '../../../lib/k8s/job';
import Pod from '../../../lib/k8s/pod';
import { PodMetrics } from '../../../lib/k8s/PodMetrics';
import StatefulSet from '../../../lib/k8s/statefulSet';
import { TestContext } from '../../../test';
import type { PodListProps } from '../../pod/List';
import { OwnedPodsSection } from './Resource';

const podLists = vi.hoisted(() => [] as PodListProps[]);

vi.mock('../../pod/List', async importOriginal => ({
  ...(await importOriginal<typeof import('../../pod/List')>()),
  PodListRenderer: (props: PodListProps) => {
    podLists.push(props);
    return null;
  },
}));

afterEach(() => {
  podLists.length = 0;
  vi.restoreAllMocks();
});

function loadedList<T>(items: T[]) {
  const tuple: [T[] | null, ApiError | null] = [items, null];
  return Object.assign(tuple, {
    data: [],
    dataUpdatedAt: 1,
    items,
    errors: null,
    error: null,
    watchErrors: [],
    hasCompleteSnapshot: true,
    isError: false,
    isSuccess: true,
    isLoading: false,
    isFetching: false,
    status: 'success' as const,
  });
}

function ownerReference(
  kind: 'StatefulSet' | 'ReplicaSet' | 'Job',
  name: string,
  uid: string,
  controller = true
): KubeOwnerReference {
  return {
    apiVersion: kind === 'Job' ? 'batch/v1' : 'apps/v1',
    kind,
    name,
    uid,
    controller,
    blockOwnerDeletion: controller,
  };
}

function makePod(name: string, ownerReferences: KubeOwnerReference[] = []) {
  const base = Pod.getBaseObject();
  return new Pod(
    {
      ...base,
      metadata: {
        ...base.metadata,
        name,
        namespace: 'default',
        uid: name,
        creationTimestamp: '2026-12-30T00:00:00Z',
        labels: { app: 'api' },
        ownerReferences: ownerReferences.length ? ownerReferences : undefined,
      },
    },
    'cluster-a'
  );
}

it('shows only Pods controlled by the current StatefulSet', () => {
  const base = StatefulSet.getBaseObject();
  const resource = new StatefulSet(
    {
      ...base,
      metadata: {
        ...base.metadata,
        name: 'api',
        namespace: 'default',
        uid: 'new-uid',
        creationTimestamp: '2026-12-30T00:00:00Z',
      },
      spec: {
        ...base.spec,
        replicas: 1,
        selector: { matchLabels: { app: 'api' } },
      },
    },
    'cluster-a'
  );
  const current = makePod('api-0', [ownerReference('StatefulSet', 'api', 'new-uid')]);
  const old = makePod('api-3', [ownerReference('StatefulSet', 'api', 'old-uid')]);
  const job = makePod('api-setup-7rk2m', [ownerReference('Job', 'api-setup', 'job-uid')]);
  const nonController = makePod('api-observer', [
    ownerReference('StatefulSet', 'api', 'new-uid', false),
  ]);
  const unowned = makePod('api-manual');
  vi.spyOn(Pod, 'useList').mockReturnValue(loadedList([current, old, job, nonController, unowned]));
  vi.spyOn(PodMetrics, 'useList').mockReturnValue(loadedList<PodMetrics>([]));
  const onPodsUpdate = vi.fn();

  render(
    <TestContext>
      <OwnedPodsSection resource={resource} onPodsUpdate={onPodsUpdate} />
    </TestContext>
  );

  expect(podLists.at(-1)?.pods).toEqual([current]);
  expect(onPodsUpdate).toHaveBeenCalledWith(resource, [current], null);
  expect(Pod.useList).toHaveBeenCalledWith(
    expect.objectContaining({
      namespace: 'default',
      cluster: 'cluster-a',
      labelSelector: 'app=api',
    })
  );
});

it('keeps selector matching for a Deployment whose Pods belong to ReplicaSets', () => {
  const base = Deployment.getBaseObject();
  const resource = new Deployment(
    {
      ...base,
      metadata: {
        ...base.metadata,
        name: 'api',
        namespace: 'default',
        uid: 'deployment-uid',
        creationTimestamp: '2026-12-30T00:00:00Z',
      },
      spec: {
        ...base.spec,
        selector: { matchLabels: { app: 'api' } },
      },
    },
    'cluster-a'
  );
  const pod = makePod('api-7f9c-2d8kf', [
    ownerReference('ReplicaSet', 'api-7f9c', 'replica-set-uid'),
  ]);
  vi.spyOn(Pod, 'useList').mockReturnValue(loadedList([pod]));
  vi.spyOn(PodMetrics, 'useList').mockReturnValue(loadedList<PodMetrics>([]));

  render(
    <TestContext>
      <OwnedPodsSection resource={resource} />
    </TestContext>
  );

  expect(podLists.at(-1)?.pods).toEqual([pod]);
});

it('keeps selector matching for a Job with a manual selector', () => {
  const base = Job.getBaseObject();
  const resource = new Job(
    {
      ...base,
      metadata: {
        ...base.metadata,
        name: 'api',
        namespace: 'default',
        uid: 'job-uid',
        creationTimestamp: '2026-12-30T00:00:00Z',
      },
      spec: {
        ...base.spec,
        manualSelector: true,
        selector: { matchLabels: { app: 'api' } },
      },
    },
    'cluster-a'
  );
  const pod = makePod('api-other-7rk2m', [ownerReference('Job', 'api-other', 'other-job-uid')]);
  vi.spyOn(Pod, 'useList').mockReturnValue(loadedList([pod]));
  vi.spyOn(PodMetrics, 'useList').mockReturnValue(loadedList<PodMetrics>([]));

  render(
    <TestContext>
      <OwnedPodsSection resource={resource} />
    </TestContext>
  );

  expect(podLists.at(-1)?.pods).toEqual([pod]);
});
