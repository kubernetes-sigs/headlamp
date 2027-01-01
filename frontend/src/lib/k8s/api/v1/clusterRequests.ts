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

// @todo: Params is a confusing name for options, because params are also query params.

import type { OpPatch } from 'json-patch';
import { addBackstageAuthHeaders } from '../../../../helpers/addBackstageAuthHeaders';
import { isDebugVerbose } from '../../../../helpers/debugVerbose';
import { getAppUrl } from '../../../../helpers/getAppUrl';
import { getHeadlampAPIHeaders } from '../../../../helpers/getHeadlampAPIHeaders';
import { isBackstage } from '../../../../helpers/isBackstage';
import {
  establishDynamicOwnerSession,
  requiresDynamicOwnerSession,
} from '../../../../stateless/dynamicOwnerSession';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { logout } from '../../../auth';
import { getCluster } from '../../../cluster';
import {
  rememberClusterConnectionCapability,
  resolveClusterRequestKubeconfig,
} from '../../../preparedClusterConnection';
import { getClusterIdentityGeneration } from '../../../queryClient';
import { notifyTokenRefreshed } from '../../../queryClient';
import { usesDiscoveryServerContext } from '../../discoveryOrigin';
import type { KubeObjectInterface } from '../../KubeObject';
import { type ApiError, getClusterProxyErrorCode } from '../v2/ApiError';
import { CLUSTERS_PREFIX, DEFAULT_TIMEOUT, JSON_HEADERS } from './constants';
import { asQuery, combinePath } from './formatUrl';
import type { QueryParameters } from './queryParameters';

export { getClusterAuthType } from '../../clusterAuthType';

/**
 * Options for the request.
 */
export interface RequestParams extends RequestInit {
  /** Number of milliseconds to wait for a response. */
  timeout?: number;
  /** Is the request expected to receive JSON data? */
  isJSON?: boolean;
  /** Cluster context name. */
  cluster?: string | null;
  /** Whether to automatically log out the user if there is an authentication error. */
  autoLogoutOnAuthError?: boolean;
}

export interface ClusterRequest {
  /** The name of the cluster (has to be unique, or it will override an existing cluster) */
  name?: string;
  /** The cluster URL */
  server?: string;
  /** Whether the server's certificate should not be checked for validity */
  insecureTLSVerify?: boolean;
  /** The certificate authority data */
  certificateAuthorityData?: string;
  /** KubeConfig (base64 encoded)*/
  kubeconfig?: string;
  /** The active pre-open run publishing this document, when called from a hook. */
  preparationRunId?: number;
}

/**
 * The options for `clusterRequest`.
 */
export interface ClusterRequestParams extends RequestParams {
  cluster?: string | null;
  autoLogoutOnAuthError?: boolean;
}

/**
 * Sends a request to the backend. If the useCluster parameter is true (which it is, by default), it will be
 * treated as a request to the Kubernetes server of the currently defined (in the URL) cluster.
 *
 * @param path - The path to the API endpoint.
 * @param params - Optional parameters for the request.
 * @param autoLogoutOnAuthError - Whether to automatically log out the user if there is an authentication error.
 * @param useCluster - Whether to use the current cluster for the request.
 * @param queryParams - Optional query parameters for the request.
 *
 * @returns A Promise that resolves to the JSON response from the API server.
 * @throws An ApiError if the response status is not ok.
 */
export async function request(
  path: string,
  params: RequestParams = {},
  autoLogoutOnAuthError: boolean = true,
  useCluster: boolean = true,
  queryParams?: QueryParameters
): Promise<any> {
  // @todo: This is a temporary way of getting the current cluster. We should improve it later.
  const cluster = (useCluster && getCluster()) || '';

  if (isDebugVerbose('k8s/apiProxy@request')) {
    console.debug('k8s/apiProxy@request', {
      path,
      params,
      useCluster,
      queryParams,
    });
  }

  return clusterRequest(path, { cluster, autoLogoutOnAuthError, ...params }, queryParams);
}

/**
 * Whether a rejected request was aborted, read off the thrown value rather than an Error.
 */
function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
  );
}

