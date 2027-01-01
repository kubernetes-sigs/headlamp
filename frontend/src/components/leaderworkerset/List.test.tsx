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

import '../../i18n/config';
import { render } from '@testing-library/react';
import LeaderWorkerSet from '../../lib/k8s/leaderWorkerSet';
import LeaderWorkerSetList from './List';

const { mockListView } = vi.hoisted(() => ({ mockListView: vi.fn() }));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

const makeLeaderWorkerSet = (conditions?: { type: string; status: string }[]) =>
  new LeaderWorkerSet({
    apiVersion: 'leaderworkerset.x-k8s.io/v1',
    kind: 'LeaderWorkerSet',
    metadata: { name: 'test-lws', namespace: 'default' },
    spec: { replicas: 3 },
    status: { readyReplicas: 0, conditions },
  } as any);

function getConditionsColumn() {
  render(<LeaderWorkerSetList />);
  const columns = mockListView.mock.calls[0][0].columns;
  return columns.find((col: any) => typeof col === 'object' && col.id === 'conditions');
}

describe('LeaderWorkerSetList', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('surfaces Degraded ahead of Progressing regardless of condition order', () => {
    const conditionsColumn = getConditionsColumn();

    const degradedAfterProgressing = makeLeaderWorkerSet([
      { type: 'Available', status: 'False' },
      { type: 'Progressing', status: 'True' },
      { type: 'UpdateInProgress', status: 'False' },
      { type: 'Degraded', status: 'True' },
    ]);
    const degradedBeforeProgressing = makeLeaderWorkerSet([
      { type: 'Degraded', status: 'True' },
      { type: 'Progressing', status: 'True' },
    ]);

    expect(conditionsColumn.getValue(degradedAfterProgressing)).toBe('Degraded');
    expect(conditionsColumn.getValue(degradedBeforeProgressing)).toBe('Degraded');
  });

  it('surfaces Degraded ahead of UpdateInProgress', () => {
    const conditionsColumn = getConditionsColumn();
    const lws = makeLeaderWorkerSet([
      { type: 'UpdateInProgress', status: 'True' },
      { type: 'Progressing', status: 'True' },
      { type: 'Degraded', status: 'True' },
    ]);

    expect(conditionsColumn.getValue(lws)).toBe('Degraded');
  });

  it('falls back to Progressing or Available when Degraded is False', () => {
    const conditionsColumn = getConditionsColumn();

    expect(
      conditionsColumn.getValue(
        makeLeaderWorkerSet([
          { type: 'Progressing', status: 'True' },
          { type: 'Degraded', status: 'False' },
        ])
      )
    ).toBe('Progressing');

    expect(
      conditionsColumn.getValue(
        makeLeaderWorkerSet([
          { type: 'Available', status: 'True' },
          { type: 'Degraded', status: 'False' },
        ])
      )
    ).toBe('Available');
  });
});
