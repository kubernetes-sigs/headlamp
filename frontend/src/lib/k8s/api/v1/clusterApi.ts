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
import type { ConfigState, setConfig } from '../../../../redux/configSlice';
import store from '../../../../redux/stores/store';
import { storeStatelessClusterKubeconfig } from '../../../../stateless';
import { deleteClusterKubeconfig } from '../../../../stateless/deleteClusterKubeconfig';
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { updateStatelessClusterKubeconfig } from '../../../../stateless/updateStatelessClusterKubeconfig';
import { getCluster, getSelectedClusters } from '../../../cluster';
import type { Cluster } from '../../cluster';
import { ApiError } from '../v2/ApiError';
import type { ClusterRequest } from './clusterRequests';
import { clusterRequest, post, request } from './clusterRequests';
import { JSON_HEADERS } from './constants';

/**
 * Test authentication for the given cluster.
 * Will throw an error if the user is not authenticated.
 */
export async function testAuth(cluster = '', namespace = 'default', timeout = 5 * 1000) {
  const spec = { namespace };
  const clusterName = cluster || getCluster();

  return post('/apis/authorization.k8s.io/v1/selfsubjectrulesreviews', { spec }, false, {
    timeout,
    cluster: clusterName,
  });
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

// A health check answers fast, so one that takes longer is reported as a timeout instead of
// holding back the next check for the default request timeout.
const HEALTH_CHECK_TIMEOUT_MS = 10_000;

const AUTH_ERROR_STATUSES = [401, 403];

/**
 * Checks cluster health
 * Will throw an error if the cluster is not healthy.
 *
 * A cluster that is down is reported as soon as it fails. Being unauthorized is only
 * reported once every other cluster has answered, so it cannot hide another cluster's outage.
 *
 * @param cluster - The cluster to check. By default, every selected cluster.
 * @param signal - Cancels the checks.
 */
export async function testClusterHealth(cluster?: string, signal?: AbortSignal): Promise<any[]> {
  const clusterNames = cluster ? [cluster] : getSelectedClusters();

  // Once a cluster is known to be down, the checks of the others are stopped too, so none
  // is still open when the next check starts.
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason);
  if (signal?.aborted) {
    abortFromCaller();
  } else {
    signal?.addEventListener('abort', abortFromCaller, { once: true });
  }

  const healthChecks = clusterNames.map(clusterName => {
    return clusterRequest('/healthz', {
      isJSON: false,
      cluster: clusterName,
      timeout: HEALTH_CHECK_TIMEOUT_MS,
      signal: controller.signal,
    }).catch(error => {
      if (controller.signal.aborted) {
        throw error;
      }
      throw new ApiError(`Cluster ${clusterName} is not healthy: ${error.message}`, {
        status: error?.status,
        cluster: clusterName,
      });
    });
  });

  return new Promise<any[]>((resolve, reject) => {
    const results: any[] = [];
    let authError: ApiError | undefined;
    let pending = healthChecks.length;

    const settleOne = () => {
      pending -= 1;
      if (pending === 0) {
        signal?.removeEventListener('abort', abortFromCaller);
        if (authError) {
          reject(authError);
        } else {
          resolve(results);
        }
      }
    };

    if (pending === 0) {
      signal?.removeEventListener('abort', abortFromCaller);
      resolve(results);
    }
    healthChecks.forEach((check, index) => {
      check.then(
        result => {
          results[index] = result;
          settleOne();
        },
        // A check cancelled with abort(null) rejects with null.
        (error: ApiError | null) => {
          if (error && AUTH_ERROR_STATUSES.includes(error.status ?? 0)) {
            authError ??= error;
          } else {
            reject(error);
            controller.abort();
          }
          settleOne();
        }
      );
    });
  });
}

export async function setCluster(clusterReq: ClusterRequest) {
  const kubeconfig = clusterReq.kubeconfig;
  const headers = addBackstageAuthHeaders(JSON_HEADERS);

  if (kubeconfig) {
    await storeStatelessClusterKubeconfig(kubeconfig);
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
 * Note: Currently, the use for the optional clusterID is only for the clusterID for non-dynamic clusters.
 * It is not needed or used for dynamic clusters.
 * @param cluster
 * @param source
 * @param clusterID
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
  let deleteURL;
  const removeFromKubeConfig = `${!!removeKubeConfig}`; // Convert boolean to string for URL parameter

  // If the clusterID exists and the originalName is provided, and removeKubeConfig is true,
  // the cluster is non dynamic and we need to construct the URL differently to ensure the correct parameters are passed.
  if (clusterID && originalName && removeKubeConfig) {
    // for non dynamic clusters, we need to use the original name as a query parameter to find the actual context in the kubeconfig
    // and remove it from the kubeconfig file.
    deleteURL = `/cluster/${cluster}?removeKubeConfig=${removeFromKubeConfig}&clusterID=${clusterID}&configPath=${kubeconfigOrigin}&originalName=${originalName}`;
  } else {
    // for other clusters we can use the standard delete URL.
    deleteURL = `/cluster/${cluster}`;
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
