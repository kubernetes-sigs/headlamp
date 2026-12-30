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
import { TestContext } from '../../../test';
import { PodCapacityCircularChart } from './ResourceCharts';

function makeNode(status: Record<string, any> = {}) {
  return { status } as any;
}

function makePods(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    metadata: { name: `pod-${i}` },
  })) as any[];
}

describe('PodCapacityCircularChart', () => {
  it('shows a loading spinner while node is null', () => {
    render(
      <TestContext>
        <PodCapacityCircularChart node={null} pods={[]} />
      </TestContext>
    );

    expect(screen.getByText('Pod Usage')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
  });

  it('shows a loading spinner while pods is null', () => {
    render(
      <TestContext>
        <PodCapacityCircularChart node={makeNode({ allocatable: { pods: '110' } })} pods={null} />
      </TestContext>
    );

    expect(screen.getByText('Pod Usage')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
  });

  it('does not show a loading spinner when loaded node has no pod capacity', () => {
    render(
      <TestContext>
        <PodCapacityCircularChart node={makeNode()} pods={[]} />
      </TestContext>
    );

    expect(screen.getByText('Pod Usage')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.queryByText(/Pods$/)).not.toBeInTheDocument();
  });

  it.each(['0', '', '   ', 'invalid'])(
    'does not show a loading spinner when pod capacity is %j',
    invalidCapacity => {
      render(
        <TestContext>
          <PodCapacityCircularChart
            node={makeNode({
              allocatable: { pods: invalidCapacity },
              capacity: { pods: invalidCapacity },
            })}
            pods={[]}
          />
        </TestContext>
      );

      expect(screen.getByText('Pod Usage')).toBeInTheDocument();
      expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
      expect(screen.queryByText(/Pods$/)).not.toBeInTheDocument();
    }
  );

  it('renders pod usage chart and legend from status.allocatable.pods', () => {
    render(
      <TestContext>
        <PodCapacityCircularChart
          node={makeNode({ allocatable: { pods: '100' }, capacity: { pods: '110' } })}
          pods={makePods(10)}
        />
      </TestContext>
    );

    expect(screen.getByText('Pod Usage')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('10 / 100 Pods')).toBeInTheDocument();
    expect(screen.getByText('10.0 %')).toBeInTheDocument();
  });

  it('falls back to status.capacity.pods when allocatable.pods is absent', () => {
    render(
      <TestContext>
        <PodCapacityCircularChart
          node={makeNode({ capacity: { pods: '110' } })}
          pods={makePods(11)}
        />
      </TestContext>
    );

    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByText('11 / 110 Pods')).toBeInTheDocument();
    expect(screen.getByText('10.0 %')).toBeInTheDocument();
  });
});
