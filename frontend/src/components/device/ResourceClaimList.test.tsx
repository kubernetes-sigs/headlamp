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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import { useClustersServingStatus } from '../../lib/k8s/resourceAvailability';
import { TestContext } from '../../test';
import ResourceClaimList from './ResourceClaimList';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const { mockListView } = vi.hoisted(() => ({ mockListView: vi.fn() }));

vi.mock('../../lib/k8s/resourceAvailability', () => ({
  useClustersServingStatus: vi.fn(),
}));

vi.mock('../common/Resource/ResourceListView', () => ({
  default: (props: any) => {
    mockListView(props);
    return null;
  },
}));

function renderList() {
  render(
    <TestContext>
      <ResourceClaimList />
    </TestContext>
  );
  return mockListView.mock.calls[0][0];
}

describe('ResourceClaimList', () => {
  beforeEach(() => {
    mockListView.mockReset();
    vi.mocked(useClustersServingStatus).mockReturnValue({ clusters: ['dra'], isChecking: false });
  });

  it('asks only the clusters that serve the API, not every selected one', () => {
    vi.mocked(useClustersServingStatus).mockReturnValue({
      clusters: ['dra', 'other-dra'],
      isChecking: false,
    });

    expect(renderList().clusters).toEqual(['dra', 'other-dra']);
  });

  it('asks every selected cluster, and offers no create action, until the probe has answered', () => {
    vi.mocked(useClustersServingStatus).mockReturnValue({ clusters: undefined, isChecking: false });
    const props = renderList();

    expect(props.clusters).toBeUndefined();
    expect(props.headerProps).toEqual({ titleSideActions: [] });
  });

  it('offers no create action while another cluster may still turn out to serve the API', () => {
    // One cluster has answered, so the list shows it, but a later answer could change
    // which cluster Create targets.
    vi.mocked(useClustersServingStatus).mockReturnValue({ clusters: ['dra'], isChecking: true });
    const props = renderList();

    expect(props.clusters).toEqual(['dra']);
    expect(props.headerProps).toEqual({ titleSideActions: [] });
  });

  it('leaves the create action to the list once the probe has answered', () => {
    vi.mocked(useClustersServingStatus).mockReturnValue({ clusters: ['dra'], isChecking: false });

    expect(renderList().headerProps).toBeUndefined();
  });

  it('asks no cluster once the probe finds that none serves the API', () => {
    vi.mocked(useClustersServingStatus).mockReturnValue({ clusters: [], isChecking: false });

    expect(renderList().clusters).toEqual([]);
  });

  it('tells apart devices of the same name from different pools', () => {
    const devices = renderList().columns.find((column: any) => column.id === 'devices');
    const claim = {
      allocatedDevices: [
        { request: 'gpu', driver: 'gpu.example.com', pool: 'worker-0', device: 'gpu-0' },
        { request: 'gpu', driver: 'gpu.example.com', pool: 'worker-1', device: 'gpu-0' },
      ],
    };

    expect(devices.getValue(claim)).toBe(
      'gpu.example.com/worker-0/gpu-0, gpu.example.com/worker-1/gpu-0'
    );
  });
});
