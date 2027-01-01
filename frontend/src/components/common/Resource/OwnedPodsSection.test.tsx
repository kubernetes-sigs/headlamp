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

import { render } from '@testing-library/react';
import Deployment from '../../../lib/k8s/deployment';
import DisaggregatedSet from '../../../lib/k8s/disaggregatedSet';
import Pod from '../../../lib/k8s/pod';
import { PodMetrics } from '../../../lib/k8s/PodMetrics';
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

const emptyList = { items: [], errors: null, watchErrors: null, hasCompleteSnapshot: true };

function renderOwnedPods(resource: DisaggregatedSet | Deployment) {
  podLists.length = 0;
  const podQuery = vi.spyOn(Pod, 'useList').mockReturnValue(emptyList as any);
  vi.spyOn(PodMetrics, 'useList').mockReturnValue(emptyList as any);

  render(
    <TestContext>
      <OwnedPodsSection resource={resource} />
    </TestContext>
  );

  return { podQuery: podQuery.mock.calls[0][0], podList: podLists[podLists.length - 1] };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OwnedPodsSection', () => {
  it('lists the pods of a DisaggregatedSet by its name label, read-only', () => {
    const disaggregatedSet = new DisaggregatedSet(
      {
        apiVersion: 'disaggregatedset.x-k8s.io/v1',
        kind: 'DisaggregatedSet',
        metadata: { name: 'serving', namespace: 'inference', uid: 'ds-1', creationTimestamp: '' },
        spec: {},
      } as any,
      'cluster-a'
    );

    const { podQuery, podList } = renderOwnedPods(disaggregatedSet);

    expect(podQuery).toMatchObject({
      namespace: 'inference',
      cluster: 'cluster-a',
      labelSelector: 'disaggregatedset.x-k8s.io/name=serving',
    });
    // Its pods belong to the set, so they aren't edited or deleted one by one from its page.
    expect(podList.enableRowActions).toBe(false);
    expect(podList.enableRowSelection).toBe(false);
  });

  it('keeps the row actions of the pods of other workloads', () => {
    const deployment = new Deployment(
      {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        metadata: { name: 'web', namespace: 'default', uid: 'dep-1', creationTimestamp: '' },
        spec: { selector: { matchLabels: { app: 'web' } }, template: { spec: { containers: [] } } },
        status: {},
      } as any,
      'cluster-a'
    );

    const { podQuery, podList } = renderOwnedPods(deployment);

    expect(podQuery).toMatchObject({ labelSelector: 'app=web', cluster: 'cluster-a' });
    expect(podList.enableRowActions).toBeUndefined();
    expect(podList.enableRowSelection).toBeUndefined();
  });
});
