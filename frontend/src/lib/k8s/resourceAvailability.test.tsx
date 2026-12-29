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

import * as __rstestActual0 from './api/v1/hooks' with { rstest: 'importActual' };
import * as __rstestActual1 from './api/v1/clusterRequests' with { rstest: 'importActual' };
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

import App from '../../App';
import { useSelectedClusters } from './api/v1/hooks';
import { isResourceServed, useClustersServing, useIsResourceServed } from './resourceAvailability';

const { mockRequest } = rstest.hoisted(() => ({ mockRequest: testRunner.fn() }));

rstest.mock('./api/v1/clusterRequests', () => ({
  ...(__rstestActual1),
  request: mockRequest,
}));

rstest.mock('./api/v1/hooks', () => ({
  ...(__rstestActual0),
  useSelectedClusters: testRunner.fn(),
}));

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

describe('isResourceServed', () => {
  beforeEach(() => mockRequest.mockReset());

  it('is true when the version lists the resource', async () => {
    mockRequest.mockResolvedValue({ resources: [{ name: 'deviceclasses' }] });

    await expect(isResourceServed('dra', 'resource.k8s.io/v1', 'deviceclasses')).resolves.toBe(
      true
    );
    expect(mockRequest).toHaveBeenCalledWith('/apis/resource.k8s.io/v1', { cluster: 'dra' });
  });

  it('is false when the version does not list the resource', async () => {
    mockRequest.mockResolvedValue({ resources: [{ name: 'resourceclaims' }] });

    await expect(isResourceServed('dra', 'resource.k8s.io/v1', 'deviceclasses')).resolves.toBe(
      false
    );
  });

  it('is false when the version is not served at all', async () => {
    mockRequest.mockRejectedValueOnce(new Error('404'));

    expect(await isResourceServed('old', 'resource.k8s.io/v1', 'deviceclasses')).toBe(false);
  });

  it('tries each version in order until one serves the resource', async () => {
    mockRequest
      .mockRejectedValueOnce(new Error('404'))
      .mockResolvedValueOnce({ resources: [{ name: 'podgroups' }] });

    await expect(
      isResourceServed(
        'gang',
        ['scheduling.k8s.io/v1beta1', 'scheduling.k8s.io/v1alpha3'],
        'podgroups'
      )
    ).resolves.toBe(true);
    expect(mockRequest).toHaveBeenNthCalledWith(1, '/apis/scheduling.k8s.io/v1beta1', {
      cluster: 'gang',
    });
    expect(mockRequest).toHaveBeenNthCalledWith(2, '/apis/scheduling.k8s.io/v1alpha3', {
      cluster: 'gang',
    });
  });

  it('asks the core group under /api', async () => {
    mockRequest.mockResolvedValue({ resources: [{ name: 'pods' }] });

    await expect(isResourceServed('any', 'v1', 'pods')).resolves.toBe(true);
    expect(mockRequest).toHaveBeenCalledWith('/api/v1', { cluster: 'any' });
  });
});

const deviceClasses = {
  apiVersion: 'resource.k8s.io/v1',
  apiName: 'deviceclasses',
  isEnabled: testRunner.fn<(cluster: string) => Promise<boolean>>(),
};

describe('useClustersServing', () => {
  afterEach(() => { testRunner.restoreAllMocks(); });

  it('keeps only the selected clusters that serve the resource', async () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue(['legacy', 'dra', 'other-dra']);
    deviceClasses.isEnabled.mockImplementation(async cluster => cluster !== 'legacy');

    const { result } = renderHook(() => useClustersServing(deviceClasses), { wrapper });

    await waitFor(() => expect(result.current).toEqual(['dra', 'other-dra']));
  });

  it('is unknown while nothing is selected, without probing', () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue([]);
    deviceClasses.isEnabled.mockClear();

    const { result } = renderHook(() => useClustersServing(deviceClasses), { wrapper });

    expect(result.current).toBeUndefined();
    expect(deviceClasses.isEnabled).not.toHaveBeenCalled();
  });

  it('is unknown until the selected clusters have answered', () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue(['dra']);
    deviceClasses.isEnabled.mockClear().mockReturnValue(new Promise(() => {}));

    const { result } = renderHook(() => useClustersServing(deviceClasses), { wrapper });

    expect(result.current).toBeUndefined();
  });

  it('is empty once no selected cluster serves the resource', async () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue(['legacy']);
    deviceClasses.isEnabled.mockClear().mockResolvedValue(false);

    const { result } = renderHook(() => useClustersServing(deviceClasses), { wrapper });

    await waitFor(() => expect(result.current).toEqual([]));
  });

  it('keeps resources of the same name in different groups apart', async () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue(['cluster']);
    const pods = { apiVersion: 'v1', apiName: 'pods', isEnabled: async () => true };
    const podMetrics = {
      apiVersion: 'metrics.k8s.io/v1beta1',
      apiName: 'pods',
      isEnabled: async () => false,
    };

    const { result } = renderHook(
      () => [useClustersServing(pods), useClustersServing(podMetrics)],
      { wrapper }
    );

    await waitFor(() => expect(result.current).toEqual([['cluster'], []]));
  });
});

describe('useIsResourceServed', () => {
  afterEach(() => { testRunner.restoreAllMocks(); });

  it('is true once any selected cluster serves the resource', async () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue(['legacy', 'dra']);
    deviceClasses.isEnabled.mockImplementation(async cluster => cluster === 'dra');

    const { result } = renderHook(() => useIsResourceServed(deviceClasses), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
  });

  it('is false while nothing serves the resource', () => {
    testRunner.mocked(useSelectedClusters).mockReturnValue([]);

    const { result } = renderHook(() => useIsResourceServed(deviceClasses), { wrapper });

    expect(result.current).toBe(false);
  });
});
