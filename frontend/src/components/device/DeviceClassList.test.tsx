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

import { useClustersServing } from '../../lib/k8s/resourceAvailability';
import { TestContext } from '../../test';
import DeviceClassList from './DeviceClassList';

const { mockListView } = rstest.hoisted(() => ({ mockListView: testRunner.fn() }));

rstest.mock('../../lib/k8s/deviceClass', () => ({
  default: { kind: 'DeviceClass', apiName: 'deviceclasses' },
}));

rstest.mock('../../lib/k8s/resourceAvailability', () => ({
  useClustersServing: testRunner.fn(),
}));

rstest.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

function renderList() {
  render(
    <TestContext>
      <DeviceClassList />
    </TestContext>
  );
  return mockListView.mock.calls[0][0];
}

describe('DeviceClassList', () => {
  beforeEach(() => {
    mockListView.mockReset();
    testRunner.mocked(useClustersServing).mockReturnValue(['dra']);
  });

  it('renders the expected columns', () => {
    const columnIds = renderList().columns.map((column: any) =>
      typeof column === 'string' ? column : column.id
    );

    expect(columnIds).toEqual([
      'name',
      'cluster',
      'selectors',
      'drivers',
      'extendedResource',
      'age',
    ]);
  });

  it('asks only the clusters that serve the API, not every selected one', () => {
    testRunner.mocked(useClustersServing).mockReturnValue(['dra', 'other-dra']);

    expect(renderList().clusters).toEqual(['dra', 'other-dra']);
  });

  it('asks every selected cluster, and offers no create action, until the probe has answered', () => {
    testRunner.mocked(useClustersServing).mockReturnValue(undefined);
    const props = renderList();

    expect(props.clusters).toBeUndefined();
    expect(props.headerProps).toEqual({ titleSideActions: [] });
  });

  it('leaves the create action to the list once the probe has answered', () => {
    testRunner.mocked(useClustersServing).mockReturnValue(['dra']);

    expect(renderList().headerProps).toBeUndefined();
  });

  it('asks no cluster once the probe finds that none serves the API', () => {
    testRunner.mocked(useClustersServing).mockReturnValue([]);

    expect(renderList().clusters).toEqual([]);
  });
});
