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

import { addBackstageAuthHeaders } from '../../../../helpers/addBackstageAuthHeaders';
import { loadClusterSettings } from '../../../../helpers/clusterSettings';
import { ClusterTags, getClusterConfigIdentity } from '../../../../helpers/clusterTags';
import { isDebugVerbose } from '../../../../helpers/debugVerbose';
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { hasClusterPreOpenHooks } from '../../../../plugin/clusterPreOpen';
import { type ConfigState, setConfig, setStatelessConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { storeStatelessClusterKubeconfig } from '../../../../stateless';
import {
  deleteClusterKubeconfig,
  removeStatelessClusterKubeconfigRow,
} from '../../../../stateless/deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { updateStatelessClusterKubeconfig } from '../../../../stateless/updateStatelessClusterKubeconfig';
import { getCluster, getSelectedClusters } from '../../../cluster';
import {
  appendAcceptedStoredKubeconfig,
  assertPreparationRunForKubeconfig,
  captureClusterConnectionKubeconfig,
  completeClusterConnectionPreparation,
  hasActivePreparationForKubeconfig,
  markOrdinaryKubeconfigPending,
  releaseImportedClusterConnection,
  settleClusterConnectionKubeconfig,
  settleOrdinaryKubeconfigRow,
} from '../../../preparedClusterConnection';
import { queryClient } from '../../../queryClient';
import type { Cluster } from '../../cluster';
import { getClusterConfig } from '../../clusterAuthType';
import { ApiError } from '../v2/ApiError';
import type { ClusterRequest } from './clusterRequests';
import { clusterRequest, post, request } from './clusterRequests';
import { JSON_HEADERS } from './constants';

/**
 * Test authentication using Kubernetes' effective identity for OIDC-labelled clusters.
 * Exact anonymous identity rejects with 401; HTTP 401/403 retain caller login handling,
 * including for restricted authenticated users denied SelfSubjectReview.
 * Only 404 falls back to the legacy SSRR check, which can still succeed anonymously.
 * Known non-OIDC clusters retain SSRR. Probes never clear credentials.
 */
export async function testAuth(cluster = '', namespace = 'default', timeout = 5 * 1000) {
  const clusterName = cluster || getCluster() || '';
  const clusterConfig = clusterName ? getClusterConfig(clusterName) : undefined;
  if (!clusterConfig) {
    throw new ApiError('Cluster configuration unavailable', { status: 503 });
  }

  if (clusterConfig.auth_type === 'oidc') {
    let review;
    try {
      review = await post(
        '/apis/authentication.k8s.io/v1/selfsubjectreviews',
        { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' },
        false,
        { timeout, cluster: clusterName }
      );
    } catch (error) {
      if ((error as ApiError).status !== 404) {
        throw error;
      }
    }

    if (review !== undefined) {
      const username = review?.status?.userInfo?.username;
      if (typeof username !== 'string' || !username.trim()) {
        throw new ApiError('Invalid SelfSubjectReview identity', {
          status: 502,
          cluster: clusterName,
        });
      }
      if (username === 'system:anonymous') {
        throw new ApiError('not authenticated', { status: 401, cluster: clusterName });
      }
      return review;
    }
  }

  return post(
    '/apis/authorization.k8s.io/v1/selfsubjectrulesreviews',
    { spec: { namespace } },
    false,
    {
      timeout,
      cluster: clusterName,
    }
  );
}

/**
 * User info returned from SelfSubjectReview or derived from cluster config
 */
export interface ClusterUserInfo {
  /** Username of the authenticated user */
  username?: string;
  /** UID of the authenticated user */
  uid?: string;
  /** Groups the user belongs to */
  groups?: string[];
  /** Extra info about the user */
  extra?: Record<string, string[]>;
}

/**
 * Get user info for the given cluster using SelfSubjectReview API.
 * Falls back to returning cluster name if the API is not available.
 * Returns { username: 'unknown' } if no cluster is resolved.
 *
 * @param cluster - The name of the cluster (optional).
 * @returns Promise resolving to user info
 */
export async function getClusterUserInfo(cluster = ''): Promise<ClusterUserInfo> {
  const clusterName = cluster || getCluster() || '';

  if (!clusterName) {
    return { username: 'unknown' };
  }

  try {
    const res = await clusterRequest('/me', {
      timeout: 5 * 1000,
      cluster: clusterName,
    });
    if (res && res.username) {
      return {
        username: res.username,
        groups: res.groups,
      };
    }
  } catch (error) {
    if (isDebugVerbose('k8s/api/v1/clusterApi@getClusterUserInfo')) {
      console.debug('Failed to get user info from /me for cluster', clusterName, error);
    }
  }

  try {
    // Try SelfSubjectReview API (available in K8s 1.28+)
    const response = await post(
      '/apis/authentication.k8s.io/v1/selfsubjectreviews',
      {
        apiVersion: 'authentication.k8s.io/v1',
        kind: 'SelfSubjectReview',
      },
      false,
      {
        timeout: 5 * 1000,
        cluster: clusterName,
      }
    );

    if (response?.status?.userInfo) {
      return response.status.userInfo;
    }

    // Fallback: return cluster name as username
    return { username: clusterName };
  } catch (error) {
    // If SelfSubjectReview is not available, return cluster name
    if (isDebugVerbose('k8s/api/v1/clusterApi@getClusterUserInfo')) {
      console.debug('SelfSubjectReview not available for cluster', clusterName, error);
    }
    return { username: clusterName };
  }
}

/**
 * Checks cluster health
 * Will throw an error if the cluster is not healthy.
 */
export async function testClusterHealth(cluster?: string) {
  const clusterNames = cluster ? [cluster] : getSelectedClusters();

  const healthChecks = clusterNames.map(clusterName => {
    return clusterRequest('/healthz', { isJSON: false, cluster: clusterName }).catch(error => {
      throw new Error(`Cluster ${clusterName} is not healthy: ${error.message}`);
    });
  });

  return Promise.all(healthChecks);
}

export interface ClusterPreview {
  applicable: boolean;
  allowed: boolean;
  reason?: string;
}

/** Check a proposed import before it is saved. The server checks policy again on use. */
export function previewCluster(kubeconfig: string): Promise<ClusterPreview> {
  return request(
    '/cluster/preview',
    {
      method: 'POST',
      body: JSON.stringify({ kubeconfig }),
      headers: { ...addBackstageAuthHeaders(JSON_HEADERS), ...getHeadlampAPIHeaders() },
      retryWithOwnerSession: true,
    },
    false,
    false
  );
}

export async function setCluster(clusterReq: ClusterRequest) {
  const kubeconfig = clusterReq.kubeconfig;
  const headers = addBackstageAuthHeaders(JSON_HEADERS);

  if (kubeconfig) {
    const runId = clusterReq.preparationRunId;
    if (runId !== undefined) assertPreparationRunForKubeconfig(kubeconfig, runId);
    const storeFirst = runId === undefined && !hasActivePreparationForKubeconfig(kubeconfig);
    const restore = storeFirst ? captureClusterConnectionKubeconfig(kubeconfig) : undefined;
    let storedId: number | undefined;
    const storeDocument = () =>
      runId === undefined
        ? storeStatelessClusterKubeconfig(kubeconfig, undefined, false, undefined, false)
        : storeStatelessClusterKubeconfig(kubeconfig, undefined, true, runId);
    if (storeFirst) {
      storedId = await storeDocument();
      if (storedId !== undefined) markOrdinaryKubeconfigPending(storedId, kubeconfig);
      restore?.mark();
    }
    // Explicit user import can replace credentials even when public config is unchanged.
    if (storeFirst) queryClient.resetQueries({ queryKey: ['auth'] });
    let parsed;
    try {
      parsed = await request(
        '/parseKubeConfig',
        {
          method: 'POST',
          body: JSON.stringify({ kubeconfigs: [kubeconfig] }),
          headers: {
            ...headers,
            ...getHeadlampAPIHeaders(),
          },
        },
        false,
        false
      );
    } catch (error) {
      if (runId !== undefined) assertPreparationRunForKubeconfig(kubeconfig, runId);
      if (storedId !== undefined) {
        try {
          if (await removeStatelessClusterKubeconfigRow(storedId, kubeconfig)) restore?.rollback();
          settleOrdinaryKubeconfigRow(storedId, kubeconfig);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'Kubeconfig import failed and could not be rolled back'
          );
        }
      }
      throw error;
    }
    if (runId !== undefined) assertPreparationRunForKubeconfig(kubeconfig, runId);
    if (storedId !== undefined) settleOrdinaryKubeconfigRow(storedId, kubeconfig);
    if (!storeFirst) {
      await storeDocument();
      queryClient.resetQueries({ queryKey: ['auth'] });
    }
    if (Array.isArray(parsed?.clusters)) {
      const publishable: Cluster[] = [];
      for (const cluster of parsed.clusters) {
        if (restore && !restore.isCurrent(cluster.name)) continue;
        if (
          runId === undefined &&
          storedId !== undefined &&
          (await findKubeconfigByClusterName(cluster.name)) !== kubeconfig
        )
          continue;
        if (restore) settleClusterConnectionKubeconfig(kubeconfig, cluster.name);
        publishable.push(cluster);
      }
      if (publishable.length && runId === undefined && !hasClusterPreOpenHooks()) {
        const current = store.getState().config;
        const loaded = current.statelessConfigLoaded ?? current.statelessClusters !== null;
        if (loaded && current.statelessClusters !== null) {
          const statelessClusters = { ...current.statelessClusters };
          for (const cluster of publishable) {
            statelessClusters[cluster.name] = cluster;
            appendAcceptedStoredKubeconfig(
              current.statelessConfigRevision ?? 0,
              cluster.name,
              kubeconfig
            );
          }
          store.dispatch(setStatelessConfig({ statelessClusters }));
        }
      }
      for (const cluster of publishable) {
        if (!hasClusterPreOpenHooks()) {
          completeClusterConnectionPreparation(cluster.name, { stored: true, kubeconfig });
        } else if (runId === undefined) {
          releaseImportedClusterConnection(cluster.name);
        }
      }
    }
    return parsed;
  }

  return request(
    '/cluster',
    {
      method: 'POST',
      body: JSON.stringify(clusterReq),
      headers: {
        ...headers,
        ...getHeadlampAPIHeaders(),
      },
    },
    false,
    false
  );
}

/**
 * deleteCluster sends call to backend remove a cluster from the config.
 *
 * @param cluster The displayed cluster name.
 * @param removeKubeConfig Whether to remove an administrator kubeconfig entry.
 * @param clusterID The selected connection's stable ID.
 * @param kubeconfigOrigin The selected connection's kubeconfig path.
 * @param originalName The selected connection's original kubeconfig context name.
 */
export async function deleteCluster(
  /** The name of the cluster to delete */
  cluster: string,
  /** Whether to remove the kubeconfig file associated with the cluster */
  removeKubeConfig?: boolean,
  /** The ID for a cluster, composed of the kubeconfig path and cluster name */
  clusterID?: string,
  // /** The origin of the cluster, e.g., kubeconfig path */
  kubeconfigOrigin?: string,
  // /** The original name of the cluster, used for kubeconfig clusters */
  originalName?: string
): Promise<{ clusters: ConfigState['clusters'] }> {
  let deleteURL = `/cluster/${encodeURIComponent(cluster)}`;
  const query = [];
  if (removeKubeConfig) {
    query.push('removeKubeConfig=true');
  }
  if (clusterID) {
    query.push(`clusterID=${encodeURIComponent(clusterID)}`);
  }
  if (kubeconfigOrigin) {
    query.push(`configPath=${encodeURIComponent(kubeconfigOrigin)}`);
  }
  if (originalName) {
    query.push(`originalName=${encodeURIComponent(originalName)}`);
  }
  if (query.length) {
    deleteURL += `?${query.join('&')}`;
  }

  if (cluster) {
    const kubeconfig = await findKubeconfigByClusterName(cluster, clusterID);
    if (kubeconfig !== null) {
      await deleteClusterKubeconfig(cluster, clusterID);
      window.location.reload();
      return { clusters: {} };
    }
  }

  const headers = addBackstageAuthHeaders(JSON_HEADERS);
  return request(
    deleteURL,
    { method: 'DELETE', headers: { ...headers, ...getHeadlampAPIHeaders() } },
    false,
    false
  );
}

/**
 * getClusterDefaultNamespace gives the default namespace for the given cluster.
 *
 * If the checkSettings parameter is true (default), it will check the cluster settings first.
 * Otherwise it will just check the cluster config. This means that if one needs the default
 * namespace that may come from the kubeconfig, call this function with the checkSettings parameter as false.
 *
 * @param cluster The cluster name.
 * @param checkSettings Whether to check the settings for the default namespace (otherwise it just checks the cluster config). Defaults to true.
 *
 * @returns The default namespace for the given cluster.
 */
export function getClusterDefaultNamespace(cluster: string, checkSettings?: boolean): string {
  const includeSettings = checkSettings ?? true;
  let defaultNamespace = '';

  if (!!cluster) {
    if (includeSettings) {
      const clusterSettings = loadClusterSettings(cluster);
      defaultNamespace = clusterSettings?.defaultNamespace || '';
    }

    if (!defaultNamespace) {
      const state = store.getState();
      const clusterDefaultNs: string =
        state.config?.clusters?.[cluster]?.meta_data?.namespace || '';
      defaultNamespace = clusterDefaultNs;
    }
  }

  return defaultNamespace;
}

/**
 * renameCluster sends call to backend to update a field in kubeconfig which
 * is the custom name of the cluster used by the user.
 *
 * Note: Currently, the use for the optional clusterID is only for the clusterID for non-dynamic clusters.
 * It is not needed or used for dynamic clusters.
 * @param cluster - The name of the cluster to rename.
 * @param newClusterName - The new name for the cluster.
 * @param source - The source of the cluster, either 'kubeconfig' or 'dynamic_cluster'.
 * @param clusterID - The ID for a cluster, composed of the kubeconfig path and cluster name.
 * @returns The updated cluster config: parsed locally for a stateless
 *   cluster, or the backend's config response otherwise.
 */
export async function renameCluster(
  /** The name of the cluster to rename */
  cluster: string,
  /** The new name for the cluster */
  newClusterName: string,
  /** The source of the cluster, either 'kubeconfig' or 'dynamic_cluster' */
  source: string,
  /** The ID for a cluster, composed of the kubeconfig path and cluster name */
  clusterID?: string
) {
  let kubeconfig;
  let renameURL = `/cluster/${cluster}`;

  if (cluster) {
    kubeconfig = await findKubeconfigByClusterName(cluster, clusterID);

    renameURL = `/cluster/${cluster}`;

    if (kubeconfig !== null) {
      await updateStatelessClusterKubeconfig(kubeconfig, newClusterName, cluster);
      let updatedKubeconfig = await findKubeconfigByClusterName(newClusterName, clusterID);
      if (updatedKubeconfig === null) {
        updatedKubeconfig = await findKubeconfigByClusterName(cluster, clusterID);
      }

      if (updatedKubeconfig === null) {
        throw new Error('Renamed stateless cluster was not found in local storage');
      }

      return parseKubeConfig({ kubeconfig: updatedKubeconfig });
    }
  }

  const headers = addBackstageAuthHeaders(JSON_HEADERS);

  return request(
    renameURL,
    {
      method: 'PUT',
      headers: {
        ...headers,
        ...getHeadlampAPIHeaders(),
      },
      body: JSON.stringify({ newClusterName, source, stateless: false }),
    },
    false,
    false
  );
}

/** Saves Headlamp tags and returns the name-keyed config shape used by Redux. */
export async function updateClusterTags(
  cluster: string,
  tags: ClusterTags,
  clusterID?: string,
  server?: string,
  authType?: string
) {
  const submittedIdentities = getClusterConfigIdentity(store.getState().config.clusters);
  const config: Omit<Parameters<typeof setConfig>[0], 'clusters'> & { clusters: Cluster[] } =
    await request(
      `/cluster/${encodeURIComponent(cluster)}/tags`,
      {
        method: 'PUT',
        headers: { ...addBackstageAuthHeaders(JSON_HEADERS), ...getHeadlampAPIHeaders() },
        body: JSON.stringify({ tags, clusterID, server, authType }),
      },
      false,
      false
    );
  const currentClusters = store.getState().config.clusters;
  if (getClusterConfigIdentity(currentClusters) !== submittedIdentities) {
    throw new Error('Cluster configuration changed while saving cluster tags');
  }
  const clusters: NonNullable<ConfigState['clusters']> = Object.fromEntries(
    config.clusters.map(entry => {
      const name: string = entry.meta_data?.extensions?.headlamp_info?.customName || entry.name;
      const useToken = currentClusters?.[name]?.useToken;
      return [name, { ...entry, name, ...(useToken !== undefined ? { useToken } : {}) }];
    })
  );
  return { ...config, clusters };
}

/**
 * parseKubeConfig sends a kubeconfig to the backend to parse and returns
 * the resulting clusters.
 * @param clusterReq - The cluster request object.
 */
export async function parseKubeConfig(clusterReq: ClusterRequest) {
  const kubeconfig = clusterReq.kubeconfig;
  const headers = addBackstageAuthHeaders(JSON_HEADERS);

  if (kubeconfig) {
    return request(
      '/parseKubeConfig',
      {
        method: 'POST',
        body: JSON.stringify({ kubeconfigs: [kubeconfig] }),
        headers: {
          ...headers,
          ...getHeadlampAPIHeaders(),
        },
      },
      false,
      false
    );
  }

  return null;
}