function trackRawResponseBody(response: Response, disconnectCaller: () => void): Response {
  if (!response.body) {
    disconnectCaller();
    return response;
  }

  const reader = response.body.getReader();
  let disconnected = false;
  const disconnect = () => {
    if (disconnected) {
      return;
    }
    disconnected = true;
    disconnectCaller();
  };
  const body = new ReadableStream({
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          disconnect();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch (err) {
        disconnect();
        streamController.error(err);
      }
    },
    async cancel(reason) {
      disconnect();
      await reader.cancel(reason);
    },
  });
  const trackedResponse = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });

  Object.defineProperties(trackedResponse, {
    redirected: { get: () => response.redirected },
    type: { get: () => response.type },
    url: { get: () => response.url },
  });

  return trackedResponse;
}

/**
 * Sends a request to the backend. If the cluster is required in the params parameter, it will
 * be used as a request to the respective Kubernetes server.
 *
 * @param path - The path to the API endpoint.
 * @param params - Optional parameters for the request.
 * @param queryParams - Optional query parameters for the k8s request.
 *
 * @returns A Promise that resolves to the JSON response from the API server.
 * @throws An ApiError if the response status is not ok.
 */
export async function clusterRequest(
  path: string,
  params: ClusterRequestParams = {},
  queryParams?: QueryParameters
): Promise<any> {
  interface RequestHeaders {
    Authorization?: string;
    cluster?: string;
    autoLogoutOnAuthError?: boolean;
    [otherHeader: string]: any;
  }

  const {
    timeout = DEFAULT_TIMEOUT,
    cluster: paramsCluster,
    autoLogoutOnAuthError = true,
    isJSON = true,
    ...otherParams
  } = params;

  const userID = getUserIdFromLocalStorage();
  const headers: RequestHeaders = {};
  new Headers(otherParams.headers).forEach((value, key) => {
    headers[key] = value;
  });
  Object.entries(getHeadlampAPIHeaders()).forEach(([name, value]) => {
    headers[name.toLowerCase()] = value;
  });
  const opts = { ...otherParams, headers };
  const cluster = paramsCluster || '';

  let fullPath = path;
  let statelessRequest = false;
  let statelessKubeconfig: string | null = null;
  if (cluster) {
    const kubeconfig = usesDiscoveryServerContext(cluster)
      ? null
      : await resolveClusterRequestKubeconfig(cluster);
    if (kubeconfig !== null) {
      statelessKubeconfig = kubeconfig;
      opts.headers['KUBECONFIG'] = kubeconfig;
      opts.headers['X-HEADLAMP-USER-ID'] = userID;
      statelessRequest = true;
    }

    fullPath = combinePath(`/${CLUSTERS_PREFIX}/${encodeURIComponent(cluster)}`, path);
  }

  const controller = new AbortController();
  let timedOut = false;
  const id = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);

  // The caller's signal is chained onto the timeout's rather than replacing it, so both
  // can cancel the request and the two remain distinguishable afterwards.
  const callerSignal = otherParams.signal;
  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) {
    abortFromCaller();
  } else {
    callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
  }

  const disconnectCaller = () => {
    callerSignal?.removeEventListener('abort', abortFromCaller);
  };
  const finishRequest = (keepCallerConnected = false) => {
    clearTimeout(id);
    if (!keepCallerConnected) {
      disconnectCaller();
    }
  };

  let url = combinePath(getAppUrl(), fullPath);
  url += asQuery(queryParams);
  const requestData = {
    credentials: 'include' as RequestCredentials,
    ...opts,
    signal: controller.signal,
  };
  if (isBackstage()) {
    requestData.headers = addBackstageAuthHeaders(requestData.headers);
  }
  let response: Response | undefined;
  let requestIdentityGeneration = cluster ? getClusterIdentityGeneration(cluster) : '';
  let caughtError: unknown;
  let requestError: Error | undefined;

  try {
    response = await fetch(url, requestData);

    // Shared deployments reject a stateless request before contacting its
    // destination when no owner session exists, so one retry is safe.
    if (
      statelessRequest &&
      requiresDynamicOwnerSession(response) &&
      (await establishDynamicOwnerSession())
    ) {
      requestIdentityGeneration = cluster ? getClusterIdentityGeneration(cluster) : '';
      response = await fetch(url, requestData);
    }
  } catch (err) {
    caughtError = err;
    requestError = err instanceof Error ? err : new Error(String(err));
  }

  // The request never reached the point of producing a response, so there is no body to
  // read an error message from. Reject with what actually went wrong instead of standing
  // in a placeholder Response, whose empty body would only fail to parse later on. The
  // message reaches the UI, so the url stays in the log rather than in the message.
  if (!response) {
    finishRequest();

    // A caller cancelling through its own signal asked for this, so it is reported as the
    // abort it is rather than as a failure of the request.
    if (!timedOut && callerSignal?.aborted && controller.signal.reason === callerSignal.reason) {
      return Promise.reject(caughtError ?? callerSignal.reason);
    }

    const aborted = timedOut || isAbortError(caughtError);
    const message = aborted
      ? `Request timed-out after ${timeout}ms`
      : `Network error: ${requestError?.message ?? 'unreachable'}`;

    console.error(message, 'at url:', url, { err: requestError });

    const error = new Error(message) as ApiError;
    error.status = aborted ? 408 : 502;

    return Promise.reject(error);
  }

  if (cluster && response.headers.get('X-Headlamp-Auth-Changed') === '1') {
    notifyTokenRefreshed(cluster);
  }
  if (
    cluster &&
    statelessKubeconfig !== null &&
    requestIdentityGeneration === getClusterIdentityGeneration(cluster)
  ) {
    rememberClusterConnectionCapability(
      cluster,
      statelessKubeconfig,
      response.headers.get('X-Headlamp-Connection-Capability')
    );
  }

  // The backend signals through this header that it wants a reload.
  // See plugins.go
  const headerVal = response.headers.get('X-Reload');
  if (headerVal && headerVal.indexOf('reload') !== -1) {
    window.location.reload();
  }

  if (!response.ok) {
    const { status, statusText } = response;
    if (autoLogoutOnAuthError && status === 401 && opts.headers.authorization && cluster) {
      console.error('Logging out due to auth error', {
        status,
        statusText,
        path,
      });
      logout(cluster, true).catch(err => {
        console.error('Auto-logout failed after auth error:', err);
      });
    }

    let message = statusText;
    try {
      if (isJSON) {
        const json = await response.json();
        message += ` - ${json.message}`;
      } else {
        // When not expecting JSON, still try to get error details from body
        const text = await response.text();
        if (text) {
          try {
            // Try to parse as JSON in case backend returns JSON error
            const json = JSON.parse(text);
            message += ` - ${json.message || text}`;
          } catch {
            // Not JSON, use as plain text
            message += ` - ${text}`;
          }
        }
      }
    } catch (err) {
      // Log only non-sensitive metadata. requestData can carry the full
      // kubeconfig header (client keys/tokens), and a JSON parse failure
      // reports a fragment of the response body in its message, so neither
      // the request data nor the error itself may reach the console.
      console.error('Unable to parse error json at url:', url, {
        errorType: err instanceof Error ? err.name : typeof err,
        method: requestData.method || 'GET',
        status: response.status,
        statusText: response.statusText,
      });
    } finally {
      finishRequest();
    }

    const error = new Error(message) as ApiError;
    error.status = status;
    const code = getClusterProxyErrorCode(response, cluster);
    if (code) {
      error.code = code;
    }
    return Promise.reject(error);
  }

  if (!isJSON) {
    finishRequest(true);
    return Promise.resolve(
      callerSignal ? trackRawResponseBody(response, disconnectCaller) : response
    );
  }

  try {
    return await response.json();
  } catch (err) {
    if (!timedOut && callerSignal?.aborted && controller.signal.reason === callerSignal.reason) {
      throw err;
    }
    if (timedOut && isAbortError(err)) {
      const message = `Request timed-out after ${timeout}ms`;
      console.error(message, 'at url:', url, { err });

      const error = new Error(message) as ApiError;
      error.status = 408;
      throw error;
    }
    if (err instanceof TypeError) {
      const message = `Network error while reading response: ${err.message}`;
      console.error(message, 'at url:', url, { err });

      const error = new Error(message) as ApiError;
      error.status = 502;
      throw error;
    }
    throw err;
  } finally {
    finishRequest();
  }
}

