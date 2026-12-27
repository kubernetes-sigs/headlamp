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

import '../../i18n/config';
import { ThemeProvider } from '@mui/material/styles';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/k8s/api/v2/ApiError';
import type {
  KubeResourcePoolStatusRequest,
  PoolStatus,
  ResourcePoolStatusRequestStatus,
} from '../../lib/k8s/resourcePoolStatusRequest';
import ResourcePoolStatusRequest from '../../lib/k8s/resourcePoolStatusRequest';
import ResourceSlice from '../../lib/k8s/resourceSlice';
import { createMuiTheme } from '../../lib/themes';
import { TestContext } from '../../test';
import PoolAvailability from './PoolAvailability';
import { RESOURCE_SLICE_DUMMY_DATA } from './storyHelper';

const { mockPost, mockRemove, mockRequest } = vi.hoisted(() => ({
  mockPost: vi.fn(),
  mockRemove: vi.fn(),
  mockRequest: vi.fn(),
}));

vi.mock('../../lib/k8s/api/v1/clusterRequests', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/k8s/api/v1/clusterRequests')>()),
  post: mockPost,
  remove: mockRemove,
  request: mockRequest,
}));

const driver = 'gpu.example.com';
const theme = createMuiTheme({ base: 'light', name: 'light' });

const pool = (poolName: string, counts: Partial<PoolStatus> = {}): PoolStatus => ({
  driver,
  poolName,
  generation: 1,
  nodeName: poolName,
  totalDevices: 4,
  allocatedDevices: 1,
  availableDevices: 3,
  unavailableDevices: 0,
  ...counts,
});

const answer = (status?: ResourcePoolStatusRequestStatus): KubeResourcePoolStatusRequest => ({
  apiVersion: 'resource.k8s.io/v1alpha3',
  kind: 'ResourcePoolStatusRequest',
  metadata: { name: 'headlamp-pool-status-x1', uid: 'uid', creationTimestamp: '' },
  spec: { driver },
  status,
});

const condition = (type: string, message = type) => ({
  type,
  status: 'True',
  reason: type,
  message,
  lastTransitionTime: '2026-11-21T00:00:00Z',
});

const complete = (pools: PoolStatus[], poolCount = pools.length) =>
  answer({ poolCount, pools, conditions: [condition('Complete')] });

const renderPage = (search: Record<string, string> = { driver }, cluster = 'gpu-cluster') =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestContext routerMap={{ cluster }} urlPrefix="/c" urlSearchParams={search}>
        <ThemeProvider theme={theme}>
          <PoolAvailability />
        </ThemeProvider>
      </TestContext>
    </QueryClientProvider>
  );

const mockSlices = (result: { items: ResourceSlice[] | null; errors: ApiError[] | null }) =>
  vi.spyOn(ResourceSlice, 'useList').mockReturnValue(result as any);

const mockAccess = (isAllowed: (cluster?: string) => boolean) =>
  vi
    .spyOn(ResourcePoolStatusRequest, 'getAuthorization')
    .mockImplementation(async (_verb, _attrs, cluster) => ({
      status: { allowed: isAllowed(cluster) },
    }));

