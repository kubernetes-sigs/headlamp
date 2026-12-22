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
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { clusterFetch } from '../v2/fetch';
import { JSON_HEADERS } from './constants';

async function parseDrainResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let message = 'Something went wrong';
    try {
      const errorData = await response.json();
      if (errorData && typeof errorData === 'object') {
        const detail =
          (errorData as { message?: string; error?: string }).message ??
          (errorData as { message?: string; error?: string }).error;
        if (detail) {
          message = detail;
        }
      }
    } catch {
      // Keep the default error message when the error response is not valid JSON.
    }
    throw new Error(message);
  }

  return response.json() as Promise<T>;
}

/**
 * Drain a node
 *
 * @param cluster - The cluster to drain the node
 * @param nodeName - The node name to drain
 *
 * @returns {Promise<JSON>}
 * @throws {Error} if the request fails
 * @throws {Error} if the response is not ok
 *
 * This function is used to drain a node. It is used in the node detail page.
 * As draining a node is a long running process, we get the request received
 * message if the request is successful. And then we poll the drain node status endpoint
 * to get the status of the drain node process.
 */
export function drainNode(cluster: string, nodeName: string) {
  const headers = new Headers(addBackstageAuthHeaders(JSON_HEADERS));
  Object.entries(getHeadlampAPIHeaders()).forEach(([name, value]) => headers.set(name, value));

  return clusterFetch('/drain-node', {
    cluster,
    method: 'POST',
    headers: headers,
    body: JSON.stringify({
      cluster,
      nodeName,
    }),
  }).then(response => parseDrainResponse(response));
}

/**
 * Represents the current status of a node drain operation.
 */
interface DrainNodeStatus {
  /** Status of the drain operation (e.g., 'success' or an 'error: ...' message). */
  id: string;
  /** The name of the cluster where the node is being drained. */
  cluster: string;
}

/**
 * Get the status of the drain node process.
 *
 * It is used in the node detail page.
 * As draining a node is a long running process, we poll this endpoint to get
 * the status of the drain node process.
 *
 * @param cluster - The cluster to get the status of the drain node process for.
 * @param nodeName - The node name to get the status of the drain node process for.
 *
 * @returns A promise that resolves to the current status of the drain node process.
 * @throws {Error} if the request fails
 * @throws {Error} if the response is not ok
 */
export function drainNodeStatus(cluster: string, nodeName: string): Promise<DrainNodeStatus> {
  const headers = new Headers(addBackstageAuthHeaders(JSON_HEADERS));
  Object.entries(getHeadlampAPIHeaders()).forEach(([name, value]) => headers.set(name, value));
  return clusterFetch(`/drain-node-status?${new URLSearchParams({ nodeName })}`, {
    cluster,
    method: 'GET',
    headers: headers,
  }).then(response => parseDrainResponse<DrainNodeStatus>(response));
}
