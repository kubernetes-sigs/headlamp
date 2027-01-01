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

import { isDebugVerbose } from '../../../../helpers/debugVerbose';
import { getAppUrl } from '../../../../helpers/getAppUrl';
import { getHeadlampWebSocketProtocol } from '../../../../helpers/getHeadlampAPIHeaders';
import { getUserIdFromLocalStorage } from '../../../../stateless/getUserIdFromLocalStorage';
import { getCluster } from '../../../cluster';
import { resolveClusterRequestKubeconfig } from '../../../preparedClusterConnection';
import {
  HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL,
  usesDiscoveryServerContext,
} from '../../discoveryOrigin';
import type { KubeObjectInterface } from '../../KubeObject';
import { ApiError } from '../v2/ApiError';
import {
  BACKEND_CONNECTION_PROTOCOL,
  ensureClusterConnectionCapability,
} from '../v2/connectionCapability';
import { clusterRequest } from './clusterRequests';
import { CLUSTERS_PREFIX } from './constants';
import { asQuery, combinePath } from './formatUrl';
import type { QueryParameters } from './queryParameters';

/**
 * Get the WebSocket base URL dynamically to support runtime port configuration
 */
function getBaseWsUrl(): string {
  return getAppUrl().replace('http', 'ws');
}

export type StreamUpdate<T = any> = {
  type: 'ADDED' | 'MODIFIED' | 'DELETED' | 'ERROR';
  object: T;
};

export type StreamResultsCb<T = any> = (data: T) => void;
export type StreamUpdatesCb<T = any> = (data: T | StreamUpdate<T>) => void;
export type StreamErrCb = (err: ApiError, cancelStreamFunc?: () => void) => void;

/**
 * Normalizes a watch ERROR object (typically a Kubernetes Status object)
 * into an ApiError with a numeric status code and Error prototype.
 */
export function toApiError(object: unknown): ApiError {
  if (object instanceof ApiError) {
    if (typeof (object as any).code === 'number' && typeof object.status !== 'number') {
      object.status = (object as any).code;
    }
    return object;
  }

  const raw = (typeof object === 'object' && object !== null ? object : {}) as Record<string, any>;
  const message =
    raw.message ||
    (typeof raw.reason === 'string'
      ? raw.reason
      : object instanceof Error
      ? object.message
      : typeof object === 'string'
      ? object
      : 'Watch error');

  const statusCode =
    typeof raw.code === 'number'
      ? raw.code
      : typeof raw.status === 'number'
      ? raw.status
      : typeof raw.code === 'string' && !isNaN(parseInt(raw.code, 10))
      ? parseInt(raw.code, 10)
      : undefined;

  const error = new ApiError(message, { status: statusCode });

  if (typeof statusCode === 'number') {
    (error as any).code = statusCode;
  }
  if (raw.reason) {
    (error as any).reason = raw.reason;
  }
  if (raw.details) {
    (error as any).details = raw.details;
  }

  return error;
}

/**
 * Determines whether a recovery failure should be retried.
 * Restricts retries to transient failures (network errors, 408, 429, 5xx)
 * while stopping retries on terminal failures (400, 401, 403, 404, etc.).
 */
export function isTransientError(err: unknown): boolean {
  if (!err) return true;
  const rawStatus = (err as ApiError)?.status ?? (err as any)?.code;
  if (rawStatus !== undefined && rawStatus !== null && !isNaN(Number(rawStatus))) {
    const status = Number(rawStatus);
    return status === 408 || status === 429 || (status >= 500 && status < 600);
  }
  return true;
}

/**
 * Fetches the data and watches for changes to the data.
 *
 * @param url - The URL of the Kubernetes API endpoint.
 * @param name - The name of the Kubernetes API resource.
 * @param cb - The callback function to execute when the stream receives data.
 * @param errCb - The callback function to execute when an error occurs.
 * @param queryParams - The query parameters to include in the API request.
 *
 * @returns A function to cancel the stream.
 */