describe('PoolAvailability', () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockRequest.mockReset();
    mockRemove.mockReset().mockResolvedValue({});
    vi.spyOn(ResourcePoolStatusRequest, 'isEnabled').mockResolvedValue(true);
    mockAccess(() => true);
    mockSlices({
      items: RESOURCE_SLICE_DUMMY_DATA.map(slice => new ResourceSlice(slice, 'gpu-cluster')),
      errors: null,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("shows the devices of each of the driver's pools", async () => {
    mockPost.mockResolvedValue(
      complete([pool('worker-0'), pool('worker-1', { allocatedDevices: 4, availableDevices: 0 })])
    );

    renderPage();

    const row = (await screen.findByText('worker-1', { selector: 'td' })).closest('tr')!;
    expect([...row.querySelectorAll('td')].map(cell => cell.textContent)).toEqual([
      'worker-1',
      'worker-1',
      '0',
      '4',
      '0',
      '4',
    ]);
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ spec: { driver } }),
      true,
      { cluster: 'gpu-cluster' }
    );
  });

  it('asks only for the pool it was opened for, and for all pools when asked to', async () => {
    mockPost
      .mockResolvedValueOnce(complete([pool('worker-0')]))
      .mockResolvedValueOnce(complete([pool('worker-0'), pool('worker-1')]));

    renderPage({ driver, pool: 'worker-0' });

    expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
    expect(screen.queryByText('worker-1', { selector: 'td' })).not.toBeInTheDocument();
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ spec: { driver, poolName: 'worker-0' } }),
      true,
      { cluster: 'gpu-cluster' }
    );

    await userEvent.click(screen.getByRole('button', { name: 'Show all pools' }));

    expect(await screen.findByText('worker-1', { selector: 'td' })).toBeVisible();
    expect(screen.getByText('worker-0', { selector: 'td' })).toBeVisible();
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ spec: { driver } }),
      true,
      { cluster: 'gpu-cluster' }
    );
  });

  it('shows a selected pool that an answer for the whole driver would leave out', async () => {
    // The cluster returns at most 100 pools for a driver unless asked for one by name.
    const allPools = Array.from({ length: 150 }, (_, i) => pool(`worker-${i}`));
    mockPost.mockImplementation(async (_url, body) =>
      body.spec.poolName
        ? complete(allPools.filter(p => p.poolName === body.spec.poolName))
        : complete(allPools.slice(0, 100), allPools.length)
    );

    renderPage({ driver, pool: 'worker-120' });

    expect(await screen.findByText('worker-120', { selector: 'td' })).toBeVisible();
    expect(screen.queryByText('No results found')).not.toBeInTheDocument();
  });

  it('says when the driver has no pools', async () => {
    mockPost.mockResolvedValue(complete([]));

    renderPage();

    expect(await screen.findByText('This driver has no pools.', { selector: 'p' })).toBeVisible();
  });

  it('does not say the driver has no pools when only the chosen one is missing', async () => {
    mockPost.mockResolvedValue(complete([pool('worker-0')]));

    renderPage({ driver, pool: 'gone' });

    expect(await screen.findByText('No results found', { selector: 'p' })).toBeVisible();
    expect(screen.queryByText('This driver has no pools.')).not.toBeInTheDocument();
  });

  it('says a pool is incomplete instead of showing zero devices', async () => {
    mockPost.mockResolvedValue(
      complete([
        pool('worker-0', {
          totalDevices: undefined,
          allocatedDevices: undefined,
          availableDevices: undefined,
          unavailableDevices: undefined,
          validationError: 'PoolIncomplete: 1 of 2 slices published',
        }),
      ])
    );

    renderPage();

    const label = await screen.findByText('Incomplete');
    expect(label).toHaveAttribute('tabindex', '0');
    expect(screen.getByLabelText('PoolIncomplete: 1 of 2 slices published')).toBeVisible();
    expect([...label.closest('tr')!.querySelectorAll('td')].map(cell => cell.textContent)).toEqual([
      'worker-0',
      'worker-0',
      'Incomplete',
      '-',
      '-',
      '-',
    ]);
  });

  it('shows the counts of a pool that has another validation error', async () => {
    mockPost.mockResolvedValue(
      complete([
        pool('worker-0', { availableDevices: 0, validationError: 'PartitionTypeMissing: gpu-0' }),
      ])
    );

    renderPage();

    const label = await screen.findByText('Validation error');
    expect(label).toHaveAttribute('tabindex', '0');
    expect(screen.getByLabelText('PartitionTypeMissing: gpu-0')).toBeVisible();
    expect([...label.closest('tr')!.querySelectorAll('td')].map(cell => cell.textContent)).toEqual([
      'worker-0',
      'worker-0',
      '0Validation error',
      '1',
      '0',
      '4',
    ]);
  });

  it('says a pool is not counted when it has no counts for another reason', async () => {
    mockPost.mockResolvedValue(
      complete([
        pool('worker-0', {
          totalDevices: undefined,
          allocatedDevices: undefined,
          availableDevices: undefined,
          unavailableDevices: undefined,
          validationError: 'Some other problem',
        }),
      ])
    );

    renderPage();

    expect(await screen.findByText('Not counted')).toBeVisible();
    expect(screen.queryByText('Incomplete')).not.toBeInTheDocument();
  });

  it.each([
    ['all pools', { driver }],
    ['one pool', { driver, pool: 'worker-0' }],
  ])('says when the cluster left out some pools, showing %s', async (_shown, search) => {
    mockPost.mockResolvedValue(complete([pool('worker-0'), pool('worker-1')], 150));

    renderPage(search as Record<string, string>);

    expect(await screen.findByText('The cluster returned 2 of 150 pools.')).toBeVisible();
  });

  it('shows why the cluster could not calculate availability', async () => {
    mockPost.mockResolvedValue(answer({ conditions: [condition('Failed', 'Listing failed')] }));

    renderPage();

    expect(await screen.findByText('Listing failed')).toBeVisible();
  });

  it('says when the cluster is waiting for a driver to publish a pool', async () => {
    mockPost.mockResolvedValue(answer());
    mockRequest.mockResolvedValue(answer({ conditions: [condition('WaitingForPools')] }));

    renderPage();

    expect(
      await screen.findByText(
        'The driver is still publishing a pool. The cluster waits up to 15 seconds for it.',
        undefined,
        { timeout: 3_000 }
      )
    ).toBeVisible();
  });

  it('says there is no result yet when the cluster never answers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockPost.mockResolvedValue(answer());
    mockRequest.mockResolvedValue(answer());

    renderPage();
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    await act(() => vi.advanceTimersByTimeAsync(31_000));

    expect(
      await screen.findByText('No result yet, the pool may still be publishing or be incomplete.')
    ).toBeVisible();
  });

  it('asks nothing when the user is not allowed to', async () => {
    const getAuthorization = mockAccess(() => false);

    renderPage();

    expect(
      await screen.findByText(
        'You are not allowed to request pool status. By default, only cluster admins can.'
      )
    ).toBeVisible();
    expect(getAuthorization).toHaveBeenCalledWith('create', expect.anything(), 'gpu-cluster');
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('asks nothing until it knows whether the user is allowed to', async () => {
    const getAuthorization = vi
      .spyOn(ResourcePoolStatusRequest, 'getAuthorization')
      .mockReturnValue(new Promise(() => {}));

    renderPage();

    await waitFor(() => expect(getAuthorization).toHaveBeenCalled());
    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeVisible();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('shows why it could not check whether the user is allowed to ask', async () => {
    vi.spyOn(ResourcePoolStatusRequest, 'getAuthorization').mockRejectedValue(
      new Error('Bad gateway')
    );

    renderPage();

    expect(await screen.findByText('Bad gateway')).toBeVisible();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('says when the cluster refuses a user who was allowed to ask', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('forbidden'), { status: 403 }));

    renderPage();

    expect(
      await screen.findByText(
        'You are not allowed to request pool status. By default, only cluster admins can.'
      )
    ).toBeVisible();
  });

  it('asks nothing when the cluster does not serve the API', async () => {
    vi.spyOn(ResourcePoolStatusRequest, 'isEnabled').mockResolvedValue(false);

    renderPage();

    expect(
      await screen.findByText(
        'Pool availability needs the DRAResourcePoolStatus feature gate and the resource.k8s.io/v1alpha3 API.'
      )
    ).toBeVisible();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('asks for a driver before asking the cluster', async () => {
    renderPage({});

    expect(
      await screen.findByText('Pick a driver to see how many of its devices are free.')
    ).toBeVisible();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('says no driver publishes devices only once the slices are listed', async () => {
    mockSlices({ items: [], errors: null });

    renderPage({});

    expect(await screen.findByText('No driver publishes devices in this cluster.')).toBeVisible();
  });

  it('waits for the slices before saying what there is to pick', async () => {
    mockSlices({ items: null, errors: null });

    renderPage({});

    expect(await screen.findByLabelText('Driver')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Loading' })).toBeVisible();
    expect(screen.queryByText(/No driver publishes devices/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Pick a driver/)).not.toBeInTheDocument();
  });

  it.each([
    ['no items', null],
    ['an empty list', []],
  ])('says when the slices cannot be listed, given %s', async (_given, items) => {
    mockSlices({ items, errors: [new ApiError('Bad gateway', { status: 502 })] });

    renderPage({});

    expect(await screen.findByText('Failed to load resources')).toBeVisible();
    expect(screen.queryByText(/No driver publishes devices/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Pick a driver/)).not.toBeInTheDocument();
  });

  it('still answers for the driver it was opened for when the slices cannot be listed', async () => {
    mockSlices({ items: null, errors: [new ApiError('Forbidden', { status: 403 })] });
    mockPost.mockResolvedValue(complete([pool('worker-0')]));

    renderPage();

    expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
    expect(screen.getByText("You don't have permissions to view this resource")).toBeVisible();
  });

  describe('with several clusters selected', () => {
    const clusters = 'cpu-cluster+gpu-cluster+tpu-cluster';

    beforeEach(() => {
      vi.spyOn(ResourcePoolStatusRequest, 'isEnabled').mockImplementation(
        async name => name !== 'cpu-cluster'
      );
      mockPost.mockResolvedValue(complete([pool('worker-0')]));
    });

    it('asks a cluster that serves the API, and names it', async () => {
      renderPage({ driver }, clusters);

      expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
      expect(screen.getByRole('combobox', { name: 'Cluster' })).toHaveTextContent('gpu-cluster');
      expect(ResourceSlice.useList).toHaveBeenLastCalledWith({ cluster: 'gpu-cluster' });
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(mockPost.mock.calls[0][3]).toEqual({ cluster: 'gpu-cluster' });
    });

    it('offers only the clusters that serve the API, and opens the one picked', async () => {
      renderPage({ driver }, clusters);
      await screen.findByText('worker-0', { selector: 'td' });

      await userEvent.click(screen.getByRole('combobox', { name: 'Cluster' }));
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
        'gpu-cluster',
        'tpu-cluster',
      ]);
      await userEvent.click(screen.getByRole('option', { name: 'tpu-cluster' }));

      // The drivers of the other cluster may differ, so one has to be picked again.
      expect(
        await screen.findByText('Pick a driver to see how many of its devices are free.')
      ).toBeVisible();
      expect(ResourceSlice.useList).toHaveBeenLastCalledWith({ cluster: 'tpu-cluster' });
    });

    it('asks the picked cluster about the driver picked next', async () => {
      renderPage({ cluster: 'tpu-cluster' }, clusters);

      await userEvent.click(await screen.findByRole('combobox', { name: 'Driver' }));
      await userEvent.click(screen.getByRole('option', { name: driver }));

      expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
      expect(screen.getByRole('combobox', { name: 'Cluster' })).toHaveTextContent('tpu-cluster');
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(mockPost.mock.calls[0][3]).toEqual({ cluster: 'tpu-cluster' });
    });

    it('checks access in the picked cluster', async () => {
      mockAccess(name => name === 'tpu-cluster');
      renderPage({ driver }, clusters);

      expect(await screen.findByText(/You are not allowed to request pool status/)).toBeVisible();
      expect(mockPost).not.toHaveBeenCalled();

      await userEvent.click(screen.getByRole('combobox', { name: 'Cluster' }));
      await userEvent.click(screen.getByRole('option', { name: 'tpu-cluster' }));
      await userEvent.click(await screen.findByRole('combobox', { name: 'Driver' }));
      await userEvent.click(screen.getByRole('option', { name: driver }));

      expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(mockPost.mock.calls[0][3]).toEqual({ cluster: 'tpu-cluster' });
    });

    it('opens the cluster it is linked to', async () => {
      renderPage({ cluster: 'tpu-cluster', driver }, clusters);

      expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
      expect(mockPost.mock.calls[0][3]).toEqual({ cluster: 'tpu-cluster' });
    });

    it('does not ask a linked cluster that does not serve the API', async () => {
      renderPage({ cluster: 'cpu-cluster', driver }, clusters);

      expect(await screen.findByText('worker-0', { selector: 'td' })).toBeVisible();
      expect(screen.getByRole('combobox', { name: 'Cluster' })).toHaveTextContent('gpu-cluster');
      expect(mockPost.mock.calls[0][3]).toEqual({ cluster: 'gpu-cluster' });
    });
  });

  it('has no cluster to pick with one cluster selected', async () => {
    renderPage({});

    expect(await screen.findByRole('combobox', { name: 'Driver' })).toBeVisible();
    expect(screen.queryByRole('combobox', { name: 'Cluster' })).not.toBeInTheDocument();
  });
});
