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

import { render, screen } from '@testing-library/react';
import type { ApiError } from '../../../lib/k8s/api/v2/ApiError';
import type { KubeNodeSummaryStats } from '../../../lib/k8s/api/v2/nodeSummaryApi';
import { KubeMetrics } from '../../../lib/k8s/cluster';
import Node from '../../../lib/k8s/node';
import Pod from '../../../lib/k8s/pod';
import { TestContext } from '../../../test';
import {
  CpuCircularChart,
  EphemeralStorageCircularChart,
  MemoryCircularChart,
  PodCapacityCircularChart,
} from './ResourceCharts';

function makeNode(
  name: string,
  capacity: Record<string, string>,
  allocatable?: Record<string, string>
): Node {
  return {
    metadata: { name },
    status: {
      capacity,
      allocatable,
    },
  } as unknown as Node;
}

function makeMetrics(name: string, cpu: string, memory: string): KubeMetrics {
  return {
    metadata: { name },
    usage: { cpu, memory },
  } as unknown as KubeMetrics;
}

describe('ResourceCharts', () => {
  describe('MemoryCircularChart', () => {
    it('renders used and available GB when metrics are provided', () => {
      render(
        <TestContext>
          <MemoryCircularChart
            items={[makeNode('node-1', { memory: '4Gi' })]}
            itemsMetrics={[makeMetrics('node-1', '500m', '1Gi')]}
          />
        </TestContext>
      );

      expect(screen.getByText('Memory Usage')).toBeInTheDocument();
      expect(screen.getByText('1.00 / 4.00 GB')).toBeInTheDocument();
      expect(screen.getByText('25.0 %')).toBeInTheDocument();
    });

    it('renders Memory glossary title and capacity-only legend when noMetrics is true', () => {
      render(
        <TestContext>
          <MemoryCircularChart
            items={[makeNode('node-1', { memory: '4Gi' })]}
            itemsMetrics={null}
            noMetrics
          />
        </TestContext>
      );

      expect(screen.getByText('Memory')).toBeInTheDocument();
      expect(screen.getByText('4.00 GB')).toBeInTheDocument();
    });

    it('renders loading ellipsis and empty legend when capacity is missing', () => {
      render(
        <TestContext>
          <MemoryCircularChart
            items={[makeNode('node-1', {})]}
            itemsMetrics={[makeMetrics('node-1', '500m', '1Gi')]}
          />
        </TestContext>
      );

      expect(screen.getByText('Memory Usage')).toBeInTheDocument();
      expect(screen.queryByText(/GB/)).not.toBeInTheDocument();
    });
  });

  describe('CpuCircularChart', () => {
    it('renders used and available CPU units when metrics are provided', () => {
      render(
        <TestContext>
          <CpuCircularChart
            items={[makeNode('node-1', { cpu: '2' })]}
            itemsMetrics={[makeMetrics('node-1', '500m', '1Gi')]}
          />
        </TestContext>
      );

      expect(screen.getByText('CPU Usage')).toBeInTheDocument();
      expect(screen.getByText('0.50 / 2 units')).toBeInTheDocument();
      expect(screen.getByText('25.0 %')).toBeInTheDocument();
    });

    it('renders CPU glossary title and capacity-only legend when noMetrics is true', () => {
      render(
        <TestContext>
          <CpuCircularChart
            items={[makeNode('node-1', { cpu: '2' })]}
            itemsMetrics={null}
            noMetrics
          />
        </TestContext>
      );

      expect(screen.getByText('CPU')).toBeInTheDocument();
      expect(screen.getByText('2 units')).toBeInTheDocument();
    });

    it('renders empty legend when CPU capacity is zero', () => {
      render(
        <TestContext>
          <CpuCircularChart items={[makeNode('node-1', {})]} itemsMetrics={[]} />
        </TestContext>
      );

      expect(screen.getByText('CPU Usage')).toBeInTheDocument();
      expect(screen.queryByText(/units/)).not.toBeInTheDocument();
    });
  });

  describe('PodCapacityCircularChart', () => {
    const pods = [{}, {}, {}] as unknown as Pod[];

    it('uses allocatable pods first and falls back to capacity pods', () => {
      const { rerender } = render(
        <TestContext>
          <PodCapacityCircularChart
            node={makeNode('node-1', { pods: '20' }, { pods: '10' })}
            pods={pods}
          />
        </TestContext>
      );

      expect(screen.getByText('Pod Usage')).toBeInTheDocument();
      expect(screen.getByText('3 / 10 Pods')).toBeInTheDocument();
      expect(screen.getByText('30.0 %')).toBeInTheDocument();

      rerender(
        <TestContext>
          <PodCapacityCircularChart node={makeNode('node-1', { pods: '20' })} pods={pods} />
        </TestContext>
      );

      expect(screen.getByText('3 / 20 Pods')).toBeInTheDocument();
      expect(screen.getByText('15.0 %')).toBeInTheDocument();
    });

    it('renders loading/empty state when pods are null or total capacity is zero or invalid', () => {
      const { rerender } = render(
        <TestContext>
          <PodCapacityCircularChart node={makeNode('node-1', { pods: '10' })} pods={null} />
        </TestContext>
      );

      expect(screen.getByText('Pod Usage')).toBeInTheDocument();
      expect(screen.queryByText(/Pods/)).not.toBeInTheDocument();

      rerender(
        <TestContext>
          <PodCapacityCircularChart node={makeNode('node-1', { pods: '0' })} pods={pods} />
        </TestContext>
      );
      expect(screen.queryByText(/Pods/)).not.toBeInTheDocument();

      rerender(
        <TestContext>
          <PodCapacityCircularChart node={makeNode('node-1', { pods: 'invalid' })} pods={pods} />
        </TestContext>
      );
      expect(screen.queryByText(/Pods/)).not.toBeInTheDocument();
    });
  });

  describe('EphemeralStorageCircularChart', () => {
    const oneGiB = 1024 * 1024 * 1024;

    it('renders usage from fs.usedBytes and allocatable ephemeralStorage', () => {
      const summaryStats = {
        node: {
          fs: {
            usedBytes: 5 * oneGiB,
          },
        },
      } as unknown as KubeNodeSummaryStats;

      render(
        <TestContext>
          <EphemeralStorageCircularChart
            node={makeNode('node-1', {}, { ephemeralStorage: '20Gi' })}
            summaryStats={summaryStats}
            summaryError={null}
          />
        </TestContext>
      );

      expect(screen.getByText('Ephemeral Storage Usage')).toBeInTheDocument();
      expect(screen.getByText('5.00 / 20.00 GB')).toBeInTheDocument();
      expect(screen.getByText('25.0 %')).toBeInTheDocument();
    });

    it('falls back to capacity["ephemeral-storage"] and capacityBytes - availableBytes', () => {
      const summaryStats = {
        node: {
          fs: {
            capacityBytes: 20 * oneGiB,
            availableBytes: 15 * oneGiB,
          },
        },
      } as unknown as KubeNodeSummaryStats;

      render(
        <TestContext>
          <EphemeralStorageCircularChart
            node={makeNode('node-1', { 'ephemeral-storage': '20Gi' })}
            summaryStats={summaryStats}
            summaryError={null}
          />
        </TestContext>
      );

      expect(screen.getByText('5.00 / 20.00 GB')).toBeInTheDocument();
      expect(screen.getByText('25.0 %')).toBeInTheDocument();
    });

    it('shows info tooltip when summaryError is set and omits metrics when unavailable', async () => {
      const { container, rerender } = render(
        <TestContext>
          <EphemeralStorageCircularChart node={null} summaryStats={null} summaryError={null} />
        </TestContext>
      );

      expect(screen.getByText('Ephemeral Storage Usage')).toBeInTheDocument();
      expect(screen.queryByText(/GB/)).not.toBeInTheDocument();
      expect(container.querySelector('.MuiContainer-root')).not.toBeInTheDocument();

      rerender(
        <TestContext>
          <EphemeralStorageCircularChart
            node={null}
            summaryStats={null}
            summaryError={{ message: 'kubelet unavailable' } as ApiError}
          />
        </TestContext>
      );

      expect(
        await screen.findByLabelText('Unable to fetch ephemeral storage usage from kubelet.')
      ).toBeInTheDocument();
    });
  });
});