export function streamResult<T extends KubeObjectInterface>(
  url: string,
  name: string,
  cb: StreamResultsCb<T>,
  errCb: StreamErrCb,
  queryParams?: QueryParameters,
  cluster?: string
) {
  let isCancelled = false;
  let socket: ReturnType<typeof stream>;
  let retryTimer: NodeJS.Timeout | number | null = null;
  let consecutive410Count = 0;
  const currentQueryParams: QueryParameters = { ...(queryParams || {}) };
  const clusterName = cluster || getCluster() || '';

  if (isDebugVerbose('k8s/apiProxy@streamResult')) {
    console.debug('k8s/apiProxy@streamResult', { url, name, queryParams });
  }

  run();

  return Promise.resolve(cancel);

  async function run() {
    try {
      const item = await clusterRequest(`${url}/${name}` + asQuery(currentQueryParams), {
        cluster: clusterName,
      });

      if (isCancelled) return;

      if (isDebugVerbose('k8s/apiProxy@streamResult run cb(item)')) {
        console.debug('k8s/apiProxy@streamResult run cb(item)', { item });
      }

      cb(item);

      // The callback may have cancelled the stream, e.g. to read the object only once.
      if (isCancelled) return;

      const watchParams: QueryParameters = {
        ...currentQueryParams,
        watch: '1',
        fieldSelector: `metadata.name=${name}`,
      };

      const watchUrl = url + asQuery(watchParams);

      socket = stream(watchUrl, update, { isJson: true, cluster: clusterName });
    } catch (err) {
      console.error('Error in api request', { err, url });
      if (errCb && typeof errCb === 'function') errCb(err as ApiError, cancel);

      if (!isCancelled && consecutive410Count > 0 && isTransientError(err)) {
        consecutive410Count++;
        const delay = Math.min(1000 * Math.pow(2, consecutive410Count - 2), 30000);
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (!isCancelled) run();
        }, delay);
      } else {
        consecutive410Count = 0;
      }
    }
  }

  function update({ type, object }: StreamUpdate) {
    // An ERROR event carries a Status object rather than the watched resource,
    // so it must never reach cb as if the object itself had changed.
    if (type === 'ERROR') {
      const statusCode = (object as { code?: number })?.code;

      // 410 Gone means the version this watch started from has expired (etcd
      // compaction, proxy restart). Re-fetch the object and start a fresh
      // watch rather than reconnecting to a version the server no longer has.
      if (statusCode === 410) {
        console.error('Watch resourceVersion expired, refetching', { url, name });

        if (socket) socket.cancel();
        if (retryTimer) clearTimeout(retryTimer);

        delete currentQueryParams.resourceVersion;
        delete currentQueryParams.resourceVersionMatch;

        consecutive410Count++;
        const delay =
          consecutive410Count > 1
            ? Math.min(1000 * Math.pow(2, consecutive410Count - 2), 30000)
            : 0;

        if (delay === 0) {
          run();
        } else {
          retryTimer = setTimeout(() => {
            if (!isCancelled) run();
          }, delay);
        }

        return;
      }

      console.error('Error in update', { type, object });

      if (errCb && typeof errCb === 'function') {
        errCb(toApiError(object), cancel);
      }

      return;
    }

    consecutive410Count = 0;
    cb(object as T);
  }

  function cancel() {
    if (isCancelled) return;
    isCancelled = true;

    if (retryTimer) clearTimeout(retryTimer);
    if (socket) socket.cancel();
  }
}

/**
 * Streams the results of a Kubernetes API request.
 *
 * @param url - The URL of the Kubernetes API endpoint.
 * @param cb - The callback function to execute when the stream receives data.
 * @param errCb - The callback function to execute when an error occurs.
 * @param queryParams - The query parameters to include in the API request.
 *
 * @returns A promise that resolves to a function which can be called to cancel the stream.
 */
export function streamResults<T extends KubeObjectInterface>(
  url: string,
  cb: StreamResultsCb<T>,
  errCb: StreamErrCb,
  queryParams: QueryParameters | undefined
) {
  const cluster = getCluster() || '';
  return streamResultsForCluster(url, { cb, errCb, cluster }, queryParams);
}

/**
 * Configuration options for establishing a stream to a cluster.
 * Groups the cluster name along with the callbacks used to process incoming data and errors.
 */

export interface StreamResultsParams {
  cb: StreamResultsCb;
  errCb: StreamErrCb;
  cluster?: string;
}

/**
 * Establishes a stream to the Kubernetes API for a specific cluster.
 *
 * @param url - The Kubernetes API endpoint to stream from.
 * @param params - The callback functions and cluster information.
 * @param queryParams - Optional query parameters to append to the request.
 * @returns A promise that resolves to a function which can be called to cancel the stream.
 */

