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

import { ThemeProvider } from '@mui/material/styles';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import App from '../../App';
import type { KubeResourceSlice } from '../../lib/k8s/resourceSlice';
import ResourceSlice from '../../lib/k8s/resourceSlice';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import ResourceSliceDevices from './ResourceSliceDevices';
import {
  RESOURCE_SLICE_DUMMY_DATA,
  RESOURCE_SLICE_PARTITIONED,
  RESOURCE_SLICE_PER_DEVICE,
  RESOURCE_SLICE_TAINTED,
} from './storyHelper';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const theme = createMuiTheme({ base: 'light', name: 'light' });

const [nodeSlice] = RESOURCE_SLICE_DUMMY_DATA;

const renderDevices = (slice: KubeResourceSlice) =>
  render(
    <TestContext>
      <ThemeProvider theme={theme}>
        <ResourceSliceDevices slice={new ResourceSlice(slice, 'gpu-cluster')} />
      </ThemeProvider>
    </TestContext>
  );

describe('ResourceSliceDevices', () => {
  it('lists every device the slice publishes', () => {
    renderDevices(nodeSlice);

    for (const name of ['gpu-0', 'gpu-1', 'gpu-2', 'gpu-3']) {
      expect(screen.getByText(name)).toBeVisible();
    }
    for (const column of [
      'Binds To Node',
      'Binding Conditions',
      'Binding Failure Conditions',
      'Multiple Allocations',
      'Node Resources',
    ]) {
      expect(screen.queryByText(column)).not.toBeInTheDocument();
    }
  });

  it('says when the slice publishes no devices', () => {
    renderDevices({ ...nodeSlice, spec: { ...nodeSlice.spec, devices: undefined } });

    expect(screen.getByText('This slice publishes no devices.', { selector: 'p' })).toBeVisible();
  });

  it('shows each attribute and capacity by name', () => {
    renderDevices({
      ...nodeSlice,
      spec: { ...nodeSlice.spec, devices: [nodeSlice.spec.devices![1]] },
    });

    expect(screen.getByText('driverVersion: 1.0.0')).toBeVisible();
    expect(screen.getByText('index: 1')).toBeVisible();
    expect(screen.getByText('model: LATEST-GPU-MODEL')).toBeVisible();
    expect(screen.getByText('compute: 100')).toBeVisible();
    expect(screen.getByText('memory: 80Gi')).toBeVisible();
  });

  it('shows a node column only when the nodes are set per device', () => {
    const { unmount } = renderDevices(nodeSlice);
    expect(screen.queryByText('Node')).not.toBeInTheDocument();
    unmount();

    renderDevices(RESOURCE_SLICE_PER_DEVICE);
    expect(screen.getByText('Node')).toBeVisible();
    expect(screen.getByRole('link', { name: 'gpu-worker-0' })).toHaveAttribute(
      'href',
      '/c/gpu-cluster/nodes/gpu-worker-0'
    );
    expect(screen.getByText('All nodes')).toBeVisible();
  });

  it('shows allocation and node-allocatable requirements', () => {
    renderDevices({
      ...nodeSlice,
      spec: {
        ...nodeSlice.spec,
        devices: [
          {
            ...nodeSlice.spec.devices![0],
            bindsToNode: true,
            bindingConditions: ['driver.example.com/Ready'],
            bindingFailureConditions: ['driver.example.com/Failed'],
            allowMultipleAllocations: true,
            nodeAllocatableResources: {
              memory: { overhead: { perPod: '2Gi' } },
              cpu: { mapping: { capacityKey: 'cores', capacityMultiplier: '2' } },
            },
          },
        ],
      },
    });

    const row = within(screen.getByText('gpu-0').closest('tr')!);
    expect(screen.getByText('Binds To Node')).toBeVisible();
    expect(row.getAllByText('Yes')).toHaveLength(2);
    expect(row.getByText('driver.example.com/Ready')).toBeVisible();
    expect(row.getByText('driver.example.com/Failed')).toBeVisible();
    expect(screen.getByText('Multiple Allocations')).toBeVisible();
    expect(row.getByText('cpu: mapping: capacityKey=cores, capacityMultiplier=2')).toBeVisible();
    expect(row.getByText('memory: overhead: perPod=2Gi')).toBeVisible();
  });

  it('leaves the new cells blank for devices without those fields', () => {
    const [withFields, withoutFields] = nodeSlice.spec.devices!;
    renderDevices({
      ...nodeSlice,
      spec: {
        ...nodeSlice.spec,
        devices: [
          { ...withFields, bindsToNode: false, allowMultipleAllocations: false },
          withoutFields,
        ],
      },
    });

    const header = screen.getAllByRole('columnheader').map(cell => cell.textContent);
    const cell = (device: string, column: string) =>
      within(screen.getByText(device).closest('tr')!).getAllByRole('cell')[header.indexOf(column)];
    expect(cell(withFields.name, 'Binds To Node')).toHaveTextContent(/^No$/);
    expect(cell(withFields.name, 'Multiple Allocations')).toHaveTextContent(/^No$/);
    expect(cell(withoutFields.name, 'Binds To Node')).toHaveTextContent(/^$/);
    expect(cell(withoutFields.name, 'Multiple Allocations')).toHaveTextContent(/^$/);
  });

  it('shows the taints of each device only when a device is tainted', () => {
    const { unmount } = renderDevices(nodeSlice);
    expect(screen.queryByText('Taints')).not.toBeInTheDocument();
    unmount();

    renderDevices(RESOURCE_SLICE_TAINTED);
    expect(screen.getByText('Taints')).toBeVisible();
    expect(
      within(screen.getByText('gpu-0').closest('tr')!).getByText(
        'gpu.example.com/ecc-errors=uncorrectable:NoExecute'
      )
    ).toBeVisible();
    expect(
      within(screen.getByText('gpu-1').closest('tr')!).getByText(
        'gpu.example.com/maintenance:NoSchedule'
      )
    ).toBeVisible();
  });
  it('shows the counters each device consumes only when a device consumes some', () => {
    const { unmount } = renderDevices(nodeSlice);
    expect(screen.queryByText('Consumed Counters')).not.toBeInTheDocument();
    unmount();

    renderDevices(RESOURCE_SLICE_PARTITIONED);
    expect(screen.getByText('Consumed Counters')).toBeVisible();
    const row = within(screen.getByText('gpu-0-part-0').closest('tr')!);
    expect(row.getByText('gpu-0-counters')).toBeVisible();
    expect(row.getByText('memory: 40Gi')).toBeVisible();
    expect(row.getByText('multiprocessors: 66')).toBeVisible();
  });
});
