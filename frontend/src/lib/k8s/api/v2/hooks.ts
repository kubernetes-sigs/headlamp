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

import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { getCluster } from '../../../cluster';
import type { QueryParameters } from '../../api/v1/queryParameters';
import type { KubeObject, KubeObjectInterface } from '../../KubeObject';
import type { ApiError } from './ApiError';
import { clusterFetch } from './fetch';
import type { KubeListUpdateEvent } from './KubeList';
import { KubeObjectEndpoint } from './KubeObjectEndpoint';
import { makeUrl } from './makeUrl';
import { useWebSocket } from './multiplexer';
import { kubeRequestRetry } from './retry';
import { getWebsocketMultiplexerEnabled } from './useKubeObjectList';
import { useWebSockets } from './webSocket';

export type QueryStatus = 'pending' | 'success' | 'error';

export interface QueryResponse<DataType, ErrorType> {
  /**
   * The last successfully resolved data for the query.
   */
  data: DataType | null;
  /**
   * The error object for the query, if an error was thrown.
   * - Defaults to `null`.
   */
  error: ErrorType | null;
  /**
   * A derived boolean from the `status` variable, provided for convenience.
   * - `true` if the query attempt resulted in an error.
   */
  isError: boolean;
  /**
   * Is `true` whenever the first fetch for a query is in-flight.
   */
  isLoading: boolean;
  /**
   * Is `true` whenever the query is executing, which includes initial fetch as well as background refetch.
   */
  isFetching: boolean;
  /**
   * A derived boolean from the `status` variable, provided for convenience.
   * - `true` if the query has received a response with no errors and is ready to display its data.
   */
  isSuccess: boolean;
  /**
   * The status of the query.
   * - Will be:
   *   - `pending` if there's no cached data and no query attempt was finished yet.
   *   - `error` if the query attempt resulted in an error.
   *   - `success` if the query has received a response with no errors and is ready to display its data.
   */
  status: QueryStatus;
}

/**
 * Query response containing KubeList with added items field for convenience
 */
export interface QueryListResponse<DataType, ItemType, ErrorType>
  extends QueryResponse<DataType, ErrorType> {
  items: Array<ItemType> | null;
  /**
   * Results from individual clusters. Keyed by cluster name.
   */
  clusterResults?: Record<string, QueryListResponse<DataType, ItemType, ErrorType>>;
  errors: ApiError[] | null;
  /** True when at least one cluster/namespace has more items available via pagination. */
  hasMore?: boolean;
  /** Approximate total count of items not yet fetched across all results. */
  remainingItemCount?: number;
  /** Fetch and append the next page of results. Only present when hasMore is true. */
  loadMore?: () => Promise<void>;
}

export const kubeObjectQueryKey = ({
  cluster,
  endpoint,
  namespace,
  name,
  queryParams,
}: {
  cluster: string;
  endpoint?: KubeObjectEndpoint | null;
  namespace?: string;
  name: string;
  queryParams?: QueryParameters;
}) => ['object', cluster, endpoint, namespace ?? '', name, queryParams ?? {}];

/**
 * Returns a single KubeObject.
 */
