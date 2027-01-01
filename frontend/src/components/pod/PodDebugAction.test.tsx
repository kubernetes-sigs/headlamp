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
import { TestContext } from '../../test';
import { PodDebugAction } from './PodDebugAction';

const { mockGetCluster, mockLoadClusterSettings, mockActivityLaunch, mockActivityUpdate } =
  vi.hoisted(() => ({
    mockGetCluster: vi.fn(),
    mockLoadClusterSettings: vi.fn(),
    mockActivityLaunch: vi.fn(),
    mockActivityUpdate: vi.fn(),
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
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    AuthVisible: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  };
});

vi.mock('../activity/Activity', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    Activity: {
      ...actual.Activity,
      launch: (...args: any[]) => mockActivityLaunch(...args),
      update: (...args: any[]) => mockActivityUpdate(...args),
      close: vi.fn(),
    },
  };
});

function makePod(overrides: Record<string, any> = {}) {
  return {
    cluster: 'test-cluster',
    metadata: {
      name: 'my-pod',
      namespace: 'default',
      uid: 'pod-uid-1',
      ...overrides.metadata,
    },
    spec: {
      containers: [{ name: 'app' }],
      ...overrides.spec,
    },
    status: {
      phase: 'Running',
      ...overrides.status,
    },
  } as any;
}

describe('PodDebugAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetCluster.mockReturnValue('test-cluster');
    mockLoadClusterSettings.mockReturnValue({});
  });

  it.each(['Running', 'Pending'])('enables Debug Pod and launches activity for %s pods', phase => {
    const pod = makePod({ status: { phase } });

    render(
      <TestContext>
        <PodDebugAction item={pod} />
      </TestContext>
    );

    const button = screen.getByRole('button', { name: 'Debug Pod' });
    expect(button).not.toHaveAttribute('aria-disabled', 'true');
    expect(button).not.toBeDisabled();

    fireEvent.click(button);
    expect(mockActivityLaunch).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      label: 'Terminating',
      overrides: {
        metadata: { deletionTimestamp: '2026-01-01T00:00:00Z' },
        status: { phase: 'Running' },
      },
      expectedTooltip: 'Debug pod is not available while the pod is terminating',
    },
    {
      label: 'Succeeded',
      overrides: { status: { phase: 'Succeeded' } },
      expectedTooltip: 'Debug pod is not available for pods in Succeeded phase',
    },
    {
      label: 'Failed',
      overrides: { status: { phase: 'Failed' } },
      expectedTooltip: 'Debug pod is not available for pods in Failed phase',
    },
    {
      label: 'Unknown',
      overrides: { status: { phase: 'Unknown' } },
      expectedTooltip: 'Debug pod is not available for pods in Unknown phase',
    },
  ])(
    'disables Debug Pod with explanatory tooltip for $label pods',
    async ({ overrides, expectedTooltip }) => {
      const pod = makePod(overrides);

      render(
        <TestContext>
          <PodDebugAction item={pod} />
        </TestContext>
      );

      const button = screen.getByRole('button', { name: 'Debug Pod' });
      expect(button).toHaveAttribute('aria-disabled', 'true');

      fireEvent.click(button);
      expect(mockActivityLaunch).not.toHaveBeenCalled();

      fireEvent.mouseOver(button);
      expect(await screen.findByText(expectedTooltip)).toBeTruthy();
    }
  );

  it('disables Start Debug in container picker if pod starts terminating while dialog is open', () => {
    const runningPod = makePod({
      spec: { containers: [{ name: 'app' }, { name: 'sidecar' }] },
      status: { phase: 'Running' },
    });

    const { rerender } = render(
      <TestContext>
        <PodDebugAction item={runningPod} />
      </TestContext>
    );

    fireEvent.click(screen.getByRole('button', { name: 'Debug Pod' }));
    const startButton = screen.getByRole('button', { name: 'Start Debug' });
    expect(startButton).not.toBeDisabled();

    const terminatingPod = makePod({
      metadata: { deletionTimestamp: '2026-01-01T00:00:00Z' },
      spec: { containers: [{ name: 'app' }, { name: 'sidecar' }] },
      status: { phase: 'Running' },
    });

    rerender(
      <TestContext>
        <PodDebugAction item={terminatingPod} />
      </TestContext>
    );

    expect(screen.getByRole('button', { name: 'Start Debug' })).toBeDisabled();
  });
});