export function post(
  url: string,
  json: JSON | object | KubeObjectInterface,
  autoLogoutOnAuthError: boolean = true,
  options: ClusterRequestParams = {}
) {
  const { cluster: clusterName, ...requestOptions } = options;
  const body = JSON.stringify(json);
  const cluster = clusterName || getCluster() || '';
  return clusterRequest(url, {
    method: 'POST',
    body,
    headers: JSON_HEADERS,
    cluster,
    autoLogoutOnAuthError,
    ...requestOptions,
  });
}

export function patch(
  url: string,
  json: any,
  autoLogoutOnAuthError = true,
  options: ClusterRequestParams = {}
) {
  const { cluster: clusterName, ...requestOptions } = options;
  const body = JSON.stringify(json);
  const cluster = clusterName || getCluster() || '';
  const opts = {
    method: 'PATCH',
    body,
    headers: {
      ...JSON_HEADERS,
      'Content-Type': 'application/merge-patch+json',
    },
    autoLogoutOnAuthError,
    cluster,
    ...requestOptions,
  };
  return clusterRequest(url, opts);
}

/**
 * Performs a JSON Patch (RFC 6902) request.
 * This is different from the merge patch above - it uses 'application/json-patch+json'
 * content type and expects an array of patch operations.
 *
 * @param url - The URL to patch.
 * @param operations - Array of JSON Patch operations (e.g., [{op: 'replace', path: '/spec/template', value: {...}}]).
 * @param autoLogoutOnAuthError - Whether to automatically log out on auth errors.
 * @param options - Additional request options.
 * @returns A Promise that resolves to the patched resource.
 */
