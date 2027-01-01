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

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Pod from '../../lib/k8s/pod';
import { TestContext } from '../../test';
import { PodDebugAction } from './PodDebugAction';

const { mockGetCluster, mockLoadClusterSettings } = vi.hoisted(() => ({
  mockGetCluster: vi.fn(),
  mockLoadClusterSettings: vi.fn(),
}));

vi.mock('../../lib/cluster', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    getCluster: () => mockGetCluster(),
  };
});

vi.mock('../../helpers/clusterSettings', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    loadClusterSettings: (...args: any[]) => mockLoadClusterSettings(...args),
  };
});

vi.mock('../common/Resource', () => ({
  AuthVisible: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('./PodDebugTerminal', () => ({
  PodDebugTerminal: () => null,
}));

function makePod(cluster: string | undefined): Pod {
  return {
    metadata: { name: 'test-pod', namespace: 'default', uid: 'pod-uid-123' },
    cluster,
    spec: { containers: [{ name: 'app' }] },
  } as unknown as Pod;
}

// Pod debug is disabled only on the given cluster.
function disablePodDebugOn(disabledCluster: string) {
  mockLoadClusterSettings.mockImplementation((cluster: string) => ({
    podDebugTerminal: { isEnabled: cluster !== disabledCluster },
  }));
}

describe('PodDebugAction cluster settings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadClusterSettings.mockReturnValue({});
  });

  it("hides the action when pod debug is disabled on the pod's own cluster", () => {
    // Multi-cluster view: the URL starts with cluster-a, the pod lives on cluster-b.
    mockGetCluster.mockReturnValue('cluster-a');
    disablePodDebugOn('cluster-b');

    render(
      <TestContext>
        <PodDebugAction item={makePod('cluster-b')} />
      </TestContext>
    );

    expect(mockLoadClusterSettings).toHaveBeenCalledWith('cluster-b');
    expect(screen.queryByRole('button', { name: 'Debug Pod' })).not.toBeInTheDocument();
  });

  it('shows the action when pod debug is disabled only on the first cluster in the URL', () => {
    mockGetCluster.mockReturnValue('cluster-a');
    disablePodDebugOn('cluster-a');

    render(
      <TestContext>
        <PodDebugAction item={makePod('cluster-b')} />
      </TestContext>
    );

    expect(mockLoadClusterSettings).not.toHaveBeenCalledWith('cluster-a');
    expect(screen.getByRole('button', { name: 'Debug Pod' })).toBeInTheDocument();
  });

  it('falls back to the cluster in the URL when the pod has no cluster', () => {
    mockGetCluster.mockReturnValue('cluster-a');
    disablePodDebugOn('cluster-a');

    render(
      <TestContext>
        <PodDebugAction item={makePod(undefined)} />
      </TestContext>
    );

    expect(mockLoadClusterSettings).toHaveBeenCalledWith('cluster-a');
    expect(screen.queryByRole('button', { name: 'Debug Pod' })).not.toBeInTheDocument();
  });
});
