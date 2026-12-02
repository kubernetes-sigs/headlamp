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
import { getAppUrl } from '../../../../helpers/getAppUrl';
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import {
  establishDynamicOwnerSession,
  requiresDynamicOwnerSession,
} from '../../../../stateless/dynamicOwnerSession';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import {
  rememberClusterConnectionCapability,
  resolveClusterRequestKubeconfig,
} from '../../../preparedClusterConnection';
import { getClusterIdentityGeneration } from '../../../queryClient';
import { notifyTokenRefreshed } from '../../../queryClient';
import { usesDiscoveryServerContext } from '../../discoveryOrigin';
import { ApiError, getClusterProxyErrorCode } from './ApiError';
import { makeUrl } from './makeUrl';

// @deprecated BASE_HTTP_URL is deprecated for Electron apps with custom ports.
// It's evaluated at module load time, before window.headlampBackendPort is set.
// Use getAppUrl() directly instead for runtime port configuration.
export const BASE_HTTP_URL = getAppUrl();

function clusterFromRequest(url: string | URL): string | undefined {
  const pathname = url instanceof URL ? url.pathname : String(url).split(/[?#]/, 1)[0];
  const match = pathname.match(/(?:^|\/)clusters\/([^/]+)/);
  if (!match) return undefined;

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

/**
 * Simple wrapper around Fetch function
 * Sends a request to the backend
 *
 * @param url - URL path
 * @param init - options parameter for the Fetch function
 *
 * @returns fetch Response
 */
export async function backendFetch(url: string | URL, init: RequestInit = {}) {
  // Always include credentials
  init.credentials = 'include';
  init.headers = addBackstageAuthHeaders(init.headers);
  const fullUrl = makeUrl([getAppUrl(), url]);
  let response = await fetch(fullUrl, init);

  // Shared deployments reject a stateless request before contacting its
  // destination when no owner session exists, so one retry is safe.
  if (requiresDynamicOwnerSession(response) && (await establishDynamicOwnerSession())) {
    response = await fetch(fullUrl, init);
  }

  const { cluster } = init as RequestInit & { cluster?: string };
  const authChanged = response.headers.get('X-Headlamp-Auth-Changed');
  if (authChanged === 'all') {
    // A token shared by several clusters (OIDC token broadcast) was refreshed.
    notifyTokenRefreshed();
  } else if (authChanged === '1') {
    notifyTokenRefreshed(cluster ?? clusterFromRequest(url));
  }

  // The backend signals through this header that it wants a reload.
  // See plugins.go
  const headerVal = response.headers.get('X-Reload');
  if (headerVal && headerVal.indexOf('reload') !== -1) {
    window.location.reload();
  }

  if (!response.ok) {
    // Try to parse error message from response
    let maybeErrorMessage: string | undefined;
    try {
      if (typeof response.text === 'function') {
        const text = await response.text();
        try {
          const body = JSON.parse(text);
          if (typeof body === 'string') {
            maybeErrorMessage = body;
          } else if (body && typeof body === 'object') {
            const candidate = body.message || body.error_description || body.error;
            if (typeof candidate === 'string') {
              maybeErrorMessage = candidate;
            }
          }
        } catch {
          maybeErrorMessage = text.trim() || undefined;
        }
      } else if (typeof response.json === 'function') {
        const body = await response.json();
        if (typeof body === 'string') {
          maybeErrorMessage = body;
        } else if (body && typeof body === 'object') {
          const candidate = body.message || body.error_description || body.error;
          if (typeof candidate === 'string') {
            maybeErrorMessage = candidate;
          }
        }
      }
    } catch (e) {
      console.debug(
        `Failed to parse error response body for ${url} (status ${response.status}):`,
        e
      );
    }

    const error = new ApiError(maybeErrorMessage ?? 'Unreachable', {
      status: response.status,
    });
    const code = getClusterProxyErrorCode(response, cluster);
    if (code) {
      error.code = code;
    }
    throw error;
  }

  return response;
}

/**
 * A wrapper around Fetch function
 * Allows sending requests to a particular cluster
 *
 * @param url - URL path
 * @param init - same as second parameter of the Fetch function
 * @param init.cluster - name of the cluster
 *
 * @returns fetch Response
 */
export async function clusterFetch(url: string | URL, init: RequestInit & { cluster: string }) {
  init.headers = new Headers(init.headers);
  if (init.cluster) {
    for (const [name, value] of Object.entries(getHeadlampAPIHeaders())) {
      init.headers.set(name, value);
    }
  }

  // Set stateless kubeconfig if exists
  const kubeconfig = usesDiscoveryServerContext(init.cluster)
    ? null
    : await resolveClusterRequestKubeconfig(init.cluster);
  const identityGeneration = getClusterIdentityGeneration(init.cluster);
  if (kubeconfig !== null && identityGeneration === getClusterIdentityGeneration(init.cluster)) {
    const userID = getUserIdFromLocalStorage();
    init.headers.set('KUBECONFIG', kubeconfig);
    init.headers.set('X-HEADLAMP-USER-ID', userID);
  }

  const urlParts = init.cluster ? ['clusters', encodeURIComponent(init.cluster), url] : [url];

  try {
    const response = await backendFetch(makeUrl(urlParts), init);
    if (kubeconfig !== null && identityGeneration === getClusterIdentityGeneration(init.cluster)) {
      rememberClusterConnectionCapability(
        init.cluster,
        kubeconfig,
        response.headers.get('X-Headlamp-Connection-Capability')
      );
    }

    return response;
  } catch (e) {
    if (e instanceof ApiError) {
      e.cluster = init.cluster;
    }
    throw e;
  }
}
