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

import { useQuery } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import App from '../../../../App';
import { useCluster, useSelectedClusters } from '../../../../lib/k8s';
import ClusterTrustBundle from '../../../../lib/k8s/clusterTrustBundle';
import CompositePodGroup from '../../../../lib/k8s/compositePodGroup';
import ConfigMap from '../../../../lib/k8s/configMap';
import CRD from '../../../../lib/k8s/crd';
import { useGatewayL4RouteAvailability } from '../../../../lib/k8s/gatewayL4RouteAvailability';
import JobSet from '../../../../lib/k8s/jobSet';
import LeaderWorkerSet from '../../../../lib/k8s/leaderWorkerSet';
import Pod from '../../../../lib/k8s/pod';
import PodGroup from '../../../../lib/k8s/podGroup';
import ResourceClaim from '../../../../lib/k8s/resourceClaim';
import {
  useCompositePodGroupClustersByVersion,
  usePodGroupClustersByVersion,
  useSchedulingWorkloadClustersByVersion,
} from '../../../../lib/k8s/schedulingApis';
import VPA from '../../../../lib/k8s/vpa';
import { useNamespaces } from '../../../../redux/filterSlice';
import { GraphSource } from '../../graph/graphModel';
import { useGetAllSources } from './sources';

vi.mock('@tanstack/react-query', async importOriginal => ({
  ...(await importOriginal<typeof import('@tanstack/react-query')>()),
  useQuery: vi.fn(),
}));
vi.mock('../../../../lib/k8s/api/v1/hooks', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/k8s/api/v1/hooks')>()),
  useCluster: vi.fn(),
  useSelectedClusters: vi.fn(),
}));
vi.mock('../../../../redux/filterSlice', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../redux/filterSlice')>()),
  useNamespaces: vi.fn(),
}));
vi.mock('../../../../lib/k8s/gatewayL4RouteAvailability', () => ({
  useGatewayL4RouteAvailability: vi.fn(),
}));
vi.mock('../../../../lib/k8s/schedulingApis', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../../lib/k8s/schedulingApis')>()),
  usePodGroupClustersByVersion: vi.fn(),
  useSchedulingWorkloadClustersByVersion: vi.fn(),
  useCompositePodGroupClustersByVersion: vi.fn(),
}));

// Initialize the complete Kubernetes class registry before loading source definitions.
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const V1BETA1 = 'scheduling.k8s.io/v1beta1';
const V1ALPHA3 = 'scheduling.k8s.io/v1alpha3';
const V1ALPHA2 = 'scheduling.k8s.io/v1alpha2';

const askedVersions = (useList: { mock: { calls: any[][]; contexts: any[] } }) =>
  useList.mock.calls.map((call, index) => [
    useList.mock.contexts[index].apiVersion,
    call[0].clusters,
  ]);

const findGroup = (sources: GraphSource[], id: string) =>
  sources.find(source => source.id === id && 'sources' in source) as Extract<
    GraphSource,
    { sources: GraphSource[] }
  >;

const findLeaf = (
  sources: GraphSource[],
  id: string
): Extract<GraphSource, { useData: () => unknown }> | undefined => {
  for (const source of sources) {
    if ('sources' in source) {
      const leaf = findLeaf(source.sources, id);
      if (leaf) return leaf;
    } else if (source.id === id) {
      return source;
    }
  }
  return undefined;
};

const crd = (kind: string, group: string, apiName: string) => {
  const CustomResource = class {
    static apiName = apiName;
    static apiVersion = `${group}/v1`;
    static kind = kind;
    static get apiGroupName() {
      return group;
    }
    static useList = vi.fn(() => [null]);
  };
  const apiGroup: [string, string, string] = [group, 'v1', apiName];
  return {
    spec: { group, names: { kind } },
    getMainAPIGroup: () => apiGroup,
    getMainAPIGroupOrNull: () => apiGroup,
    makeCRClass: () => CustomResource,
    makeCRClassOrNull: () => CustomResource,
  } as unknown as CRD;
};