export function streamResultsForCluster(
  url: string,
  params: StreamResultsParams,
  queryParams?: QueryParameters
): Promise<() => void> {
  const { cb, errCb, cluster = '' } = params;
  const clusterName = cluster || getCluster() || '';

  const results: Record<string, any> = {};
  let isCancelled = false;
  let socket: ReturnType<typeof stream>;
  let retryTimer: NodeJS.Timeout | number | null = null;
  let consecutive410Count = 0;
  const currentQueryParams: QueryParameters = { ...(queryParams || {}) };

  if (isDebugVerbose('k8s/apiProxy@streamResults')) {
    console.debug('k8s/apiProxy@streamResults', { url, queryParams });
  }

  // -1 means unlimited.
  const maxResources =
    typeof currentQueryParams?.limit === 'number'
      ? currentQueryParams.limit
      : parseInt(currentQueryParams?.limit ?? '-1');

  run();

  return Promise.resolve(cancel);

  async function run() {
    try {
      const { kind, items, metadata } = await clusterRequest(url + asQuery(currentQueryParams), {
        cluster: clusterName,
      });

      if (isCancelled) return;

      add(items, kind);

      // The callback may have cancelled the stream, e.g. to read the list only once.
      if (isCancelled) return;

      const watchUrl =
        url +
        asQuery({
          ...currentQueryParams,
          watch: '1',
          resourceVersion: metadata.resourceVersion,
        });
      socket = stream(watchUrl, update, { isJson: true, cluster: clusterName });
    } catch (err) {
      console.error('Error in api request', { err, url });
      if (errCb && typeof errCb === 'function') {
        errCb(err as ApiError, cancel);
      }

      if (!isCancelled && consecutive410Count > 0 && isTransientError(err)) {
        consecutive410Count++;
        const delay = Math.min(1000 * Math.pow(2, consecutive410Count - 2), 30000);
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          if (!isCancelled) run();
        }, delay);
      } else {
        consecutive410Count = 0;
      }
    }
  }

  function cancel() {
    if (isCancelled) return;
    isCancelled = true;

    if (retryTimer) clearTimeout(retryTimer);
    if (socket) socket.cancel();
  }

  function add(items: any[], kind: string) {
    const fixedKind = kind.slice(0, -4); // Trim off the word "List" from the end of the string
    for (const item of items) {
      item.kind = fixedKind;
      results[item.metadata.uid] = item;
    }

    push();
  }

  function update({ type, object }: StreamUpdate) {
    (object as KubeObjectInterface).actionType = type;

    switch (type) {
      case 'ADDED':
        consecutive410Count = 0;
        results[object.metadata.uid] = object;
        break;
      case 'MODIFIED': {
        consecutive410Count = 0;
        const existing = results[object.metadata.uid];

        if (existing) {
          // resourceVersion is an opaque string, so only skip the update when
          // both versions are present and equal. Parsing it to a number is
          // wrong: clients must not assume it is numeric or ordered, and large
          // values exceed JS safe-integer precision, so two distinct versions
          // can collapse to the same number and silently drop a genuinely newer
          // event. When either version is missing we apply the update rather
          // than drop it.
          const existingRV = existing.metadata.resourceVersion;
          const newRV = object.metadata.resourceVersion;
          if (!existingRV || !newRV || existingRV !== newRV) {
            Object.assign(existing, object);
          }
        } else {
          results[object.metadata.uid] = object;
        }

        break;
      }
      case 'DELETED':
        consecutive410Count = 0;
        delete results[object.metadata.uid];
        break;
      case 'ERROR': {
        // 410 Gone means the resourceVersion the watch was started from has
        // expired (etcd compaction, proxy restarts). Reconnects to the same
        // URL would keep failing forever, so relist and restart the watch
        // from a fresh resourceVersion instead.
        const statusCode = (object as { code?: number })?.code;
        if (statusCode === 410) {
          console.error('Watch resourceVersion expired, relisting', { url });
          socket?.cancel();
          if (retryTimer) clearTimeout(retryTimer);
          Object.keys(results).forEach(uid => delete results[uid]);

          delete currentQueryParams.resourceVersion;
          delete currentQueryParams.resourceVersionMatch;
          delete currentQueryParams.limit;

          consecutive410Count++;
          const delay =
            consecutive410Count > 1
              ? Math.min(1000 * Math.pow(2, consecutive410Count - 2), 30000)
              : 0;

          if (delay === 0) {
            run();
          } else {
            retryTimer = setTimeout(() => {
              if (!isCancelled) run();
            }, delay);
          }

          return;
        }

        console.error('Error in update', { type, object });
        if (errCb && typeof errCb === 'function') {
          errCb(toApiError(object), cancel);
        }
        return;
      }
      default:
        console.error('Unknown update type', type);
    }

    push();
  }

  function push() {
    const values = Object.values(results);
    // Limit the number of resources to maxResources. We do this because when we're streaming, the
    // API server will send us all the resources that match the query, without limitting, even if the
    // API params wanted to limit it. So we do the limitting here.
    if (maxResources > 0 && values.length > maxResources) {
      values.sort((a, b) => {
        const aTime = new Date(a.lastTimestamp || a.metadata.creationTimestamp!).getTime();
        const bTime = new Date(b.lastTimestamp || b.metadata.creationTimestamp!).getTime();
        // Reverse sort, so we have the most recent resources at the beginning of the array.
        return 0 - (aTime - bTime);
      });
      values.splice(maxResources);
    }

    if (isDebugVerbose('k8s/apiProxy@push cb(values)')) {
      console.debug('k8s/apiProxy@push cb(values)', { values });
    }
    cb(values);
  }
}

