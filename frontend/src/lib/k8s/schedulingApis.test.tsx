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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import App from '../../App';
import { useSelectedClusters } from './api/v1/hooks';
import PodGroup from './podGroup';
import {
  useCompositePodGroupClusters,
  useListPerVersion,
  usePodGroupClustersByVersion,
  useSchedulingApiClusters,
  useSchedulingApisEnabled,
} from './schedulingApis';

const { mockRequest } = vi.hoisted(() => ({ mockRequest: vi.fn() }));

vi.mock('./api/v1/clusterRequests', async importOriginal => ({
  ...(await importOriginal<typeof import('./api/v1/clusterRequests')>()),
  request: mockRequest,
}));

vi.mock('./api/v1/hooks', async importOriginal => ({
  ...(await importOriginal<typeof import('./api/v1/hooks')>()),
  useSelectedClusters: vi.fn(),
}));

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const V1BETA1 = 'scheduling.k8s.io/v1beta1';
const V1ALPHA3 = 'scheduling.k8s.io/v1alpha3';
const V1ALPHA2 = 'scheduling.k8s.io/v1alpha2';

function serve(versionsPerCluster: Record<string, string[]>) {
  mockRequest.mockImplementation(async (path: string, { cluster }: { cluster: string }) => {
    const version = path.replace('/apis/', '');
    if (!versionsPerCluster[cluster]?.includes(version)) {
      throw new Error('404');
    }
    const resources = ['workloads', 'podgroups'];
    if (version === V1ALPHA3) {
      resources.push('compositepodgroups');
    }
    return { resources: resources.map(name => ({ name })) };
  });
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

beforeEach(() => {
  mockRequest.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe('usePodGroupClustersByVersion', () => {
  it('groups the serving clusters by the newest version each serves', async () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['legacy', 'beta', 'both', 'older']);
    serve({ beta: [V1BETA1], both: [V1BETA1, V1ALPHA3], older: [V1ALPHA2] });

    const { result } = renderHook(() => usePodGroupClustersByVersion(), { wrapper });

    await waitFor(() =>
      expect(result.current).toEqual({ [V1BETA1]: ['beta', 'both'], [V1ALPHA2]: ['older'] })
    );
  });

  it('is empty while nothing is selected, without probing', () => {
    vi.mocked(useSelectedClusters).mockReturnValue([]);

    const { result } = renderHook(() => usePodGroupClustersByVersion(), { wrapper });

    expect(result.current).toEqual({});
    expect(mockRequest).not.toHaveBeenCalled();
  });
});

describe('useSchedulingApiClusters', () => {
  it('keeps the selected clusters that serve the APIs in any version', async () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['legacy', 'beta', 'older']);
    serve({ beta: [V1BETA1], older: [V1ALPHA2] });

    const { result } = renderHook(() => useSchedulingApiClusters(), { wrapper });

    await waitFor(() => expect(result.current).toEqual(['beta', 'older']));
  });

  it('is empty when no selected cluster serves the APIs', async () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['legacy']);
    serve({});

    const { result } = renderHook(() => useSchedulingApiClusters(), { wrapper });

    await waitFor(() => expect(mockRequest).toHaveBeenCalled());
    expect(result.current).toEqual([]);
  });
});

describe('useCompositePodGroupClusters', () => {
  it('keeps only the selected clusters that serve CompositePodGroup', async () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['flat', 'composite']);
    serve({ flat: [V1BETA1], composite: [V1ALPHA3] });

    const { result } = renderHook(() => useCompositePodGroupClusters(), { wrapper });

    await waitFor(() => expect(result.current).toEqual(['composite']));
  });
});

describe('useSchedulingApisEnabled', () => {
  it('is true once any selected cluster serves the APIs', async () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['legacy', 'gang']);
    serve({ gang: [V1ALPHA2] });

    const { result } = renderHook(() => useSchedulingApisEnabled(), { wrapper });

    await waitFor(() => expect(result.current).toBe(true));
  });
});

describe('useListPerVersion', () => {
  it('lists every serving cluster in one list, each through the version it serves', () => {
    const useList = vi
      .spyOn(PodGroup, 'useList')
      .mockReturnValue({ items: [], isLoading: false } as any);

    renderHook(() =>
      useListPerVersion(PodGroup, { [V1BETA1]: ['beta'], [V1ALPHA2]: ['older'] }, ['default'])
    );

    expect(useList.mock.calls.map(call => call[0])).toEqual([
      {
        namespace: ['default'],
        clusters: ['beta', 'older'],
        apiVersionByCluster: { beta: V1BETA1, older: V1ALPHA2 },
      },
    ]);
  });

  it('keeps a cluster named __proto__', () => {
    const useList = vi
      .spyOn(PodGroup, 'useList')
      .mockReturnValue({ items: [], isLoading: false } as any);

    renderHook(() => useListPerVersion(PodGroup, { [V1BETA1]: ['__proto__'] }));

    const { clusters, apiVersionByCluster } = useList.mock.calls[0][0] as any;
    expect(clusters).toEqual(['__proto__']);
    expect(Object.hasOwn(apiVersionByCluster, '__proto__')).toBe(true);
    expect(apiVersionByCluster['__proto__']).toBe(V1BETA1);
  });

  it('is null while the list is loading, then holds its items', () => {
    const beta = { metadata: { uid: 'beta' } };
    const older = { metadata: { uid: 'older' } };
    let list: { items: unknown[] | null; isLoading: boolean } = { items: null, isLoading: true };
    vi.spyOn(PodGroup, 'useList').mockImplementation(() => list as any);
    const clustersByVersion = { [V1BETA1]: ['beta'], [V1ALPHA2]: ['older'] };

    const { result, rerender } = renderHook(() => useListPerVersion(PodGroup, clustersByVersion));

    expect(result.current).toBeNull();

    list = { items: [beta, older], isLoading: false };
    rerender();

    expect(result.current).toEqual([beta, older]);
  });

  it('stays null while one cluster has its items and another is still loading', () => {
    const beta = { metadata: { uid: 'beta' } };
    vi.spyOn(PodGroup, 'useList').mockReturnValue({ items: [beta], isLoading: true } as any);

    const { result } = renderHook(() =>
      useListPerVersion(PodGroup, { [V1BETA1]: ['beta'], [V1ALPHA2]: ['older'] })
    );

    expect(result.current).toBeNull();
  });

  it('is empty, not loading, while no cluster serves the resource', () => {
    vi.spyOn(PodGroup, 'useList').mockReturnValue({ items: null, isLoading: true } as any);

    const { result } = renderHook(() => useListPerVersion(PodGroup, {}));

    expect(result.current).toEqual([]);
  });
});
