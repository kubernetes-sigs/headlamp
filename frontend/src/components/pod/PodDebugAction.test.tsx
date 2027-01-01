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

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Pod from '../../lib/k8s/pod';
import { TestContext } from '../../test';
import { PodDebugAction } from './PodDebugAction';

const { mockActivityLaunch, mockActivityUpdate, mockGetCluster, mockLoadClusterSettings } =
  vi.hoisted(() => ({
    mockActivityLaunch: vi.fn(),
    mockActivityUpdate: vi.fn(),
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

vi.mock('../activity/Activity', () => ({
  Activity: {
    launch: (...args: any[]) => mockActivityLaunch(...args),
    update: (...args: any[]) => mockActivityUpdate(...args),
    close: vi.fn(),
  },
}));

vi.mock('../common/Resource', () => ({
  AuthVisible: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('./PodDebugTerminal', () => ({
  PodDebugTerminal: () => null,
}));

function makePod(spec: Record<string, any> | undefined): Pod {
  return {
    metadata: { name: 'test-pod', namespace: 'default', uid: 'pod-uid-123' },
    cluster: 'test-cluster',
    spec,
  } as unknown as Pod;
}

describe('PodDebugAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCluster.mockReturnValue('test-cluster');
    mockLoadClusterSettings.mockReturnValue({ podDebugTerminal: { isEnabled: true } });
  });

  it('returns null when item is null', () => {
    const { container } = render(
      <TestContext>
        <PodDebugAction item={null} />
      </TestContext>
    );

    expect(container).toBeEmptyDOMElement();
  });

  it('renders and opens container picker without crashing when spec is undefined', () => {
    render(
      <TestContext>
        <PodDebugAction item={makePod(undefined)} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Debug Pod' }));

    expect(screen.getByText('Debug Pod: test-pod')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Start Debug' }));

    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
    expect(mockActivityLaunch.mock.calls[0][0].content.props.targetContainer).toBeUndefined();
  });

  it('renders without crashing when spec.containers is undefined', () => {
    render(
      <TestContext>
        <PodDebugAction item={makePod({})} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Debug Pod' }));

    expect(screen.getByText('Debug Pod: test-pod')).toBeInTheDocument();
  });

  it('auto-targets the single container without opening the picker dialog', () => {
    render(
      <TestContext>
        <PodDebugAction item={makePod({ containers: [{ name: 'app' }] })} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Debug Pod' }));

    expect(screen.queryByText('Debug Pod: test-pod')).not.toBeInTheDocument();
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
    expect(mockActivityLaunch.mock.calls[0][0].content.props.targetContainer).toBe('app');
  });
});
