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
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { KubeMetrics } from '../../lib/k8s/cluster';
import Node from '../../lib/k8s/node';
import { TestContext } from '../../test';
import { UsageBarChart } from './Charts';

vi.mock('../common/Chart', async importOriginal => ({
  ...(await importOriginal<typeof import('../common/Chart')>()),
  PercentageBar: ({ tooltipFunc }: { tooltipFunc?: () => React.ReactNode }) => (
    <div data-testid="chart-tooltip">{tooltipFunc?.()}</div>
  ),
}));

function makeNode(cpuCapacity: string) {
  return new Node(
    {
      kind: 'Node',
      apiVersion: 'v1',
      metadata: { name: 'node-1', uid: 'node-1', creationTimestamp: '2025-01-01T00:00:00Z' },
      spec: {},
      status: {
        capacity: { cpu: cpuCapacity, memory: '8Gi' },
        conditions: [{ type: 'Ready', status: 'True' }],
        addresses: [],
        nodeInfo: {},
      },
    } as any,
    'cluster-a'
  );
}

describe('UsageBarChart', () => {
  it('includes the percentage in parentheses when capacity is positive', () => {
    const metrics = [
      { metadata: { name: 'node-1' }, usage: { cpu: '1', memory: '2Gi' } },
    ] as unknown as KubeMetrics[];

    render(
      <TestContext>
        <UsageBarChart node={makeNode('4')} nodeMetrics={metrics} resourceType="cpu" />
      </TestContext>
    );

    const tooltip = screen.getByTestId('chart-tooltip');
    expect(tooltip).toHaveTextContent('1000m of 4000m (25 %)');
  });

  it('omits parentheses from tooltip when getPercentStr returns null', () => {
    const metrics = [
      { metadata: { name: 'node-1' }, usage: { cpu: '0', memory: '0' } },
    ] as unknown as KubeMetrics[];

    render(
      <TestContext>
        <UsageBarChart node={makeNode('0')} nodeMetrics={metrics} resourceType="cpu" />
      </TestContext>
    );

    const tooltip = screen.getByTestId('chart-tooltip');
    expect(tooltip.textContent).toBe('0m of 0m');
    expect(tooltip.textContent).not.toContain('(');
  });

  it('uses a placeholder for malformed usage while preserving valid capacity', () => {
    const metrics = [
      { metadata: { name: 'node-1' }, usage: { cpu: 'invalid', memory: '2Gi' } },
    ] as unknown as KubeMetrics[];

    render(
      <TestContext>
        <UsageBarChart node={makeNode('4')} nodeMetrics={metrics} resourceType="cpu" />
      </TestContext>
    );

    const tooltip = screen.getByTestId('chart-tooltip');
    expect(tooltip.textContent).toBe('- of 4000m');
  });

  it('uses a placeholder for malformed capacity while preserving valid usage', () => {
    const metrics = [
      { metadata: { name: 'node-1' }, usage: { cpu: '1', memory: '2Gi' } },
    ] as unknown as KubeMetrics[];

    render(
      <TestContext>
        <UsageBarChart node={makeNode('invalid')} nodeMetrics={metrics} resourceType="cpu" />
      </TestContext>
    );

    const tooltip = screen.getByTestId('chart-tooltip');
    expect(tooltip.textContent).toBe('1000m of -');
  });
});
