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
import { useMemo } from 'react';
import { useSelectedClusters } from '.';
import { request } from './api/v1/clusterRequests';
import CompositePodGroup from './compositePodGroup';
import type { KubeObject, KubeObjectClass } from './KubeObject';
import PodGroup from './podGroup';
import SchedulingWorkload from './schedulingWorkload';

/** The selected clusters that serve a resource, keyed by the group version each serves. */
export type ClustersByVersion = Record<string, string[]>;

const NO_VERSIONS: ClustersByVersion = {};
const NO_ITEMS: KubeObject[] = [];

/**
 * The newest of a class's declared versions that a cluster serves the resource under.
 *
 * Each version's discovery document is asked directly, because discovery only reports the
 * preferred version of a group and scheduling.k8s.io also serves v1.
 * @param cluster - The cluster to check.
 * @param resourceClass - The class whose declared versions are tried, newest first.
 * @returns The version, or undefined when the cluster serves none of them.
 */
async function getServedVersion(
  cluster: string,
  resourceClass: KubeObjectClass
): Promise<string | undefined> {
  const { apiVersion, apiName } = resourceClass;
  for (const version of Array.isArray(apiVersion) ? apiVersion : [apiVersion]) {
    try {
      const response = await request(`/apis/${version}`, { cluster });
      if (response?.resources?.some((resource: { name?: string }) => resource.name === apiName)) {
        return version;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * The selected clusters that serve a resource, grouped by the version each serves it under.
 * @param resourceClass - The class whose declared versions are probed.
 * @returns The serving clusters per version, empty while none is known.
 */
function useClustersByVersion(resourceClass: KubeObjectClass): ClustersByVersion {
  const selectedClusters = useSelectedClusters();

  const { data: clustersByVersion = NO_VERSIONS } = useQuery({
    queryKey: ['servedSchedulingVersions', resourceClass.apiName, ...selectedClusters],
    queryFn: async () => {
      const versions = await Promise.all(
        selectedClusters.map(cluster => getServedVersion(cluster, resourceClass))
      );
      const byVersion: ClustersByVersion = {};
      selectedClusters.forEach((cluster, index) => {
        const version = versions[index];
        if (version) {
          (byVersion[version] ??= []).push(cluster);
        }
      });
      return byVersion;
    },
    enabled: selectedClusters.length > 0,
  });

  return clustersByVersion;
}

/**
 * The selected clusters that serve PodGroup, per version.
 *
 * The APIs are alpha and only served when the GenericWorkload feature gate is enabled,
 * and clusters on different releases serve different versions of them.
 * @returns The serving clusters per version, empty while none is known.
 */
export function usePodGroupClustersByVersion(): ClustersByVersion {
  return useClustersByVersion(PodGroup);
}

/**
 * The selected clusters that serve the scheduling Workload, per version.
 * @returns The serving clusters per version, empty while none is known.
 */
export function useSchedulingWorkloadClustersByVersion(): ClustersByVersion {
  return useClustersByVersion(SchedulingWorkload);
}

/**
 * The selected clusters that serve CompositePodGroup, per version.
 *
 * It needs the CompositePodGroup feature gate on top of the ones the flat scheduling
 * APIs need, so a cluster that serves Workload and PodGroup may still not serve it.
 * @returns The serving clusters per version, empty while none is known.
 */
export function useCompositePodGroupClustersByVersion(): ClustersByVersion {
  return useClustersByVersion(CompositePodGroup);
}

/**
 * The selected clusters that serve the workload aware scheduling APIs, in any version.
 * @returns The clusters known to serve the APIs, empty while none is.
 */
export function useSchedulingApiClusters(): string[] {
  const clustersByVersion = usePodGroupClustersByVersion();
  return useMemo(() => Object.values(clustersByVersion).flat(), [clustersByVersion]);
}

/**
 * The selected clusters that serve CompositePodGroup, in any version.
 * @returns The clusters known to serve CompositePodGroup, empty while none is.
 */
export function useCompositePodGroupClusters(): string[] {
  const clustersByVersion = useCompositePodGroupClustersByVersion();
  return useMemo(() => Object.values(clustersByVersion).flat(), [clustersByVersion]);
}

/**
 * Whether any selected cluster serves the workload aware scheduling APIs.
 * @returns true once a selected cluster is known to serve the APIs.
 */
export function useSchedulingApisEnabled(): boolean {
  return useSchedulingApiClusters().length > 0;
}

const servedClasses = new Map<string, KubeObjectClass>();

/**
 * The class narrowed to the declared versions that some cluster serves it under.
 *
 * A list probes the declared versions of the class on each of its clusters by reading
 * their collections. The served versions are already known here, so only those are left
 * to probe, and none at all when every cluster serves the same one.
 * @param resourceClass - The class to narrow.
 * @param servedVersions - The versions the clusters serve the resource under.
 * @returns The class itself when every declared version is served, otherwise a subclass
 * that declares only the served ones, the same one on every call.
 */
function withServedVersions(
  resourceClass: KubeObjectClass,
  servedVersions: string[]
): KubeObjectClass {
  const { apiVersion } = resourceClass;
  const declared = Array.isArray(apiVersion) ? apiVersion : [apiVersion];
  const served = declared.filter(version => servedVersions.includes(version));
  if (served.length === 0 || served.length === declared.length) {
    return resourceClass;
  }

  const key = `${resourceClass.kind}:${served.join(',')}`;
  let narrowed = servedClasses.get(key);
  if (!narrowed) {
    narrowed = class extends (resourceClass as any) {
      static apiVersion = served.length === 1 ? served[0] : served;
      // The endpoint is cached on the class, and statics are inherited, so the cache of
      // the declared class has to be shadowed for this one to build its own.
      static _internalApiEndpoint = undefined;
    } as unknown as KubeObjectClass;
    servedClasses.set(key, narrowed);
  }
  return narrowed;
}

/**
 * Lists a resource from the clusters that serve it.
 *
 * The list resolves the version of each cluster on its own, so clusters on different
 * versions can be listed together.
 * @param resourceClass - The class to list.
 * @param clustersByVersion - The clusters to list from, per version they serve.
 * @param namespace - The namespaces to list from.
 * @returns The items of every cluster, or null while any of them is still loading.
 */
export function useListPerVersion(
  resourceClass: KubeObjectClass,
  clustersByVersion: ClustersByVersion,
  namespace?: string[]
): KubeObject[] | null {
  const listedClass = withServedVersions(resourceClass, Object.keys(clustersByVersion));
  const clusters = useMemo(() => Object.values(clustersByVersion).flat(), [clustersByVersion]);
  const { items, isLoading } = listedClass.useList({ namespace, clusters });
  if (clusters.length === 0) {
    return NO_ITEMS;
  }
  return isLoading ? null : items;
}