export function useKubeObject<K extends KubeObject>({
  kubeObjectClass,
  namespace,
  name,
  cluster = getCluster() ?? '',
  queryParams,
  initialData,
}: {
  /** Class to instantiate the object with */
  kubeObjectClass: (new (...args: any) => K) & typeof KubeObject<any>;
  /** Object namespace */
  namespace?: string;
  /** Object name */
  name: string;
  /** Cluster name */
  cluster?: string;
  queryParams?: QueryParameters;
  /**
   * Seed data to use before the query resolves. Must be reference-stable across
   * renders (memoize it or capture it once) — an object rebuilt on every render
   * will cause repeated re-renders.
   */
  initialData?: K;
}): [K | null, ApiError | null] & QueryResponse<K, ApiError> {
  type Instance = K;
  const { endpoint, error: endpointError } = useEndpoints(
    kubeObjectClass.apiEndpoint.apiInfo,
    cluster,
    namespace,
    name
  );

  const queryParamsString = JSON.stringify(queryParams);
  const cleanedUpQueryParams = useMemo(() => {
    return Object.fromEntries(
      Object.entries(queryParams ?? {}).filter(([, value]) => value !== undefined && value !== '')
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryParamsString]);

  const queryKey = useMemo(
    () =>
      kubeObjectQueryKey({ cluster, name, namespace, endpoint, queryParams: cleanedUpQueryParams }),
    [cluster, name, namespace, endpoint, cleanedUpQueryParams]
  );

  const client = useQueryClient();
  const [seededInitialData, setSeededInitialData] = useState<K | null>(null);
  const query = useQuery<Instance | null, ApiError>({
    enabled: !!endpoint,
    placeholderData: null,
    staleTime: 5000,
    retry: kubeRequestRetry,
    queryKey,
    queryFn: async () => {
      const url = makeUrl(
        [KubeObjectEndpoint.toUrl(endpoint!, namespace), name],
        cleanedUpQueryParams
      );
      const obj: KubeObjectInterface = await clusterFetch(url, {
        cluster,
      }).then(it => it.json());
      return new kubeObjectClass(obj, cluster) as Instance;
    },
  });

  useLayoutEffect(() => {
    if (!endpoint || !initialData) {
      return;
    }

    client.setQueryData(queryKey, initialData);
    setSeededInitialData(initialData);
  }, [client, endpoint, initialData, queryKey]);

  const queryData: Instance | null = query.error ? null : query.data ?? null;
  const data = initialData && seededInitialData !== initialData ? initialData : queryData;

  // The API server ends every watch after --min-request-timeout (30-60 min by
  // default). When that happens, fetch the object again and watch on from its
  // resourceVersion. Keyed by queryKey so a resume never carries over to
  // another object after navigating.
  const [resumeFrom, setResumeFrom] = useState<{
    queryKey: typeof queryKey;
    resourceVersion: string;
  } | null>(null);
  const resumeResourceVersion =
    resumeFrom?.queryKey === queryKey ? resumeFrom.resourceVersion : undefined;

  const handleClose = useCallback(() => {
    // Depending on resumeFrom gives each resumed watch a new callback, which
    // makes both watch hooks below subscribe again even when the resumed URL
    // is the same as the one that just closed (nothing changed in between).
    void resumeFrom;
    void client.invalidateQueries({ queryKey }).then(() => {
      const fresh = client.getQueryData<K | null>(queryKey);
      if (client.getQueryState(queryKey)?.status !== 'success' || !fresh) {
        return;
      }
      setResumeFrom({ queryKey, resourceVersion: fresh.jsonData?.metadata?.resourceVersion ?? '' });
    });
  }, [client, queryKey, resumeFrom]);

  const handleMessage = useCallback(
    (update: KubeListUpdateEvent<K>) => {
      // ADDED is the initial state the server replays, which we already have
      // from the GET above. ERROR carries a Status (e.g. 410 Expired), not the
      // object, and the server closes the watch right after it, so handleClose
      // takes care of recovery.
      if ((update.type === 'MODIFIED' || update.type === 'DELETED') && update.object) {
        // Rebuild with the cluster this hook was asked for, the same as the
        // initial fetch above. Without it the object falls back to getCluster(),
        // which reads the URL — wrong whenever the caller passed an explicit
        // cluster (details panels on the resource map) or the URL holds several
        // (`/c/a+b` resolves to just the first).
        client.setQueryData(queryKey, new kubeObjectClass(update.object, cluster));
      }
    },
    [client, queryKey, kubeObjectClass, cluster]
  );

  const makeWatchUrl = useCallback(
    () =>
      makeUrl([KubeObjectEndpoint.toUrl(endpoint!, namespace)], {
        ...cleanedUpQueryParams,
        watch: 1,
        fieldSelector: `metadata.name=${name}`,
        ...(resumeResourceVersion ? { resourceVersion: resumeResourceVersion } : {}),
      }),
    [endpoint, namespace, cleanedUpQueryParams, name, resumeResourceVersion]
  );

  const connectionsRequests = useMemo(() => {
    if (!endpoint) return [];

    return [
      {
        url: makeWatchUrl(),
        cluster,
        onMessage: handleMessage,
        onClose: handleClose,
      },
    ];
  }, [endpoint, makeWatchUrl, cluster, handleMessage, handleClose]);

  const multiplexerEnabled = getWebsocketMultiplexerEnabled();

  useWebSocket<KubeListUpdateEvent<K>>({
    url: makeWatchUrl,
    enabled: multiplexerEnabled && !!endpoint && !!data,
    cluster,
    onMessage: handleMessage,
    onClose: handleClose,
  });

  useWebSockets({
    enabled: !multiplexerEnabled && !!endpoint && !!data,
    connections: connectionsRequests,
  });

  // @ts-ignore
  return {
    data,
    error: endpointError ?? query.error,
    isError: query.isError,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    isSuccess: query.isSuccess,
    status: query.status,
    *[Symbol.iterator](): ArrayIterator<ApiError | K | null> {
      yield data;
      yield endpointError ?? query.error;
    },
  };
}

/**
 * Probes the provided endpoints and returns the first one that works.
 *
 * @param endpoints - List of possible endpoints
 * @param cluster - Target cluster name
 * @param namespace - Optional namespace scope. When several are given, the next one is
 * tried if probing fails (e.g. forbidden in one namespace but allowed in another).
 * @param name - Resource name. When provided, uses GET-by-name probing
 * @returns The first endpoint that responds with an OK status
 *
 * @throws {ApiError}
 * When no endpoints are working
 */
const getWorkingEndpoint = async (
  endpoints: KubeObjectEndpoint[],
  cluster: string,
  namespace?: string | string[],
  name?: string
) => {
  // No candidates (an unfiltered list) means the cluster-wide endpoint.
  const namespaces: Array<string | undefined> = Array.isArray(namespace)
    ? namespace.length > 0
      ? namespace
      : [undefined]
    : [namespace];
  let firstError: unknown;
  for (const ns of namespaces) {
    try {
      return await probeEndpoints(endpoints, cluster, ns, name);
    } catch (e) {
      if ((e as ApiError)?.status === 401) {
        throw e;
      }
      firstError ??= e;
    }
  }
  throw firstError;
};

const probeEndpoints = (
  endpoints: KubeObjectEndpoint[],
  cluster: string,
  namespace?: string,
  name?: string
) => {
  const promises = endpoints.map(endpoint => {
    const resourceUrl = KubeObjectEndpoint.toUrl(endpoint, namespace);
    // If a name is provided, we probe for that specific resource.
    // Otherwise we probe for the list of resources.
    const url = name ? makeUrl([resourceUrl, name]) : resourceUrl;

    return clusterFetch(url, {
      method: 'GET',
      cluster: cluster ?? getCluster() ?? '',
    }).then(() => endpoint);
  });

  return Promise.any(promises).catch((aggregateError: AggregateError) => {
    // An unauthorized result is not endpoint-version-specific. Prefer it over
    // a version-not-found error so namespace fallback stops immediately.
    throw (
      aggregateError.errors.find(error => (error as ApiError)?.status === 401) ??
      aggregateError.errors[0]
    );
  });
};

/**
 * Returns a working endpoint for the given resource.
 *
 * It tries to find a working endpoint by probing the provided list.
 *
 * @param endpoints - List of possible endpoints
 * @param cluster - Cluster name
 * @param namespace - Optional namespace scope, or candidates tried in order
 * @param name - Resource name. When provided, uses GET-by-name probing
 */
export const useEndpoints = (
  endpoints: KubeObjectEndpoint[],
  cluster: string,
  namespace?: string | string[],
  name?: string
) => {
  const endpointsKey = useMemo(
    () => endpoints.map(ep => `${ep.group ?? ''}/${ep.version}/${ep.resource}`),
    [endpoints]
  );

  const { data: endpoint, error } = useQuery<KubeObjectEndpoint, ApiError>({
    enabled: endpoints.length > 1,
    retry: false,
    queryKey: ['endpoints', cluster, namespace, name ?? '', endpointsKey],
    queryFn: () => getWorkingEndpoint(endpoints, cluster!, namespace, name),
  });

  if (endpoints.length === 1) return { endpoint: endpoints[0], error: null };

  return { endpoint, error };
};

/** A working endpoint per cluster, with the probe error for the clusters that have none. */
export interface ClusterEndpoints {
  endpointByCluster: Record<string, KubeObjectEndpoint | undefined>;
  errorByCluster: Record<string, ApiError | null>;
}

/**
 * Returns a working endpoint for the given resource on each of the given clusters.
 *
 * Clusters do not have to serve the same version of a resource: one may still be on
 * `v1beta1` while another has moved to `v1`. Each cluster is therefore probed on its
 * own, instead of resolving once and reusing the answer, and a cluster that serves
 * none of the versions reports its own error without hiding the others.
 *
 * Probe results share cache entries with {@link useEndpoints} when the endpoint
 * candidates, cluster, namespace scope, and resource name are identical.
 *
 * @param endpoints - List of possible endpoints
 * @param clusters - The clusters to resolve an endpoint for
 * @param namespacesByCluster - Namespace candidates to probe with, per cluster
 */
export const useClusterEndpoints = (
  endpoints: KubeObjectEndpoint[],
  clusters: string[],
  namespacesByCluster?: Record<string, string[] | undefined>
): ClusterEndpoints => {
  const endpointsKey = useMemo(
    () => endpoints.map(ep => `${ep.group ?? ''}/${ep.version}/${ep.resource}`),
    [endpoints]
  );
  // A single declared version is the only candidate, so it needs no probing.
  const soleEndpoint = endpoints.length === 1 ? endpoints[0] : undefined;

  const results = useQueries({
    queries: clusters.map(cluster => ({
      enabled: endpoints.length > 1,
      retry: false,
      queryKey: ['endpoints', cluster, namespacesByCluster?.[cluster], '', endpointsKey],
      queryFn: () => getWorkingEndpoint(endpoints, cluster, namespacesByCluster?.[cluster]),
    })),
  });

  const resolved = clusters.map((cluster, index) => ({
    cluster,
    endpoint: soleEndpoint
      ? soleEndpoint
      : results[index]?.error
      ? undefined
      : (results[index]?.data as KubeObjectEndpoint | undefined),
    error: soleEndpoint ? null : (results[index]?.error as ApiError | null) ?? null,
  }));
  // The results array is new on every render, so the map is rebuilt only when a
  // cluster's resolved version or error actually changes.
  const resolvedKey = JSON.stringify(
    resolved.map(({ cluster, endpoint, error }) => [
      cluster,
      endpoint ? KubeObjectEndpoint.toUrl(endpoint) : null,
      namespacesByCluster?.[cluster] ?? null,
      error
        ? [error.status ?? null, error.cluster ?? null, error.namespace ?? null, error.message]
        : null,
    ])
  );

  return useMemo(() => {
    const endpointByCluster = Object.create(null) as Record<string, KubeObjectEndpoint | undefined>;
    const errorByCluster = Object.create(null) as Record<string, ApiError | null>;
    resolved.forEach(({ cluster, endpoint, error }) => {
      endpointByCluster[cluster] = endpoint;
      errorByCluster[cluster] = error;
    });
    return { endpointByCluster, errorByCluster };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the resolved endpoints
  }, [resolvedKey]);
};