/**
 * The connection handle returned by the stream connection helpers.
 */
export interface StreamConnection {
  /** Closes the underlying WebSocket connection. */
  close: () => void;
  /** The underlying WebSocket, or null if it could not be created. */
  socket: WebSocket | null;
}

/**
 * Configure a stream with... StreamArgs.
 */
export interface StreamArgs {
  /** Whether the stream is expected to receive JSON data. */
  isJson?: boolean;
  /** Additional WebSocket protocols to use when connecting. */
  additionalProtocols?: string[];
  /** A callback function to execute when the WebSocket connection is established. */
  connectCb?: () => void;
  /** Whether to attempt to reconnect the WebSocket connection if it fails. */
  reconnectOnFailure?: boolean;
  /** A callback function to execute when the WebSocket connection fails. */
  failCb?: () => void;
  tty?: boolean;
  stdin?: boolean;
  stdout?: boolean;
  stderr?: boolean;
  cluster?: string;
}

/**
 * Establishes a WebSocket connection to the specified URL and streams the results
 * to the provided callback function.
 *
 * @param url - The URL to connect to.
 * @param cb - The callback function to receive the streamed results.
 * @param args - Additional arguments to configure the stream.
 *
 * @returns An object with two functions: `cancel`, which can be called to cancel
 * the stream, and `getSocket`, which returns the WebSocket object.
 */
export function stream<T>(url: string, cb: StreamResultsCb<T>, args: StreamArgs) {
  let connection: StreamConnection | null = null;
  let isCancelled = false;
  let reconnectAttempts = 0;
  const { failCb, cluster = '' } = args;
  // We only set reconnectOnFailure as true by default if the failCb has not been provided.
  const { isJson = false, additionalProtocols, connectCb, reconnectOnFailure = !failCb } = args;

  if (isDebugVerbose('k8s/apiProxy@stream')) {
    console.debug('k8s/apiProxy@stream', { url, args });
  }

  connect();

  return { cancel, getSocket };

  function getSocket() {
    return connection ? connection.socket : null;
  }

  function cancel() {
    isCancelled = true;
    if (connection) connection.close();
  }

  async function connect() {
    if (isCancelled) return;
    if (connectCb) connectCb();
    try {
      const connected = await connectStream(
        url,
        (data: T) => {
          const isWatchError =
            typeof data === 'object' &&
            data !== null &&
            (data as { type?: unknown }).type === 'ERROR';
          if (!isWatchError) {
            reconnectAttempts = 0;
          }
          cb(data);
        },
        onFail,
        isJson,
        additionalProtocols,
        cluster
      );
      if (isCancelled) {
        connected.close();
        return;
      }
      connection = connected;
    } catch (error) {
      console.error('Error connecting stream:', error);
      onFail();
    }
  }

  function retryOnFail() {
    if (isCancelled) return;

    if (reconnectOnFailure) {
      const delay = Math.min(3000 * Math.pow(2, reconnectAttempts), 30000);
      reconnectAttempts++;

      if (isDebugVerbose('k8s/apiProxy@stream retryOnFail')) {
        console.debug('k8s/apiProxy@stream retryOnFail', `Reconnecting in ${delay}ms`, { url });
      }

      setTimeout(connect, delay);
    }
  }

  function onFail() {
    if (isCancelled) return;
    if (!!failCb) {
      failCb();
    }

    if (reconnectOnFailure) {
      retryOnFail();
    }
  }
}

