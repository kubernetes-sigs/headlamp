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

import type { ConfigState } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import type { Cluster } from './cluster';

type ClusterConfigSource = 'unresolved' | 'stateless' | 'server' | 'fallback';

/**
 * Resolves the selected cluster config and the auth query key consumers use.
 *
 * @param cluster - Selected cluster name, or null when no cluster is selected.
 * @param config - Current configuration state.
 * @param allClusters - Merged cluster config used as the final fallback.
 * @returns The resolved config, its source, and a stable React Query key.
 */
export function getClusterAuthQueryState(
  cluster: string | null,
  config: ConfigState,
  allClusters: ConfigState['allClusters'] = config.allClusters
) {
  let clusterConfig: Cluster | undefined;
  let source: ClusterConfigSource = 'unresolved';
  const fallbackClusters = allClusters ?? config.allClusters;

  if (cluster) {
    if (config.statelessClusters?.[cluster]) {
      clusterConfig = config.statelessClusters[cluster];
      source = 'stateless';
    } else if (config.clusters?.[cluster]) {
      clusterConfig = config.clusters[cluster];
      source = 'server';
    } else if (fallbackClusters?.[cluster]) {
      clusterConfig = fallbackClusters[cluster];
      source = 'fallback';
    }
  }

  return {
    clusterConfig,
    source,
    queryKey: [
      'auth',
      cluster,
      source,
      clusterConfig?.auth_type ?? '',
      clusterConfig?.server ?? '',
    ] as const,
  };
}

/**
 * Whether the backend refuses a pasted token for the cluster. It marks the clusters by name, and
 * a same-named entry from another source shares their cookie, so the mark of any source counts.
 * auth_type cannot tell: it is 'oidc' for any auth provider, and it can be stale.
 *
 * @param config - Current configuration state.
 * @param cluster - Name of the cluster.
 */
export function isTokenLoginDisabled(config: ConfigState, cluster: string | null): boolean {
  if (!cluster || !config.disableTokenLogin) {
    return false;
  }

  return [config.clusters, config.allClusters, config.statelessClusters].some(
    source => source?.[cluster]?.meta_data?.tokenLoginDisabled === true
  );
}

/**
 * @returns Auth type of the cluster, or an empty string if the cluster is not found.
 * It could return 'oidc' or '' for example.
 *
 * @param cluster - Name of the cluster.
 */
export function getClusterAuthType(cluster: string): string {
  return getClusterConfig(cluster)?.auth_type || '';
}

/** Resolve the selected entry without treating missing config as a known empty auth type. */
export function getClusterConfig(cluster: string): Cluster | undefined {
  const config = store.getState().config;
  return getClusterAuthQueryState(cluster, config).clusterConfig;
}

/** Provider logout is limited to server-owned contexts, not user-scoped stateless contexts. */
export function canLogoutFromProvider(cluster: string): boolean {
  return (
    !store.getState().config?.statelessClusters?.[cluster] && getClusterAuthType(cluster) === 'oidc'
  );
}
