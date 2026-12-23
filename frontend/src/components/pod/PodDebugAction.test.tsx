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

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Pod from '../../lib/k8s/pod';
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

vi.mock('../common/Resource', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...(actual as Record<string, any>),
    AuthVisible: ({ children }: any) => <>{children}</>,
  };
});

function makePod(spec: any) {
  return new Pod(
    {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'pod-1', namespace: 'default', uid: 'pod-uid-1' },
      spec,
    } as any,
    'test-cluster'
  );
}

describe('PodDebugAction', () => {
  beforeEach(() => {
    mockGetCluster.mockReturnValue('test-cluster');
    mockLoadClusterSettings.mockReturnValue({ podDebugTerminal: { isEnabled: true } });
  });

  // Regression: Pod.spec can be undefined for partial or incomplete payloads,
  // and reading item.spec.containers threw a TypeError.
  it('renders and opens the container picker when pod.spec is undefined', () => {
    render(<PodDebugAction item={makePod(undefined)} />, { wrapper: TestContext });

    fireEvent.click(screen.getByRole('button', { name: /debug pod/i }));

    expect(screen.getByText('Debug Pod: pod-1')).toBeInTheDocument();
    expect(screen.getByText('(None)')).toBeInTheDocument();
  });
});