describe('useGetAllSources', () => {
  beforeEach(() => {
    vi.mocked(useNamespaces).mockReturnValue(['namespace-a']);
    vi.mocked(useCluster).mockReturnValue('cluster-a');
    vi.mocked(useSelectedClusters).mockReturnValue(['cluster-a']);
    vi.mocked(useQuery).mockReturnValue({
      data: [],
    } as ReturnType<typeof useQuery>);
    vi.mocked(useGatewayL4RouteAvailability).mockReturnValue({ data: [] } as unknown as ReturnType<
      typeof useGatewayL4RouteAvailability
    >);
    vi.spyOn(CRD, 'useList').mockReturnValue({ items: null } as ReturnType<typeof CRD.useList>);
    vi.mocked(usePodGroupClustersByVersion).mockReturnValue({});
    vi.mocked(useSchedulingWorkloadClustersByVersion).mockReturnValue({});
    vi.mocked(useCompositePodGroupClustersByVersion).mockReturnValue({});
    vi.spyOn(VPA, 'isEnabled').mockResolvedValue(false);
  });

  afterEach(() => vi.restoreAllMocks());

  it('returns built-in groups with their default selection settings', () => {
    const { result } = renderHook(() => useGetAllSources());

    expect(result.current.map(source => source.id)).toEqual([
      'workloads',
      'storage',
      'cluster',
      'network',
      'security',
      'configuration',
    ]);
    expect(findGroup(result.current, 'cluster').isEnabledByDefault).toBe(false);
    expect(findGroup(result.current, 'security').isEnabledByDefault).toBe(false);
    expect(findGroup(result.current, 'configuration').isEnabledByDefault).toBe(false);
    expect(findLeaf(result.current, 'Pod')).toBeDefined();
  });

  it('includes RBAC and certificate resources in Security as their APIs are available', () => {
    let servingClusters: string[] | undefined;
    const bundleSourceId = 'certificates.k8s.io/ClusterTrustBundle';
    vi.mocked(useSelectedClusters).mockReturnValue(['cluster-a', 'cluster-b']);
    vi.mocked(useQuery).mockImplementation(
      ({ queryKey }) =>
        ({
          data:
            queryKey[0] === 'clustersServing' && queryKey[2] === ClusterTrustBundle.apiName
              ? servingClusters
              : [],
        } as ReturnType<typeof useQuery>)
    );
    const { result, rerender } = renderHook(() => useGetAllSources());

    expect(findGroup(result.current, 'security').sources.map(source => source.id)).toEqual([
      'ServiceAccount',
      'rbac.authorization.k8s.io/Role',
      'rbac.authorization.k8s.io/RoleBinding',
      'rbac.authorization.k8s.io/ClusterRole',
      'rbac.authorization.k8s.io/ClusterRoleBinding',
      'certificates.k8s.io/CertificateSigningRequest',
    ]);

    servingClusters = [];
    rerender();
    expect(findLeaf(result.current, bundleSourceId)).toBeUndefined();

    servingClusters = ['cluster-b'];
    rerender();
    const bundleSource = findLeaf(findGroup(result.current, 'security').sources, bundleSourceId);
    expect(bundleSource).toBeDefined();

    const bundle = new ClusterTrustBundle(
      {
        ...ClusterTrustBundle.getBaseObject(),
        metadata: { name: 'bundle', uid: 'bundle-1', creationTimestamp: '2026-01-01T00:00:00Z' },
      },
      'cluster-b'
    );
    const useList = vi.spyOn(ClusterTrustBundle, 'useList').mockReturnValue([[bundle]] as any);
    const { result: data } = renderHook(() => bundleSource!.useData());

    expect(useList).toHaveBeenCalledWith({ namespace: ['namespace-a'], clusters: ['cluster-b'] });
    expect(data.current).toEqual({ nodes: [{ id: 'bundle-1', kubeObject: bundle }] });
  });

  it('loads leaf data as null and then converts Kubernetes objects to graph nodes', () => {
    const pod = new Pod({ metadata: { uid: 'pod-1', name: 'pod-1' } } as any, 'cluster-a');
    const useList = vi.spyOn(Pod, 'useList').mockReturnValue([null] as any);
    const { result: sources } = renderHook(() => useGetAllSources());
    const podSource = findLeaf(sources.current, 'Pod')! as Extract<
      GraphSource,
      { useData: () => unknown }
    >;
    const { result, rerender } = renderHook(() => podSource.useData());

    expect(result.current).toBeNull();
    expect(useList).toHaveBeenCalledWith({ namespace: ['namespace-a'] });

    useList.mockReturnValue([[pod]] as any);
    rerender();

    expect(result.current).toEqual({ nodes: [{ id: 'pod-1', kubeObject: pod }] });
  });

  it('adds the scheduling group only when the alpha APIs are served', () => {
    const { result: withoutApis } = renderHook(() => useGetAllSources());

    expect(findGroup(withoutApis.current, 'scheduling')).toBeUndefined();

    vi.mocked(usePodGroupClustersByVersion).mockReturnValue({ [V1BETA1]: ['cluster-a'] });
    vi.mocked(useCompositePodGroupClustersByVersion).mockReturnValue({ [V1ALPHA3]: ['cluster-a'] });
    const { result } = renderHook(() => useGetAllSources());
    const scheduling = findGroup(result.current, 'scheduling');

    expect(scheduling.isEnabledByDefault).toBe(false);
    expect(scheduling.sources.map(source => source.id)).toEqual([
      'scheduling.k8s.io/Workload',
      'scheduling.k8s.io/CompositePodGroup',
      'scheduling.k8s.io/PodGroup',
    ]);
  });

  it('asks each cluster for the PodGroup version it serves', () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['legacy', 'beta', 'older']);
    vi.mocked(usePodGroupClustersByVersion).mockReturnValue({
      [V1BETA1]: ['beta'],
      [V1ALPHA2]: ['older'],
    });
    const useList = vi.spyOn(PodGroup, 'useList').mockReturnValue([null] as any);

    const { result: sources } = renderHook(() => useGetAllSources());
    const podGroupSource = findLeaf(sources.current, 'scheduling.k8s.io/PodGroup')!;
    renderHook(() => podGroupSource.useData());

    expect(askedVersions(useList)).toEqual([
      [V1BETA1, ['beta']],
      [V1ALPHA3, []],
      [V1ALPHA2, ['older']],
    ]);
  });

  it('shows the scheduling kinds with their own icons in the source picker', () => {
    vi.mocked(usePodGroupClustersByVersion).mockReturnValue({ [V1BETA1]: ['cluster-a'] });

    const { result } = renderHook(() => useGetAllSources());
    const podGroupSource = findLeaf(result.current, 'scheduling.k8s.io/PodGroup')!;

    expect((podGroupSource.icon as ReactElement<{ apiGroup?: string }>).props.apiGroup).toBe(
      'scheduling.k8s.io'
    );
  });

  it('leaves CompositePodGroup out while its own feature gate is disabled', () => {
    vi.mocked(usePodGroupClustersByVersion).mockReturnValue({ [V1BETA1]: ['cluster-a'] });

    const { result } = renderHook(() => useGetAllSources());

    expect(findGroup(result.current, 'scheduling').sources.map(source => source.id)).toEqual([
      'scheduling.k8s.io/Workload',
      'scheduling.k8s.io/PodGroup',
    ]);
  });

  it('asks the CompositePodGroup source only for the clusters that serve it', () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['gang', 'composite']);
    vi.mocked(usePodGroupClustersByVersion).mockReturnValue({ [V1BETA1]: ['gang', 'composite'] });
    vi.mocked(useCompositePodGroupClustersByVersion).mockReturnValue({ [V1ALPHA3]: ['composite'] });
    const useList = vi.spyOn(CompositePodGroup, 'useList').mockReturnValue([null] as any);

    const { result: sources } = renderHook(() => useGetAllSources());
    const compositeSource = findLeaf(sources.current, 'scheduling.k8s.io/CompositePodGroup')!;
    renderHook(() => compositeSource.useData());

    expect(askedVersions(useList)).toEqual([[V1ALPHA3, ['composite']]]);
  });

  it('keeps Gateway sources group-gated without adding undiscovered L4 kinds', () => {
    vi.mocked(useQuery).mockReturnValue({
      data: [{ groupName: 'gateway.networking.k8s.io' }],
    } as ReturnType<typeof useQuery>);

    const { result } = renderHook(() => useGetAllSources());
    const gateway = findGroup(result.current, 'gateway-beta');

    expect(gateway.isEnabledByDefault).toBe(false);
    expect(gateway.sources.map(source => source.label)).toContain('gateways');
    expect(findLeaf(result.current, 'gateway.networking.k8s.io/TCPRoute')).toBeUndefined();
    expect(findLeaf(result.current, 'gateway.networking.k8s.io/UDPRoute')).toBeUndefined();
  });

  it.each([
    ['TCPRoute', 'gateway.networking.k8s.io/TCPRoute', 'gateway.networking.k8s.io/UDPRoute'],
    ['UDPRoute', 'gateway.networking.k8s.io/UDPRoute', 'gateway.networking.k8s.io/TCPRoute'],
  ])('adds only the exactly discovered %s source', (kind, expectedId, absentId) => {
    vi.mocked(useQuery).mockReturnValue({
      data: [{ groupName: 'gateway.networking.k8s.io' }],
    } as ReturnType<typeof useQuery>);
    vi.mocked(useGatewayL4RouteAvailability).mockReturnValue({
      data: [kind],
    } as unknown as ReturnType<typeof useGatewayL4RouteAvailability>);

    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, expectedId)).toBeDefined();
    expect(findLeaf(result.current, absentId)).toBeUndefined();
  });

  it('adds both translated L4 sources when both exact kinds are discovered', () => {
    vi.mocked(useQuery).mockReturnValue({
      data: [{ groupName: 'gateway.networking.k8s.io' }],
    } as ReturnType<typeof useQuery>);
    vi.mocked(useGatewayL4RouteAvailability).mockReturnValue({
      data: ['TCPRoute', 'UDPRoute'],
    } as unknown as ReturnType<typeof useGatewayL4RouteAvailability>);

    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, 'gateway.networking.k8s.io/TCPRoute')?.label).toBe(
      'TCP Routes'
    );
    expect(findLeaf(result.current, 'gateway.networking.k8s.io/UDPRoute')?.label).toBe(
      'UDP Routes'
    );
  });

  it('enables the Gateway group when focused discovery finds a safe L4 kind', () => {
    vi.mocked(useGatewayL4RouteAvailability).mockReturnValue({
      data: ['TCPRoute'],
    } as unknown as ReturnType<typeof useGatewayL4RouteAvailability>);

    const { result } = renderHook(() => useGetAllSources());

    expect(findGroup(result.current, 'gateway-beta')).toBeDefined();
    expect(findLeaf(result.current, 'gateway.networking.k8s.io/TCPRoute')).toBeDefined();
  });

  it('adds VPA after its availability check resolves', async () => {
    vi.spyOn(VPA, 'isEnabled').mockResolvedValue(true);
    const { result } = renderHook(() => useGetAllSources());

    await waitFor(() =>
      expect(findLeaf(result.current, 'autoscaling.k8s.io/VerticalPodAutoscaler')).toBeDefined()
    );
  });

  it('leaves JobSet and LeaderWorkerSet out when no cluster serves them', () => {
    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, 'jobset.x-k8s.io/JobSet')).toBeUndefined();
    expect(findLeaf(result.current, 'leaderworkerset.x-k8s.io/LeaderWorkerSet')).toBeUndefined();
    expect(findLeaf(result.current, 'Pod')).toBeDefined();
  });

  it('adds JobSet and LeaderWorkerSet when the selected clusters serve them', () => {
    const served = new Set([JobSet.apiName, LeaderWorkerSet.apiName]);
    vi.mocked(useQuery).mockImplementation(
      ({ queryKey }) =>
        ({
          data:
            queryKey[0] === 'clustersServing' && served.has(queryKey[2] as string)
              ? ['cluster-a']
              : [],
        } as ReturnType<typeof useQuery>)
    );
    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, 'jobset.x-k8s.io/JobSet')).toBeDefined();
    expect(findLeaf(result.current, 'leaderworkerset.x-k8s.io/LeaderWorkerSet')).toBeDefined();
  });

  it('adds an optional workload that only a secondary cluster serves', () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['cluster-a', 'cluster-b']);
    vi.mocked(useQuery).mockImplementation(
      ({ queryKey }) =>
        ({
          data:
            queryKey[0] === 'clustersServing' && queryKey[2] === JobSet.apiName
              ? ['cluster-b']
              : [],
        } as ReturnType<typeof useQuery>)
    );
    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, 'jobset.x-k8s.io/JobSet')).toBeDefined();
    expect(findLeaf(result.current, 'leaderworkerset.x-k8s.io/LeaderWorkerSet')).toBeUndefined();
  });

  it('asks the optional workloads only for the clusters that serve them', () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['cluster-a', 'cluster-b']);
    vi.mocked(useQuery).mockImplementation(
      ({ queryKey }) =>
        ({
          data:
            queryKey[0] === 'clustersServing' && queryKey[2] === JobSet.apiName
              ? ['cluster-b']
              : [],
        } as ReturnType<typeof useQuery>)
    );
    const useList = vi.spyOn(JobSet, 'useList').mockReturnValue([null] as any);

    const { result } = renderHook(() => useGetAllSources());
    renderHook(() => findLeaf(result.current, 'jobset.x-k8s.io/JobSet')!.useData());

    expect(askedVersions(useList)).toEqual([['jobset.x-k8s.io/v1alpha2', ['cluster-b']]]);
  });

  it('ignores a stale VPA availability result after the cluster changes', async () => {
    const resolvers: ((enabled: boolean) => void)[] = [];
    vi.spyOn(VPA, 'isEnabled').mockImplementation(
      () => new Promise(resolve => resolvers.push(resolve))
    );
    const { result, rerender } = renderHook(() => useGetAllSources());

    vi.mocked(useCluster).mockReturnValue('cluster-b');
    rerender();
    await act(async () => resolvers[0](true));

    expect(findLeaf(result.current, 'autoscaling.k8s.io/VerticalPodAutoscaler')).toBeUndefined();
  });

  it('groups custom resources and filters built-ins according to VPA availability', async () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({
      items: [
        crd('Widget', 'example.io', 'widgets'),
        crd('Gadget', 'example.io', 'gadgets'),
        crd('TCPRoute', 'example.io', 'tcproutes'),
        crd('UDPRoute', 'example.io', 'udproutes'),
        crd('Gateway', 'gateway.networking.k8s.io', 'gateways'),
        crd('TCPRoute', 'gateway.networking.k8s.io', 'tcproutes'),
        crd('UDPRoute', 'gateway.networking.k8s.io', 'udproutes'),
        crd('VerticalPodAutoscaler', 'autoscaling.k8s.io', 'verticalpodautoscalers'),
      ],
    } as unknown as ReturnType<typeof CRD.useList>);
    vi.spyOn(VPA, 'isEnabled').mockResolvedValue(true);
    const { result } = renderHook(() => useGetAllSources());

    await waitFor(() =>
      expect(findLeaf(result.current, 'autoscaling.k8s.io/VerticalPodAutoscaler')).toBeDefined()
    );
    const customResources = findGroup(result.current, 'customresource');
    const exampleGroup = findGroup(customResources.sources, 'crd-example.io');

    expect(exampleGroup.sources.map(source => source.id)).toEqual([
      'crd-example.io/Widget',
      'crd-example.io/Gadget',
      'crd-example.io/TCPRoute',
      'crd-example.io/UDPRoute',
    ]);
    expect(
      findLeaf(customResources.sources, 'crd-gateway.networking.k8s.io/Gateway')
    ).toBeUndefined();
    expect(
      findLeaf(customResources.sources, 'crd-gateway.networking.k8s.io/TCPRoute')
    ).toBeUndefined();
    expect(
      findLeaf(customResources.sources, 'crd-gateway.networking.k8s.io/UDPRoute')
    ).toBeUndefined();
    expect(
      findLeaf(customResources.sources, 'crd-autoscaling.k8s.io/VerticalPodAutoscaler')
    ).toBeUndefined();
  });

  it('keeps a VPA CRD source when built-in VPA is unavailable', () => {
    vi.spyOn(CRD, 'useList').mockReturnValue({
      items: [crd('VerticalPodAutoscaler', 'autoscaling.k8s.io', 'verticalpodautoscalers')],
    } as unknown as ReturnType<typeof CRD.useList>);

    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, 'crd-autoscaling.k8s.io/VerticalPodAutoscaler')).toBeDefined();
    expect(findGroup(result.current, 'customresource').isEnabledByDefault).toBe(false);
  });

  it('uses stable source identities for representative built-ins', () => {
    const { result } = renderHook(() => useGetAllSources());

    expect(findLeaf(result.current, 'ConfigMap')?.label).toBe(ConfigMap.apiName);
    expect(findLeaf(result.current, 'Pod')?.label).toBe(Pod.apiName);
  });
  it('adds the Devices group, listing only the clusters that serve DRA', () => {
    vi.mocked(useSelectedClusters).mockReturnValue(['cluster-a', 'cluster-b']);
    vi.mocked(useQuery).mockImplementation(
      ({ queryKey }) =>
        ({ data: queryKey[0] === 'clustersServing' ? ['cluster-b'] : [] } as ReturnType<
          typeof useQuery
        >)
    );
    const useList = vi.spyOn(ResourceClaim, 'useList').mockReturnValue([null] as any);

    const { result } = renderHook(() => useGetAllSources());
    const devices = findGroup(result.current, 'devices');
    renderHook(() => findLeaf(result.current, 'resource.k8s.io/ResourceClaim')!.useData());

    expect(result.current.map(source => source.id).slice(0, 3)).toEqual([
      'workloads',
      'storage',
      'devices',
    ]);
    expect(devices.isEnabledByDefault).toBe(false);
    expect(devices.sources.map(source => source.id)).toEqual([
      'resource.k8s.io/DeviceClass',
      'resource.k8s.io/ResourceClaim',
      'resource.k8s.io/ResourceClaimTemplate',
    ]);
    expect(useList).toHaveBeenCalledWith({ namespace: ['namespace-a'], clusters: ['cluster-b'] });
  });
});