/**
 * Connects to a WebSocket stream at the specified path and returns an object
 * with a `close` function and a `socket` property. Sends messages to `cb` callback.
 *
 * @param path - The path of the WebSocket stream to connect to.
 * @param cb - The function to call with each message received from the stream.
 * @param onFail - The function to call if the stream is closed unexpectedly.
 * @param isJson - Whether the messages should be parsed as JSON.
 * @param additionalProtocols - An optional array of additional WebSocket protocols to use.
 *
 * @returns A promise that resolves to an object with a `close` function and a `socket` property.
 */
export async function connectStream<T>(
  path: string,
  cb: StreamResultsCb<T>,
  onFail: () => void,
  isJson: boolean,
  additionalProtocols: string[] = [],
  cluster = ''
): Promise<StreamConnection> {
  return connectStreamWithParams(path, cb, onFail, {
    isJson,
    cluster: cluster || getCluster() || '',
    additionalProtocols,
  });
}

/**
 * Configuration options for establishing a stream.
 */
interface StreamParams {
  /** The name of the cluster to connect to. */
  cluster?: string;
  /** Whether the stream is expected to receive JSON data. */
  isJson?: boolean;
  /** Additional WebSocket protocols to use when connecting. */
  additionalProtocols?: string[];
}

/**
 * connectStreamWithParams is a wrapper around connectStream that allows for more
 * flexibility in the parameters that can be passed to the WebSocket connection.
 *
 * This is an async function because it may need to fetch the kubeconfig for the
 * cluster if the cluster is specified in the params. If kubeconfig is found, it
 * sends the X-HEADLAMP-USER-ID header with the user ID from the localStorage.
 * It is sent as a base64url encoded string in protocal format:
 * `base64url.headlamp.authorization.k8s.io.${userID}`.
 *
 * @param path - The path of the WebSocket stream to connect to.
 * @param cb - The function to call with each message received from the stream.
 * @param onFail - The function to call if the stream is closed unexpectedly.
 * @param params - Stream parameters to configure the connection.
 *
 * @returns A promise that resolves to an object with a `close` function and a `socket` property.
 */
export async function connectStreamWithParams<T>(
  path: string,
  cb: StreamResultsCb<T>,
  onFail: () => void,
  params?: StreamParams
): Promise<StreamConnection> {
  const { isJson = false, additionalProtocols = [], cluster = '' } = params || {};
  let isClosing = false;

  const userID = getUserIdFromLocalStorage();

  const protocols = ['base64.binary.k8s.io', ...additionalProtocols];
  const backendTokenProtocol = getHeadlampWebSocketProtocol();
  if (backendTokenProtocol !== null) {
    protocols.push(backendTokenProtocol);
  }

  let fullPath = path;
  let url = '';
  if (cluster) {
    fullPath = combinePath(`/${CLUSTERS_PREFIX}/${encodeURIComponent(cluster)}`, path);
    if (usesDiscoveryServerContext(cluster)) {
      protocols.push(HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL);
    } else {
      const kubeconfig = await resolveClusterRequestKubeconfig(cluster);
      if (usesDiscoveryServerContext(cluster)) {
        protocols.push(HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL);
      } else if (kubeconfig !== null) {
        const capability = await ensureClusterConnectionCapability(cluster, kubeconfig);
        if (usesDiscoveryServerContext(cluster)) {
          protocols.push(HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL);
        } else {
          if (capability) {
            protocols.push(`base64url.headlamp.connection.authorization.k8s.io.${capability}`);
          }
          protocols.push(`base64url.headlamp.authorization.k8s.io.${userID}`);
        }
      } else {
        protocols.push(BACKEND_CONNECTION_PROTOCOL);
      }
    }
    url = combinePath(getBaseWsUrl(), fullPath);
  }

  let socket: WebSocket | null = null;
  try {
    socket = new WebSocket(url, protocols);
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
    socket.addEventListener('error', onError);
  } catch (error) {
    console.error(error);
  }

  return { close, socket };

  function close() {
    isClosing = true;
    if (!socket) {
      return;
    }

    socket.close();
  }

  function onMessage(body: MessageEvent) {
    if (isClosing) return;

    const item = isJson ? JSON.parse(body.data) : body.data;
    if (isDebugVerbose('k8s/apiProxy@connectStream onMessage cb(item)')) {
      console.debug('k8s/apiProxy@connectStream onMessage cb(item)', { item });
    }

    cb(item);
  }

  function onClose(...args: any[]) {
    if (isClosing) return;
    isClosing = true;
    if (!socket) {
      return;
    }

    if (socket) {
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      socket.removeEventListener('error', onError);
    }

    console.warn('Socket closed unexpectedly', { path, args });
    onFail();
  }

  function onError(err: any) {
    console.error('Error in api stream', { err, path });
  }
}
