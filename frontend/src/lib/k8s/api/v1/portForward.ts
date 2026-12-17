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
import { findKubeconfigByClusterName } from '../../../../stateless/findKubeconfigByClusterName';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { clusterFetch } from '../v2/fetch';
import { JSON_HEADERS } from './constants';

export interface PortForward {
  id: string;
  pod: string;
  service: string;
  serviceNamespace: string;
  namespace: string;
  cluster: string;
  port: string;
  targetPort: string;
  status?: string;
  error?: string;
}

export interface PortForwardRequest {
  id: string;
  namespace: string;
  pod: string;
  service: string;
  serviceNamespace: string;
  targetPort: string;
  port?: string;
  address?: string;
}

/**
 * Parses a port-forward API response, rejecting non-OK JSON or text error responses.
 */
async function parsePortForwardResponse<T>(response: Response, fallbackError: string): Promise<T> {
  const contentType = response.headers.get('content-type');

  // Check if the response is JSON
  if (contentType && contentType.includes('application/json')) {
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data?.message || fallbackError);
    }
    return data as T;
  }

  // Handle text/plain or other response types because we can get error in text format
  const text = await response.text();
  if (!response.ok) {
    throw new Error(text || fallbackError);
  }

  // If successful but not JSON, try to parse it as JSON anyway
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('Invalid response format from server');
  }
}

/**
 * Starts a portforward with the given details.
 *
 * @param cluster - The cluster to portforward for.
 * @param namespace - The namespace to portforward for.
 * @param podname - The pod to portforward for.
 * @param containerPort - The container port to portforward for.
 * @param service - The service to portforward for.
 * @param serviceNamespace - The service namespace to portforward for.
 * @param port - The port to portforward for.
 * @param id - The id to portforward for.
 *
 * @returns The response from the API.
 * @throws {Error} if the request fails.
 */
export async function startPortForward(
  cluster: string,
  namespace: string,
  podname: string,
  containerPort: number | string,
  service: string,
  serviceNamespace: string,
  port?: string,
  address: string = '',
  id: string = ''
): Promise<PortForward> {
  const kubeconfig = await findKubeconfigByClusterName(cluster);
  const headers = new Headers(addBackstageAuthHeaders(JSON_HEADERS));

  // This means cluster is dynamically configured.
  if (kubeconfig !== null) {
    headers.set('X-HEADLAMP-USER-ID', getUserIdFromLocalStorage());
  }
  const trimmedPort = port?.trim();
  const normalizedPort =
    trimmedPort && /^[0-9]+$/.test(trimmedPort) ? String(Number(trimmedPort)) : port;

  const request: PortForwardRequest = {
    namespace,
    pod: podname,
    service,
    targetPort: containerPort.toString(),
    serviceNamespace,
    id: id,
    address,
    port: normalizedPort,
  };

  return clusterFetch('/portforward', {
    method: 'POST',
    headers: headers,
    body: JSON.stringify(request),
    cluster,
  }).then(response =>
    parsePortForwardResponse<PortForward>(response, 'Error starting port forward')
  );
}

// @todo: stopOrDelete true is confusing, rename this param to justStop?
/**
 * Stops or deletes a portforward with the specified details.
 *
 * @param cluster - The cluster to portforward for.
 * @param id - The id to portforward for.
 * @param stopOrDelete - Whether to stop or delete the portforward. True for stop, false for delete.
 *
 * @returns The response from the API.
 * @throws {Error} if the request fails.
 */
export async function stopOrDeletePortForward(
  cluster: string,
  id: string,
  stopOrDelete: boolean = true
): Promise<string> {
  const kubeconfig = await findKubeconfigByClusterName(cluster);
  const headers = new Headers(addBackstageAuthHeaders(JSON_HEADERS));

  // This means cluster is dynamically configured.
  if (kubeconfig !== null) {
    headers.set('X-HEADLAMP-USER-ID', getUserIdFromLocalStorage());
  }

  return clusterFetch(`/portforward`, {
    method: 'DELETE',
    headers: headers,
    body: JSON.stringify({
      id,
      stopOrDelete,
    }),
    cluster,
  }).then(async response => {
    const text = await response.text();
    if (!response.ok) {
      throw new Error(text || 'Error deleting port forward');
    }
    return text;
  });
}

/**
 * Lists the port forwards for the specified cluster.
 *
 * @param cluster - The cluster to list the port forwards.
 *
 * @returns the list of port forwards for the cluster.
 */
export async function listPortForward(cluster: string): Promise<PortForward[]> {
  const kubeconfig = await findKubeconfigByClusterName(cluster);
  const headers = new Headers(addBackstageAuthHeaders(JSON_HEADERS));

  // This means cluster is dynamically configured.
  if (kubeconfig !== null) {
    headers.set('X-HEADLAMP-USER-ID', getUserIdFromLocalStorage());
  }

  return clusterFetch(`/portforward/list`, {
    headers: headers,
    cluster,
  })
    .then(response =>
      parsePortForwardResponse<PortForward[] | null>(response, 'Error listing port forwards')
    )
    .then(data => (Array.isArray(data) ? data : []));
}