export function jsonPatch(
  url: string,
  operations: OpPatch[],
  autoLogoutOnAuthError = true,
  options: ClusterRequestParams = {}
) {
  const { cluster: clusterName, ...requestOptions } = options;
  const body = JSON.stringify(operations);
  const cluster = clusterName || getCluster() || '';
  const opts = {
    method: 'PATCH',
    body,
    headers: { ...JSON_HEADERS, 'Content-Type': 'application/json-patch+json' },
    autoLogoutOnAuthError,
    cluster,
    ...requestOptions,
  };
  return clusterRequest(url, opts);
}

type KnownProperties<T> = {
  [P in keyof T as string extends P
    ? never
    : number extends P
    ? never
    : symbol extends P
    ? never
    : P]: T[P];
};

export type PutPayload<T extends KubeObjectInterface = KubeObjectInterface> = Omit<
  KnownProperties<T>,
  'kind' | 'metadata' | 'status'
> & {
  // Keep arbitrary Kubernetes fields compatible with interface-typed payloads.
  [key: string]: any;
  kind?: T['kind'];
  metadata?: Partial<T['metadata']>;
  status?: T['status'];
};

export function put<T extends KubeObjectInterface = KubeObjectInterface>(
  url: string,
  json: PutPayload<NoInfer<T>>,
  autoLogoutOnAuthError?: boolean,
  requestOptions?: ClusterRequestParams & { isJSON?: true }
): Promise<T>;
export function put<T extends KubeObjectInterface = KubeObjectInterface>(
  url: string,
  json: PutPayload<NoInfer<T>>,
  autoLogoutOnAuthError: boolean | undefined,
  requestOptions: ClusterRequestParams & { isJSON: false }
): Promise<Response>;
export function put<T extends KubeObjectInterface = KubeObjectInterface>(
  url: string,
  json: PutPayload<NoInfer<T>>,
  autoLogoutOnAuthError?: boolean,
  requestOptions?: ClusterRequestParams
): Promise<T | Response>;
export function put<T extends KubeObjectInterface = KubeObjectInterface>(
  url: string,
  json: PutPayload<NoInfer<T>>,
  autoLogoutOnAuthError = true,
  requestOptions: ClusterRequestParams = {}
): Promise<T | Response> {
  const body = JSON.stringify(json);
  const { cluster: clusterName, ...restOptions } = requestOptions;
  const opts = {
    method: 'PUT',
    body,
    headers: JSON_HEADERS,
    autoLogoutOnAuthError,
    cluster: clusterName || getCluster() || '',
    ...restOptions,
  };
  return clusterRequest(url, opts);
}

export function remove(url: string, requestOptions: ClusterRequestParams = {}) {
  const { cluster: clusterName, ...restOptions } = requestOptions;
  const cluster = clusterName || getCluster() || '';
  const opts = {
    method: 'DELETE',
    headers: JSON_HEADERS,
    cluster,
    ...restOptions,
  };
  return clusterRequest(url, opts);
}
