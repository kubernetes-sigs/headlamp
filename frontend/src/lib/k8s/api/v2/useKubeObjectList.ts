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

import type { QueryObserverOptions } from '@tanstack/react-query';
import { hashKey, skipToken, useQueries, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getDiscoveredNamespaces,
  hasAllowedNamespacesRestriction,
  loadClusterSettings,
} from '../../../../helpers/clusterSettings';
import {
  getClusterIdentityGeneration,
  IDENTITY_RESET_EVENT,
  isObjectIdentityCurrent,
  registerIdentityQueryClient,
  rememberListSnapshotCompleteness,
} from '../../../queryClient';
import type { KubeObject, KubeObjectClass } from '../../KubeObject';
import { matchesLabelSelector, trimSelectorWhitespace } from '../../labelSelectorMatch';
import type { QueryParameters } from '../v1/queryParameters';
import { ApiError } from './ApiError';
import { clusterFetch } from './fetch';
import type { QueryListResponse } from './hooks';
import { useClusterEndpoints } from './hooks';
import type { KubeListUpdateEvent } from './KubeList';
import { KubeList } from './KubeList';
import { KubeObjectEndpoint } from './KubeObjectEndpoint';
import { makeUrl } from './makeUrl';
import { WebSocketManager } from './multiplexer';
import {
  getResourceWatchVisibility,
  refreshWatchOnResume,
  useResourceWatchVisibility,
} from './resourceWatchVisibility';
import { kubeRequestRetry } from './retry';
import { BASE_WS_URL, useWebSockets } from './webSocket';

/**
 * @returns true if the websocket multiplexer is enabled.
 * defaults to true. This is a feature flag to enable the websocket multiplexer.
 */
export function getWebsocketMultiplexerEnabled(): boolean {
  return import.meta.env.REACT_APP_ENABLE_WEBSOCKET_MULTIPLEXER === 'true';
}

/** Default page size for list consumers that opt in to pagination. */
export const DEFAULT_LIST_LIMIT = 1000;
const DISCOVERED_NAMESPACE_REFRESH_MS = 60 * 1000;
/** How often a namespace list with unreadable namespaces is fetched again. */
const PARTIAL_NAMESPACE_LIST_REFRESH_MS = 60 * 1000;

function toPaginationApiError(error: unknown, cluster: string, namespace?: string): ApiError {
  const apiError =
    error instanceof ApiError
      ? error
      : new ApiError(error instanceof Error ? error.message : 'Failed to load more resources');
  apiError.cluster ??= cluster;
  apiError.namespace ??= namespace;
  return apiError;
}

/**
 * Object representing a List of Kube object
 * with information about which cluster and namespace it came from
 */
export interface ListResponse<K extends KubeObject> {
  /** KubeList with items */
  list: KubeList<K>;
  /** Cluster of the list */
  cluster: string;
  /** If the list only has items from one namespace */
  namespace?: string;
  /** Whether this synthesized list must not start a cluster-wide watch */
  skipWatch?: boolean;
  /** Opening cursor from the last list response, unchanged by watch updates. */
  watchResourceVersion?: string;
  /**
   * Some objects in scope could not be read, so `list.items` may omit them or hold
   * unverified placeholders (see {@link isUnverifiedNamespace}).
   */
  incomplete?: boolean;
  /** Visibility generation at the start of the LIST that supplied the watch cursor. */
  watchVisibilityGeneration?: number;
}

/** Name-only Namespace placeholders standing in for namespaces the user could not get. */
const unverifiedNamespaces = new WeakSet<object>();

/**
 * Whether a Namespace is a name-only placeholder for a configured namespace the
 * user could not get. Its labels, status and creation time are unknown, so it
 * must not be used to decide on writes such as project assignment.
 *
 * @param namespace - A Namespace returned by a list.
 * @returns True if the namespace's actual state is unknown.
 */
export function isUnverifiedNamespace(namespace: object): boolean {
  return unverifiedNamespaces.has(namespace);
}

/**
 * Loads a namespace the user was found to have access to. Discovery does not
 * guarantee "get namespaces": a namespace that is forbidden or gone is left out
 * of the Namespace list instead of failing it (it still restricts list
 * routing and the namespace filter, which only need the name).
 *
 * @param kubeObjectClass - The Namespace class.
 * @param cluster - The cluster name.
 * @param name - The namespace name.
 * @param requestedSelector - The label selector of the request, if any.
 * @returns The namespace object; null when it is gone or does not match the
 *          selector; or 'forbidden' when it could not be read.
 */
async function discoveredNamespaceObject<K extends KubeObject>(
  kubeObjectClass: KubeObjectClass,
  cluster: string,
  name: string,
  requestedSelector?: string
): Promise<K | null | 'forbidden'> {
  let item: any;
  try {
    item = await clusterFetch(makeUrl(['api', 'v1', 'namespaces', name]), { cluster }).then(
      response => response.json()
    );
    if (item.metadata?.managedFields) {
      delete item.metadata.managedFields;
    }
  } catch (error) {
    if (!(error instanceof ApiError) || ![403, 404].includes(error.status ?? 0)) {
      if (error instanceof ApiError) {
        error.cluster = cluster;
        error.namespace = name;
      }
      throw error;
    }
    return error.status === 403 ? 'forbidden' : null;
  }
  if (!matchesLabelSelector(item.metadata?.labels, requestedSelector)) {
    return null;
  }
  const kubeObject = new kubeObjectClass(item) as K;
  kubeObject.cluster = cluster;
  return kubeObject;
}

/**
 * Builds a restricted Namespace query without broadening RBAC requirements.
 * Manually configured namespaces use per-name GET requests, while selector-based
 * restrictions retain LIST requests and intersect any selector from the caller.
 *
 * The result is the intersection `(manual ∪ configured ∪ discovered) ∩ requested`:
 * manually configured and discovered namespaces are only included if their labels
 * match the caller's `queryParams.labelSelector` (the selector-based LIST branch
 * already intersects server-side, since its query joins the configured and
 * requested selectors).
 *
 * Per-name GETs may be forbidden individually (e.g. a manually-restricted user
 * commonly lacks cluster-scoped `list namespaces` RBAC but may also lack `get` on
 * some names). A 403 does not fail the whole query:
 * - If no caller selector is active, a forbidden GET is replaced by a name-only
 *   placeholder object so the namespace still appears (matching prior
 *   behavior of callers that rendered these rows unconditionally). Placeholders
 *   are reported by {@link isUnverifiedNamespace}.
 * - If a caller selector is active, a forbidden GET is omitted instead, since we
 *   cannot evaluate the selector without knowing the namespace's labels and
 *   would rather fail closed than show a possibly non-matching row.
 * Either way the response is marked `incomplete`, so callers that act on the
 * whole set (e.g. deleting a project) can tell it apart from a verified one.
 * Any other failure (e.g. 404, 5xx or a network error) fails the query so it is
 * retried and surfaced. If every manually configured namespace is forbidden, a
 * caller selector is active and the selector LIST yields no items, the first
 * rejection is rethrown since nothing can be shown.
 *
 * @param kubeObjectClass - Class used to instantiate Namespace objects.
 * @param cluster - Cluster to query.
 * @param queryParams - Additional Namespace list filters.
 * @param refetchInterval - Optional query refetch interval.
 * @returns Query options for the synthesized restricted Namespace list.
 */
function allowedNamespaceListQuery<K extends KubeObject>(
  kubeObjectClass: KubeObjectClass,
  cluster: string,
  queryParams: QueryParameters,
  refetchInterval?: number
): QueryObserverOptions<ListResponse<K> | undefined | null, ApiError> {
  const settings = loadClusterSettings(cluster);
  const allowedNamespaces = settings.allowedNamespaces ?? [];
  const configuredSelector = settings.allowedNamespacesSelector?.trim();
  // JavaScript's trim() also strips whitespace the apiserver rejects, which would turn an
  // invalid caller selector into a valid (or empty) one before it is evaluated here.
  const requestedSelector = trimSelectorWhitespace(queryParams.labelSelector ?? '') || undefined;
  const selector = [configuredSelector, requestedSelector].filter(Boolean).join(',');
  // Discovered namespaces only apply when nothing is configured (settings win).
  const discoveredNamespaces =
    allowedNamespaces.length === 0 && !configuredSelector
      ? getDiscoveredNamespaces(cluster) ?? []
      : [];
  const discoveryRestricted =
    allowedNamespaces.length === 0 &&
    !configuredSelector &&
    getDiscoveredNamespaces(cluster) !== undefined;

  return {
    placeholderData: null,
    // A result with unreadable namespaces is not watched, so poll it: access may be granted
    // later, and placeholders and incomplete-list guards should not outlive that. A lookup
    // that failed because every namespace was forbidden is polled for the same reason, since
    // kubeRequestRetry does not retry a 403.
    refetchInterval:
      refetchInterval ??
      (discoveryRestricted
        ? DISCOVERED_NAMESPACE_REFRESH_MS
        : query =>
            query.state.data?.incomplete ||
            (query.state.error instanceof ApiError && query.state.error.status === 403)
              ? PARTIAL_NAMESPACE_LIST_REFRESH_MS
              : false),
    retry: kubeRequestRetry,
    queryKey: [
      'kubeObject',
      'list',
      kubeObjectClass.apiVersion,
      kubeObjectClass.apiName,
      cluster,
      '',
      // `selector` alone is ambiguous: manual namespaces are filtered and
      // placeholders chosen by the caller's selector only, so key it separately.
      {
        allowedNamespaces,
        selector,
        requestedSelector: requestedSelector ?? '',
        discoveredNamespaces,
      },
    ],
    queryFn: async () => {
      const [manualResults, selectorList, discoveredResults] = await Promise.all([
        Promise.allSettled(
          allowedNamespaces.map(async name => {
            try {
              const item = await clusterFetch(makeUrl(['api', 'v1', 'namespaces', name]), {
                cluster,
              }).then(response => response.json());
              if (item.metadata?.managedFields) {
                delete item.metadata.managedFields;
              }
              return item;
            } catch (error) {
              if (error instanceof ApiError) {
                error.cluster = cluster;
                error.namespace = name;
              }
              throw error;
            }
          })
        ),
        configuredSelector
          ? clusterFetch(makeUrl(['api', 'v1', 'namespaces'], { labelSelector: selector }), {
              cluster,
            })
              .then(response => response.json())
              .catch(error => {
                if (error instanceof ApiError) {
                  error.cluster = cluster;
                }
                throw error;
              })
          : Promise.resolve(null),
        Promise.all(
          discoveredNamespaces.map(name =>
            discoveredNamespaceObject<K>(kubeObjectClass, cluster, name, requestedSelector)
          )
        ),
      ]);

      // Only a forbidden GET can be represented safely; anything else (a missing
      // namespace, a server or network error) fails the query so it is retried.
      const unexpectedRejection = manualResults.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected' &&
          !(result.reason instanceof ApiError && result.reason.status === 403)
      );
      if (unexpectedRejection) {
        throw unexpectedRejection.reason;
      }

      const discoveredItems = discoveredResults.filter(
        (item): item is Awaited<K> => item !== null && item !== 'forbidden'
      );
      let incomplete = discoveredResults.includes('forbidden');

      const selectorItems = (selectorList?.items ?? []).map((item: any) => {
        if (item.metadata?.managedFields) {
          delete item.metadata.managedFields;
        }
        item.kind = selectorList.kind.replace(/List$/, '');
        item.apiVersion = selectorList.apiVersion;
        const kubeObject = new kubeObjectClass(item) as K;
        kubeObject.cluster = cluster;
        return kubeObject;
      });

      const manualItems: K[] = [];
      const selectorItemNames = new Set(
        selectorItems.map((item: K) => item.jsonData.metadata.name)
      );
      manualResults.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          const item = result.value;
          // Intersect with the caller's selector: manual namespaces don't go
          // through the server-side LIST filter, so we must check labels ourselves.
          if (!matchesLabelSelector(item.metadata?.labels, requestedSelector)) {
            return;
          }
          const kubeObject = new kubeObjectClass(item) as K;
          kubeObject.cluster = cluster;
          manualItems.push(kubeObject);
          return;
        }

        // A forbidden per-name GET shouldn't fail the whole query. When no
        // caller selector is active we can still show a name-only placeholder
        // row, matching prior behavior. When a selector is active we can't
        // evaluate it without labels, so we fail closed and omit the namespace
        // rather than risk showing a non-matching row. Either way its actual
        // state is unknown, so the result is incomplete.
        const name = allowedNamespaces[index];
        // Don't shadow a real object: if the configured-selector LIST already
        // returned this namespace (with real status/labels), prefer that over
        // a placeholder.
        if (selectorItemNames.has(name)) {
          return;
        }
        incomplete = true;
        if (!requestedSelector) {
          const placeholder = new kubeObjectClass({
            kind: 'Namespace',
            apiVersion: 'v1',
            // The creation timestamp is genuinely unknown since the GET
            // failed, so it is left unset rather than invented -- a fabricated
            // date would render as a real age and misrepresent the namespace.
            // Views that surface these rows render the age as unknown.
            metadata: { name },
            // Likewise, Namespace list views read status.phase directly;
            // an empty status resolves to a defined-but-empty phase so
            // consumers can fall back to an "Unknown" label instead of
            // throwing on `undefined.phase`.
            status: {},
          }) as K;
          placeholder.cluster = cluster;
          unverifiedNamespaces.add(placeholder);
          manualItems.push(placeholder);
        }
      });

      // Every remaining rejection is a 403. Without a caller selector those
      // still yield known-name placeholders; with one, nothing can be shown, so
      // surface the original error.
      if (
        requestedSelector &&
        allowedNamespaces.length > 0 &&
        selectorItems.length === 0 &&
        manualResults.every(result => result.status === 'rejected')
      ) {
        throw (manualResults[0] as PromiseRejectedResult).reason;
      }

      const items = [...manualItems, ...selectorItems, ...discoveredItems].filter(
        (item, index, allItems) =>
          allItems.findIndex(
            candidate => candidate.jsonData.metadata.name === item.jsonData.metadata.name
          ) === index
      );

      return {
        list: {
          items,
          kind: selectorList?.kind ?? 'NamespaceList',
          apiVersion: selectorList?.apiVersion ?? 'v1',
          metadata: { resourceVersion: selectorList?.metadata?.resourceVersion ?? '0' },
        } as KubeList<K>,
        cluster,
        skipWatch: true,
        ...(incomplete ? { incomplete } : {}),
      };
    },
  };
}

/**
 * Query to list Kube objects from a cluster and namespace(optional)
 *
 * @param kubeObjectClass - Class to instantiate the object with
 * @param endpoint - API endpoint
 * @param namespace - namespace to list objects from(optional)
 * @param cluster - cluster name
 * @param queryParams - query parameters
 * @returns query options for getting a single list of kube resources
 */
export function kubeObjectListQuery<K extends KubeObject>(
  kubeObjectClass: KubeObjectClass,
  endpoint: KubeObjectEndpoint | undefined,
  namespace: string | undefined = '',
  cluster: string,
  queryParams: QueryParameters,
  refetchInterval?: number,
  asTable = false
): QueryObserverOptions<ListResponse<K> | undefined | null, ApiError> {
  const configuredSelector =
    loadClusterSettings(cluster).allowedNamespacesSelector?.trim() || undefined;
  const isResolvingAllowedNamespaces =
    configuredSelector !== undefined && queryParams.labelSelector?.trim() === configuredSelector;

  if (
    kubeObjectClass.kind === 'Namespace' &&
    kubeObjectClass.apiGroupName === undefined &&
    !isResolvingAllowedNamespaces &&
    hasAllowedNamespacesRestriction(cluster)
  ) {
    return allowedNamespaceListQuery<K>(kubeObjectClass, cluster, queryParams, refetchInterval);
  }

  return {
    placeholderData: null,
    refetchInterval,
    retry: kubeRequestRetry,
    queryKey: [
      'kubeObject',
      'list',
      kubeObjectClass.apiVersion,
      kubeObjectClass.apiName,
      cluster,
      namespace,
      ...(kubeObjectClass.apiEndpoint?.apiInfo.length > 1
        ? [getResourceIdentity(endpoint, kubeObjectClass)]
        : []),
      queryParams,
      ...(asTable ? ['Table'] : []),
    ],
    queryFn: async ({ signal } = {} as any) => {
      // If no valid endpoint is passed, don't make the request
      if (!endpoint) return;
      const watchVisibilityGeneration = getResourceWatchVisibility().generation;

      try {
        const requestTable =
          asTable && kubeObjectClass.kind === 'Secret' && endpoint.resource === 'secrets';
        const fetchResponse = await clusterFetch(
          makeUrl([KubeObjectEndpoint.toUrl(endpoint!, namespace)], queryParams),
          {
            cluster,
            signal,
            ...(requestTable && {
              headers: {
                Accept: 'application/json;as=Table;g=meta.k8s.io;v=v1,application/json;q=0.9',
              },
            }),
          }
        );
        const result: any = await fetchResponse.json();
        let list: KubeList<any> = result;
        if (requestTable && result.kind === 'Table') {
          // Table rows carry metadata and printable Type/Data cells, not secret values.
          // The Accept header lets servers without Table support return an ordinary SecretList.
          const typeIndex =
            result.columnDefinitions?.findIndex((col: { name: string }) => col.name === 'Type') ??
            -1;
          const dataIndex =
            result.columnDefinitions?.findIndex((col: { name: string }) => col.name === 'Data') ??
            -1;
          if (
            typeIndex < 0 ||
            dataIndex < 0 ||
            !Array.isArray(result.rows) ||
            result.rows.some(
              (row: any) =>
                !row.object?.metadata ||
                typeof row.cells?.[typeIndex] !== 'string' ||
                !Number.isInteger(Number(row.cells?.[dataIndex]))
            )
          ) {
            throw new ApiError('Secret Table response lacks expected columns or metadata');
          }
          list = {
            kind: 'SecretList',
            apiVersion: 'v1',
            metadata: result.metadata,
            items: result.rows.map((row: any) => ({
              apiVersion: 'v1',
              kind: 'Secret',
              metadata: row.object.metadata,
              type: row.cells[typeIndex],
              dataCount: Number(row.cells[dataIndex]),
              data: {},
            })),
          };
        }
        const kind = list.kind.replace(/List$/, '');
        const apiVersion = list.apiVersion;
        list.items = list.items.map(item => {
          // managedFields are not shown in list views and can be several KB per
          // object. Drop them to keep memory proportional to what's rendered.
          if (item.metadata?.managedFields) {
            delete item.metadata.managedFields;
          }
          // Mutate kind/apiVersion in-place to avoid cloning the whole pod JSON.
          item.kind = kind;
          item.apiVersion = apiVersion;
          const itm = new kubeObjectClass(item);
          itm.cluster = cluster;
          return itm;
        });

        const response: ListResponse<K> = {
          list: list as KubeList<K>,
          cluster,
          namespace,
          watchResourceVersion: list.metadata.resourceVersion,
          watchVisibilityGeneration,
        };

        return response;
      } catch (e) {
        // Rethrow error with cluster and namespace information
        if (e instanceof ApiError) {
          e.cluster = cluster;
          e.namespace = namespace;
        }
        throw e;
      }
    },
  };
}

/**
 * Accepts a list of lists to watch.
 * Upon receiving update it will modify query data for list query
 */
export function useWatchKubeObjectLists<K extends KubeObject>({
  kubeObjectClass,
  endpointByCluster = {},
  lists,
  queryParams,
  watchQueryParams,
}: {
  /** KubeObject class of the watched resource list */
  kubeObjectClass: (new (...args: any) => K) & typeof KubeObject<any>;
  /** Query parameters for the WebSocket connection URL */
  queryParams?: QueryParameters;
  /** Query parameters for the WebSocket URL. Defaults to queryParams. */
  watchQueryParams?: QueryParameters;
  /** Kube resource API endpoint information, per cluster */
  endpointByCluster?: Record<string, KubeObjectEndpoint | undefined>;
  /** Which clusters and namespaces to watch */
  lists: Array<{ cluster: string; namespace?: string; resourceVersion: string }>;
}) {
  const multiplexerEnabled = getWebsocketMultiplexerEnabled();

  const watchErrors = useWatchKubeObjectListsMultiplexed({
    kubeObjectClass,
    endpointByCluster,
    lists: multiplexerEnabled ? lists : [],
    queryParams: multiplexerEnabled ? queryParams : undefined,
    watchQueryParams: multiplexerEnabled ? watchQueryParams : undefined,
    enabled: multiplexerEnabled,
  });

  const legacyErrors = useWatchKubeObjectListsLegacy({
    kubeObjectClass,
    endpointByCluster,
    lists: !multiplexerEnabled ? lists : [],
    queryParams: !multiplexerEnabled ? queryParams : undefined,
    watchQueryParams: !multiplexerEnabled ? watchQueryParams : undefined,
    enabled: !multiplexerEnabled,
  });
  return multiplexerEnabled ? watchErrors : legacyErrors;
}

/**
 * Watches Kubernetes resource lists using multiplexed WebSocket connections.
 * Efficiently manages subscriptions and updates to prevent unnecessary re-renders
 * and WebSocket reconnections.
 *
 * @template K - Type extending KubeObject for the resources being watched
 * @param kubeObjectClass - Class constructor for the Kubernetes resource type
 * @param endpointByCluster - API endpoint information for the resource, per cluster
 * @param lists - Array of cluster, namespace, and resourceVersion combinations to watch
 * @param queryParams - Optional query parameters for the WebSocket URL
 */
function useWatchKubeObjectListsMultiplexed<K extends KubeObject>({
  kubeObjectClass,
  endpointByCluster = {},
  lists,
  queryParams,
  watchQueryParams,
  enabled = true,
}: {
  kubeObjectClass: (new (...args: any) => K) & typeof KubeObject<any>;
  endpointByCluster?: Record<string, KubeObjectEndpoint | undefined>;
  lists: Array<{ cluster: string; namespace?: string; resourceVersion: string }>;
  queryParams?: QueryParameters;
  watchQueryParams?: QueryParameters;
  enabled?: boolean;
}): ApiError[] {
  const client = useQueryClient();
  useEffect(() => registerIdentityQueryClient(client), [client]);
  const [watchErrors, setWatchErrors] = useState<Record<string, ApiError>>({});
  const endpointFor = useCallback(
    (cluster: string) => endpointByCluster[cluster],
    [endpointByCluster]
  );
  // Track the latest resource versions to prevent duplicate updates
  const latestResourceVersions = useRef<Record<string, string>>({});

  // Stabilize queryParams to prevent unnecessary effect triggers
  // Only update when the stringified params change
  const stableQueryParamsKey = enabled ? JSON.stringify(queryParams) : '__disabled__';
  const stableWatchQueryParamsKey = enabled
    ? JSON.stringify(watchQueryParams ?? queryParams)
    : '__disabled__';
  /* eslint-disable react-hooks/exhaustive-deps -- Query params are intentionally stabilized by their JSON keys. */
  const stableQueryParams = useMemo(() => queryParams, [stableQueryParamsKey]);
  const stableWatchQueryParams = useMemo(
    () => watchQueryParams ?? queryParams,
    [stableWatchQueryParamsKey]
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  // Create stable connection URLs for each list
  // Updates only when endpoint, lists, or stableQueryParams change
  const connections = useMemo(() => {
    if (!enabled) {
      return [];
    }

    return lists.flatMap(list => {
      const listEndpoint = endpointFor(list.cluster);
      if (!listEndpoint) {
        return [];
      }
      const key = `${list.cluster}:${list.namespace || ''}`;

      // Always use the latest resource version from the server
      latestResourceVersions.current[key] = list.resourceVersion;

      // Construct WebSocket URL with current parameters
      return [
        {
          url: makeUrl([KubeObjectEndpoint.toUrl(listEndpoint, list.namespace)], {
            ...stableWatchQueryParams,
            watch: 1,
            resourceVersion: latestResourceVersions.current[key],
          }),
          cluster: list.cluster,
          namespace: list.namespace,
          resourceVersion: list.resourceVersion,
        },
      ];
    });
  }, [enabled, endpointFor, lists, stableWatchQueryParams]);

  // Create stable update handler to process WebSocket messages
  // Re-create only when dependencies change
  const handleUpdate = useCallback(
    (update: any, cluster: string, namespace: string | undefined, watchResourceVersion: string) => {
      const clusterEndpoint = endpointFor(cluster);
      if (!update || typeof update !== 'object' || !clusterEndpoint) {
        return;
      }

      const key = `${cluster}:${namespace || ''}`;

      const queryKey = kubeObjectListQuery<K>(
        kubeObjectClass,
        clusterEndpoint,
        namespace,
        cluster,
        stableQueryParams ?? {}
      ).queryKey;

      const response = client.getQueryData<ListResponse<K>>(queryKey);
      if (
        response?.watchResourceVersion &&
        response.watchResourceVersion !== watchResourceVersion
      ) {
        return;
      }

      // Update resource version only after accepting an event from the current snapshot.
      if (update.object?.metadata?.resourceVersion) {
        latestResourceVersions.current[key] = update.object.metadata.resourceVersion;
      }

      // The watch's resource version expired, so it cannot report what changed since, such
      // as deletions. List again to replace the cached list; the watch then resumes from it.
      if (update.type === 'ERROR' && update.object?.code === 410) {
        client.invalidateQueries({ queryKey });
        return;
      }

      // Update React Query cache with new data
      client.setQueryData(queryKey, (oldResponse: ListResponse<any> | undefined | null) => {
        if (!oldResponse) {
          return undefined;
        }

        const newList = KubeList.applyUpdate(oldResponse.list, update, kubeObjectClass, cluster);

        // Only update if the list actually changed
        if (newList === oldResponse.list) {
          return undefined;
        }

        return { ...oldResponse, list: newList };
      });
    },
    [client, endpointFor, kubeObjectClass, stableQueryParams]
  );

  // Set up WebSocket subscriptions
  useEffect(() => {
    if (!enabled || connections.length === 0) {
      return;
    }

    let disposed = false;
    const controller = new AbortController();
    const cleanups: (() => void)[] = [];
    const resumeWatchByQueryHash = new Map<string, (version: string) => void>();

    // Create subscriptions for each connection
    const activeKeys = new Set(
      connections.map(({ url, cluster }) => JSON.stringify([cluster, url]))
    );
    setWatchErrors(previous => {
      const current = Object.entries(previous).filter(([key]) => activeKeys.has(key));
      return current.length === Object.keys(previous).length
        ? previous
        : Object.fromEntries(current);
    });
    connections.forEach(({ url, cluster, namespace, resourceVersion }) => {
      const parsedUrl = new URL(url, BASE_WS_URL);
      const query = parsedUrl.search.slice(1);
      const endpoint = endpointFor(cluster)!;
      const { queryKey } = kubeObjectListQuery(
        kubeObjectClass,
        endpoint,
        namespace,
        cluster,
        stableQueryParams ?? {}
      );
      const { queryHash } = client.defaultQueryOptions({ queryKey });
      resumeWatchByQueryHash.set(queryHash, version => {
        if (version === resourceVersion) {
          WebSocketManager.resumeWatchAfterSnapshot(cluster, parsedUrl.pathname, query);
        }
      });
      const key = JSON.stringify([cluster, url]);
      const onError = (error: Error) => {
        if (!disposed)
          setWatchErrors(previous => ({
            ...previous,
            [key]: new ApiError(error.message, { cluster, namespace }),
          }));
      };
      const onReady = () => {
        if (!disposed)
          setWatchErrors(previous => {
            if (!previous[key]) return previous;
            const current = { ...previous };
            delete current[key];
            return current;
          });
      };

      // Subscribe to WebSocket updates
      WebSocketManager.subscribe(
        cluster,
        parsedUrl.pathname,
        query,
        update => {
          if (!disposed) handleUpdate(update, cluster, namespace, resourceVersion);
        },
        onError,
        { retryWatch: true, onReady, signal: controller.signal }
      ).then(cleanup => {
        if (disposed) cleanup();
        else cleanups.push(cleanup);
      }, onError);
    });

    // A successful network LIST can return the same cursor. In that case React
    // keeps the subscription, but a reconnected transport may still need to open it.
    const unsubscribeSnapshots = client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual)
        return;
      const data = event.action.data as ListResponse<K> | null | undefined;
      if (data?.watchResourceVersion) {
        resumeWatchByQueryHash.get(event.query.queryHash)?.(data.watchResourceVersion);
      }
    });

    // Cleanup subscriptions when effect re-runs or unmounts
    return () => {
      disposed = true;
      controller.abort();
      unsubscribeSnapshots();
      cleanups.forEach(cleanup => cleanup());
      // Other observers still need the shared opening cursor. Once the last
      // observer detaches, a cached remount can begin at the last applied event.
      queueMicrotask(() => {
        const cache = client.getQueryCache();
        for (const { cluster, namespace } of connections) {
          const clusterEndpoint = endpointFor(cluster);
          if (!clusterEndpoint) {
            continue;
          }
          const { queryKey } = kubeObjectListQuery(
            kubeObjectClass,
            clusterEndpoint,
            namespace,
            cluster,
            stableQueryParams ?? {}
          );
          const cached = cache.find<ListResponse<K>>({ queryKey, exact: true });
          if (
            !cached ||
            cached.getObserversCount() > 0 ||
            cached.state.status !== 'success' ||
            cached.state.isInvalidated
          )
            continue;
          const previous = cached.state.data;
          const version = previous?.list.metadata.resourceVersion;
          if (!previous || previous.watchResourceVersion === version) continue;
          client.setQueryData<ListResponse<K>>(
            queryKey,
            { ...previous, watchResourceVersion: version },
            { updatedAt: cached.state.dataUpdatedAt }
          );
        }
      });
    };
  }, [client, connections, enabled, endpointFor, handleUpdate, kubeObjectClass, stableQueryParams]);

  return connections
    .map(({ url, cluster }) => watchErrors[JSON.stringify([cluster, url])])
    .filter(Boolean);
}

/**
 * Accepts a list of lists to watch.
 * Upon receiving update it will modify query data for list query
 * @param kubeObjectClass - KubeObject class of the watched resource list
 * @param endpointByCluster - Kube resource API endpoint information, per cluster
 * @param lists - Which clusters and namespaces to watch
 * @param queryParams - Query parameters for the WebSocket connection URL
 */
function useWatchKubeObjectListsLegacy<K extends KubeObject>({
  kubeObjectClass,
  endpointByCluster = {},
  lists,
  queryParams,
  watchQueryParams,
  enabled = true,
}: {
  /** KubeObject class of the watched resource list */
  kubeObjectClass: (new (...args: any) => K) & typeof KubeObject<any>;
  /** Query parameters for the WebSocket connection URL */
  queryParams?: QueryParameters;
  /** Query parameters for the WebSocket URL. Defaults to queryParams. */
  watchQueryParams?: QueryParameters;
  /** Kube resource API endpoint information, per cluster */
  endpointByCluster?: Record<string, KubeObjectEndpoint | undefined>;
  /** Which clusters and namespaces to watch */
  lists: Array<{ cluster: string; namespace?: string; resourceVersion: string }>;
  enabled?: boolean;
}): ApiError[] {
  const client = useQueryClient();
  useEffect(() => registerIdentityQueryClient(client), [client]);
  const endpointFor = useCallback(
    (cluster: string) => endpointByCluster[cluster],
    [endpointByCluster]
  );
  const hasAnyEndpoint = Object.values(endpointByCluster).some(Boolean);

  const stableQueryParamsKey = enabled ? JSON.stringify(queryParams) : '__disabled__';
  const stableWatchQueryParamsKey = enabled
    ? JSON.stringify(watchQueryParams ?? queryParams)
    : '__disabled__';
  const scopeKey = JSON.stringify(lists.map(({ cluster, namespace }) => [cluster, namespace]));
  /* eslint-disable react-hooks/exhaustive-deps -- Cache updates do not repin opening cursors; network snapshots below do. */
  const stableLists = useMemo(() => lists, [scopeKey]);
  const stableQueryParams = useMemo(() => queryParams, [stableQueryParamsKey]);
  const stableWatchQueryParams = useMemo(
    () => watchQueryParams ?? queryParams,
    [stableWatchQueryParamsKey]
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  const entries = useMemo(() => {
    if (!enabled) return [];
    return stableLists.flatMap(({ cluster, namespace, resourceVersion }) => {
      const clusterEndpoint = endpointFor(cluster);
      if (!clusterEndpoint) return [];
      const queryOptions = kubeObjectListQuery<K>(
        kubeObjectClass,
        clusterEndpoint,
        namespace,
        cluster,
        stableQueryParams ?? {}
      );
      const queryKey = queryOptions.queryKey!;
      const recoveryOwner = client.getQueryCache().build(client, { ...queryOptions, queryKey });
      return [
        {
          cluster,
          namespace,
          resourceVersion,
          queryOptions,
          queryKey,
          recoveryOwner,
          stateKey: ['legacy-list-watch', ...queryKey],
        },
      ];
    });
  }, [client, enabled, endpointFor, stableLists, kubeObjectClass, stableQueryParams]);

  interface WatchState {
    expired: boolean;
    expiredResourceVersion?: string;
    error?: ApiError;
    generation: number;
    resourceVersion: string;
  }
  const states = useQueries({
    queries: entries.map<QueryObserverOptions<WatchState, ApiError>>(entry => ({
      queryKey: entry.stateKey,
      enabled: false,
      queryFn: skipToken,
      gcTime: 0,
      initialData: (): WatchState => ({
        expired: false,
        generation: 0,
        // The cluster and namespace can stay the same across a selector change.
        resourceVersion:
          client.getQueryData<ListResponse<K>>(entry.queryKey)?.list.metadata.resourceVersion ??
          entry.resourceVersion,
      }),
    })),
  });

  useEffect(() => {
    const scopes = new Map(entries.map(entry => [hashKey(entry.queryKey), entry]));
    return client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual)
        return;
      const entry = scopes.get(event.query.queryHash);
      if (!entry) return;
      const current = client.getQueryData<WatchState>(entry.stateKey);
      const snapshot = client.getQueryData<ListResponse<K>>(entry.queryKey);
      if (!current || !snapshot) return;
      const resourceVersion = snapshot.list.metadata.resourceVersion;
      if (
        current.expiredResourceVersion !== undefined &&
        (!resourceVersion || resourceVersion === current.expiredResourceVersion)
      ) {
        // Reopening at the rejected cursor can make every 410 immediately trigger another LIST.
        client.setQueryData<WatchState>(entry.stateKey, {
          ...current,
          error: new ApiError(
            'Kubernetes watch could not resume because the list snapshot is out of date',
            {
              cluster: entry.cluster,
              namespace: entry.namespace,
            }
          ),
        });
        return;
      }
      client.setQueryData<WatchState>(entry.stateKey, {
        ...current,
        expired: false,
        expiredResourceVersion: undefined,
        generation: current.generation + 1,
        resourceVersion,
      });
    });
  }, [client, entries]);

  // Error notifications must not recreate a stopped connection and reset its retry cycle.
  const connectionStateKey = JSON.stringify(
    states.map(({ data }) => (data ? [data.expired, data.generation, data.resourceVersion] : null))
  );
  /* eslint-disable react-hooks/exhaustive-deps -- Error-only state changes leave connection callbacks stable. */
  const connectionStates = useMemo(() => states.map(({ data }) => data), [connectionStateKey]);
  /* eslint-enable react-hooks/exhaustive-deps */

  const connections = useMemo(() => {
    return entries.flatMap((entry, index) => {
      const clusterEndpoint = endpointFor(entry.cluster);
      const state = connectionStates[index];
      if (
        !clusterEndpoint ||
        !state ||
        state.expired ||
        client.getQueryData<ListResponse<K>>(entry.queryKey)?.list.metadata.continue
      )
        return [];
      const { cluster, namespace, stateKey, queryKey, queryOptions } = entry;
      const makeWatchUrl = (version: string) =>
        makeUrl([KubeObjectEndpoint.toUrl(clusterEndpoint, namespace)], {
          ...stableWatchQueryParams,
          watch: 1,
          resourceVersion: version,
        });
      const currentState = () => {
        const current = client.getQueryData<WatchState>(stateKey);
        return current?.generation === state.generation ? current : undefined;
      };
      const suspend = (expiredResourceVersion?: string) => {
        const current = currentState();
        if (!current || current.expired) return false;
        client.setQueryData<WatchState>(stateKey, {
          ...current,
          expired: true,
          expiredResourceVersion,
        });
        return true;
      };
      const refreshSnapshot = async (expiredResourceVersion?: string) => {
        if (!suspend(expiredResourceVersion)) return;
        try {
          await client.invalidateQueries({ queryKey, exact: true, refetchType: 'none' });
          await client.fetchQuery({ ...queryOptions, staleTime: 0 });
        } catch (error) {
          const current = currentState();
          if (current) {
            client.setQueryData<WatchState>(stateKey, {
              ...current,
              error: toPaginationApiError(error, cluster, namespace),
            });
          }
          throw error;
        }
      };
      return [
        {
          cluster,
          url: makeWatchUrl(state.resourceVersion),
          recoveryOwner: entry.recoveryOwner,
          generation: state.generation,
          reconnectUrl: () =>
            makeWatchUrl(
              client.getQueryData<ListResponse<K>>(queryKey)?.list.metadata.resourceVersion ??
                state.resourceVersion
            ),
          onError(error: Error) {
            const current = currentState();
            if (!current) return;
            client.setQueryData<WatchState>(stateKey, {
              ...current,
              error: toPaginationApiError(error, cluster, namespace),
            });
          },
          onReady() {
            const current = currentState();
            if (current?.error && !current.expired) {
              client.setQueryData<WatchState>(stateKey, { ...current, error: undefined });
            }
          },
          onRecoveryNeeded: refreshSnapshot,
          onMessage(update: KubeListUpdateEvent<K>) {
            const current = currentState();
            if (!current || current.expired) return;
            if (
              update.type === 'ERROR' &&
              update.object &&
              'code' in update.object &&
              update.object.code === 410
            ) {
              const expiredResourceVersion =
                client.getQueryData<ListResponse<K>>(queryKey)?.list.metadata.resourceVersion ??
                state.resourceVersion;
              void refreshSnapshot(expiredResourceVersion).catch(error => {
                if (currentState())
                  console.error('Failed to recover expired Kubernetes watch:', error);
              });
              return;
            }
            client.setQueryData<ListResponse<KubeObject>>(queryKey, previous => {
              if (!previous) return undefined;
              const list = KubeList.applyUpdate(previous.list, update, kubeObjectClass, cluster);
              return list === previous.list ? undefined : { ...previous, list };
            });
          },
        },
      ];
    });
  }, [client, connectionStates, endpointFor, entries, kubeObjectClass, stableWatchQueryParams]);

  useWebSockets<KubeListUpdateEvent<K>>({
    enabled: enabled && hasAnyEndpoint,
    connections,
  });
  return states.flatMap(({ data }) => (data?.error ? [data.error] : []));
}

/**
 * Creates multiple requests to list Kube objects
 * Handles multiple clusters, namespaces and allowed namespaces
 *
 * @param clusters - list of clusters
 * @param getAllowedNamespaces -  function to get allowed namespaces for a cluster
 * @param isResourceNamespaced - if the resource is namespaced
 * @param requestedNamespaces - requested namespaces(optional)
 * @param hasAllowedNamespacesRestriction - checks whether each cluster has an active restriction
 *
 * @returns list of requests for clusters and appropriate namespaces
 */
export function makeListRequests(
  clusters: string[],
  getAllowedNamespaces: (cluster: string | null) => string[],
  isResourceNamespaced: boolean,
  requestedNamespaces: string[] = [],
  hasAllowedNamespacesRestriction: (cluster: string) => boolean = () => false
): Array<{ cluster: string; namespaces?: string[] }> {
  return clusters.flatMap(cluster => {
    const allowedNamespaces = getAllowedNamespaces(cluster);

    if (
      isResourceNamespaced &&
      allowedNamespaces.length === 0 &&
      hasAllowedNamespacesRestriction(cluster)
    ) {
      return [];
    }

    let namespaces = requestedNamespaces.length > 0 ? requestedNamespaces : allowedNamespaces;

    if (allowedNamespaces.length) {
      namespaces = namespaces.filter(ns => allowedNamespaces.includes(ns));
      if (isResourceNamespaced && namespaces.length === 0) {
        return [];
      }
    }

    return { cluster, namespaces: isResourceNamespaced ? namespaces : undefined };
  });
}

function withoutPaginationParams(queryParams: QueryParameters): QueryParameters {
  const params = { ...queryParams };
  delete params.continue;
  delete params.limit;
  return params;
}

export function getResourceIdentity(
  endpoint?: KubeObjectEndpoint | null,
  kubeObjectClass?: KubeObjectClass | (new (...args: any) => any)
): string {
  if (endpoint) {
    const groupPrefix = endpoint.group ? `${endpoint.group}/` : '';
    return `${groupPrefix}${endpoint.version || ''}/${endpoint.resource || ''}`;
  }
  const objectClass = kubeObjectClass as any;
  return objectClass
    ? `${objectClass.apiVersion || ''}/${objectClass.apiName || objectClass.kind || ''}`
    : '';
}

/**
 * Generates a stable, canonical query string key from query parameters for Kubernetes watches.
 * Excludes pagination parameters (continue, limit), watch mechanics (watch, resourceVersion),
 * and undefined or empty values. Sorts keys alphabetically to guarantee order invariance.
 *
 * @param queryParams - The query parameters object to canonicalize
 * @returns A sorted, URL-encoded query string representing the watch stream identity
 */
export function getWatchQueryParamsKey(queryParams?: QueryParameters): string {
  if (!queryParams) {
    return '';
  }

  const params = new URLSearchParams();
  const sortedKeys = Object.keys(queryParams).sort();

  for (const key of sortedKeys) {
    if (key === 'continue' || key === 'limit' || key === 'resourceVersion' || key === 'watch') {
      continue;
    }
    const val = (queryParams as Record<string, any>)[key];
    if (val !== undefined && val !== '') {
      params.set(key, String(val));
    }
  }

  params.sort();
  return params.toString();
}

function getListRequestCount(requests: Array<{ cluster: string; namespaces?: string[] }>) {
  return requests.reduce(
    (count, request) => count + Math.max(request.namespaces?.length ?? 1, 1),
    0
  );
}

type ListRequest = { cluster: string; namespace?: string };

function flattenListRequests(
  requests: Array<{ cluster: string; namespaces?: string[] }>
): ListRequest[] {
  return requests.flatMap<ListRequest>(({ cluster, namespaces }) =>
    namespaces && namespaces.length > 0
      ? namespaces.map(namespace => ({ cluster, namespace }))
      : [{ cluster }]
  );
}

/**
 * Whether a currently-watched list is still covered by one of the given requests.
 *
 * An empty-string namespace is a real, valid value: it means "all namespaces" for a
 * namespaced resource, and it is what a request with no namespace filter produces.
 * Because it is falsy, matching it against a request's namespace list needs an
 * explicit undefined check rather than a truthiness check, or the watch entry is
 * dropped every render and immediately re-added, looping setState (see 9542b5cb5).
 * The unfiltered branch keeps the falsy check on purpose, so a watch on '' still
 * matches a request that asks for no particular namespace.
 */
export function isWatchedListStillRequested(
  watching: { cluster: string; namespace?: string },
  requests: Array<{ cluster: string; namespaces?: string[] }>
): boolean {
  return requests.some(request => {
    if (watching.cluster !== request?.cluster) return false;
    return !request.namespaces?.length
      ? !watching.namespace
      : watching.namespace !== undefined && request.namespaces.includes(watching.namespace);
  });
}

function getPositiveLimit(queryParams: QueryParameters): number | undefined {
  const limit = Number(queryParams.limit);

  if (!queryParams.limit || !Number.isFinite(limit) || limit <= 0) {
    return undefined;
  }

  return Math.floor(limit);
}

function getPerRequestQueryParams(
  queryParams: QueryParameters,
  requests: Array<{ cluster: string; namespaces?: string[] }>
): QueryParameters {
  const requestCount = getListRequestCount(requests);
  const limit = getPositiveLimit(queryParams);

  if (!limit || requestCount <= 1) {
    return queryParams;
  }

  return {
    ...queryParams,
    limit: requestCount > limit ? 1 : Math.floor(limit / requestCount),
  };
}

/**
 * Returns a combined list of Kubernetes objects and watches for changes from the clusters given.
 *
 * @param param - request paramaters
 * @returns Combined list of Kubernetes resources
 */
export function useKubeObjectList<K extends KubeObject>({
  requests,
  kubeObjectClass,
  queryParams,
  watch = true,
  refetchInterval,
  asTable = false,
  emptyWhenNoRequests = false,
}: {
  requests: Array<{ cluster: string; namespaces?: string[] }>;
  /** Class to instantiate the object with */
  kubeObjectClass: (new (...args: any) => K) & typeof KubeObject<any>;
  queryParams?: QueryParameters;
  /** Watch for updates @default true */
  watch?: boolean;
  /** How often to refetch the list. Won't refetch by default. Disables watching if set. */
  refetchInterval?: number;
  /** Request a compact Kubernetes Table for this list only. */
  asTable?: boolean;
  /** Return an empty list instead of a loading state when requests were intentionally suppressed. */
  emptyWhenNoRequests?: boolean;
}): [Array<K> | null, ApiError | null] &
  QueryListResponse<Array<ListResponse<K> | undefined | null>, K, ApiError> & {
    /** Oldest successful query update in the combined list, or zero while unresolved. */
    dataUpdatedAt: number;
  } {
  const requestsKey = JSON.stringify(requests);
  /** The clusters to list, with the namespace candidates to probe each one with. */
  const { clusters, namespacesByCluster } = useMemo(() => {
    const byCluster = Object.create(null) as Record<string, string[] | undefined>;
    requests.forEach(request => {
      byCluster[request.cluster] = [
        ...new Set([...(byCluster[request.cluster] ?? []), ...(request.namespaces ?? [])]),
      ];
    });
    return { clusters: Object.keys(byCluster), namespacesByCluster: byCluster };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by the serialized requests
  }, [requestsKey]);
  const queryClient = useQueryClient();

  // Every cluster resolves its own endpoint. Clusters do not have to serve the same
  // version of a resource, and a cluster that serves none of them has to report that
  // for itself instead of emptying the list for the others.
  const { endpointByCluster, errorByCluster } = useClusterEndpoints(
    requests.length === 0 ? [] : kubeObjectClass.apiEndpoint.apiInfo,
    clusters,
    namespacesByCluster
  );

  const endpointFor = useCallback(
    (cluster: string) => endpointByCluster[cluster],
    [endpointByCluster]
  );
  /** The resource identity a cluster's lists and watches are booked under. */
  const resourceKeyFor = useCallback(
    (cluster: string) => getResourceIdentity(endpointByCluster[cluster], kubeObjectClass),
    [endpointByCluster, kubeObjectClass]
  );
  /** A stable key over every cluster's resolved version, for memos and effects. */
  const endpointsKey = JSON.stringify(clusters.map(cluster => [cluster, resourceKeyFor(cluster)]));
  const endpointErrors = useMemo(
    () => clusters.map(cluster => errorByCluster[cluster]).filter((it): it is ApiError => !!it),
    [clusters, errorByCluster]
  );
  /** Whether a cluster is still probing, so the list is not settled yet. */
  const isResolvingEndpoints = clusters.some(
    cluster => !endpointByCluster[cluster] && !errorByCluster[cluster]
  );
  /** Whether no cluster serves any of the versions, which settles the list as empty. */
  const allEndpointsFailed =
    clusters.length > 0 && clusters.every(cluster => !!errorByCluster[cluster]);
  const queryParamsKey = JSON.stringify(
    queryParams
      ? Object.entries(queryParams)
          .sort(([a], [b]) => a.localeCompare(b))
          .filter(([, v]) => v !== undefined && v !== '')
      : null
  );
  const cleanedUpQueryParams = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(queryParams ?? {}).filter(([, value]) => value !== undefined && value !== '')
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryParamsKey is its canonical value key
    [queryParamsKey]
  );
  const listRequests = useMemo(() => flattenListRequests(requests), [requests]);
  const limit = getPositiveLimit(cleanedUpQueryParams);
  const initialListRequestCount =
    limit && listRequests.length > limit ? limit : listRequests.length;
  const [activeListRequestCount, setActiveListRequestCount] = useState(initialListRequestCount);
  const paginationInputKey = JSON.stringify([
    kubeObjectClass.apiName,
    kubeObjectClass.apiEndpoint.apiInfo,
    listRequests,
    cleanedUpQueryParams,
  ]);
  const resourceKeysByCluster = Object.fromEntries(
    clusters.map(cluster => [cluster, resourceKeyFor(cluster)])
  );

  useEffect(() => {
    setActiveListRequestCount(initialListRequestCount);
  }, [initialListRequestCount, paginationInputKey]);

  useEffect(() => {
    if (!limit) {
      return;
    }
    const activeEligibleCount = listRequests
      .slice(0, activeListRequestCount)
      .filter(({ cluster }) => !!endpointByCluster[cluster]).length;
    const targetEligibleCount = Math.min(
      limit,
      listRequests.filter(({ cluster }) => !!endpointByCluster[cluster]).length
    );
    if (activeEligibleCount >= targetEligibleCount) {
      return;
    }
    let eligibleCount = activeEligibleCount;
    let nextEnd = activeListRequestCount;
    while (nextEnd < listRequests.length && eligibleCount < targetEligibleCount) {
      if (endpointByCluster[listRequests[nextEnd].cluster]) {
        eligibleCount += 1;
      }
      nextEnd += 1;
    }
    if (nextEnd > activeListRequestCount) {
      setActiveListRequestCount(nextEnd);
    }
  }, [activeListRequestCount, endpointByCluster, limit, listRequests]);

  const activeListRequests = useMemo(
    () =>
      listRequests
        .slice(0, activeListRequestCount)
        .filter(({ cluster }) => !errorByCluster[cluster]),
    [activeListRequestCount, errorByCluster, listRequests]
  );
  const hasPendingListRequests = listRequests
    .slice(activeListRequestCount)
    .some(({ cluster }) => !errorByCluster[cluster]);
  const perRequestQueryParams = useMemo(
    () => getPerRequestQueryParams(cleanedUpQueryParams, requests),
    [cleanedUpQueryParams, requests]
  );

  const queries = useMemo(
    () =>
      activeListRequests.map(({ cluster, namespace }) => {
        const clusterEndpoint = endpointFor(cluster);
        const query = kubeObjectListQuery<K>(
          kubeObjectClass,
          clusterEndpoint,
          namespace,
          cluster,
          perRequestQueryParams,
          refetchInterval,
          asTable
        );
        const fetchList = query.queryFn;
        if (typeof fetchList === 'function') {
          query.queryFn = async context => {
            const cached = queryClient.getQueryData<ListResponse<K>>(query.queryKey!);
            const refreshCompleteList =
              watch &&
              !asTable &&
              !refetchInterval &&
              cached &&
              !cached.list.metadata.continue &&
              cached.watchVisibilityGeneration !== undefined &&
              cached.watchVisibilityGeneration !== getResourceWatchVisibility().generation;
            const snapshot = await fetchList(context);
            if (!refreshCompleteList || !snapshot) return snapshot;

            // Replace a previously watched collection only once every page is fresh.
            // A partial snapshot would drop loaded objects and disable its watch.
            while (snapshot.list.metadata.continue) {
              const fetchPage = kubeObjectListQuery<K>(
                kubeObjectClass,
                clusterEndpoint,
                namespace,
                cluster,
                { ...perRequestQueryParams, continue: snapshot.list.metadata.continue },
                refetchInterval,
                asTable
              ).queryFn;
              if (typeof fetchPage !== 'function') {
                throw new ApiError('Cannot refresh another page without a list query');
              }
              const page = await fetchPage(context);
              context.signal.throwIfAborted();
              if (!page) throw new ApiError('Missing page while refreshing resources');
              snapshot.list.items.push(...page.list.items);
              snapshot.list.metadata = page.list.metadata;
              snapshot.watchResourceVersion = page.watchResourceVersion;
            }
            return snapshot;
          };
        }
        // A cluster still probing keeps its result slot aligned with the requests and
        // asks for nothing until its own version is known. The query key is versioned
        // once multiple endpoints are possible, so a changed resolution cannot reuse
        // data or accept watch updates cached under the previous endpoint.
        return clusterEndpoint ? query : { ...query, enabled: false };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      activeListRequests,
      kubeObjectClass,
      endpointsKey,
      endpointFor,
      perRequestQueryParams,
      refetchInterval,
      asTable,
      queryClient,
      watch,
    ]
  );

  const query = useQueries({
    queries,
    combine(results) {
      const hasMore =
        hasPendingListRequests || results.some(result => !!result.data?.list?.metadata?.continue);
      const hasUnknownRemainingItemCount = results.some(
        result =>
          !!result.data?.list?.metadata?.continue &&
          result.data.list.metadata.remainingItemCount === undefined
      );

      // A cluster gets one request per allowed namespace, so group the results by cluster and
      // combine them, instead of letting the last namespace replace the others. Every request
      // counts, also the ones still loading or failed. A request still loading shows its
      // placeholder data, which React Query reports as a success, so isPlaceholderData is what
      // marks it as loading.
      const resultsByCluster = Object.create(null) as Record<string, typeof results>;
      results.forEach((result, index) => {
        const cluster = activeListRequests[index]?.cluster;
        if (cluster) {
          (resultsByCluster[cluster] ??= []).push(result);
        }
      });
      const clusterResults = Object.create(null) as Record<
        string,
        QueryListResponse<any, K, ApiError>
      >;
      Object.entries(resultsByCluster).forEach(([cluster, clusterQueryResults]) => {
        const withData = clusterQueryResults.filter(result => result.data);
        // A cluster only gets an entry once one of its namespaces has data, as before.
        if (withData.length === 0) {
          return;
        }
        const errors = [
          ...new Set(
            clusterQueryResults
              .map(result => result.error)
              .filter((error): error is ApiError => !!error)
          ),
        ];
        const isError = clusterQueryResults.some(result => result.isError);
        const isSuccess = clusterQueryResults.every(
          result => result.isSuccess && !result.isPlaceholderData
        );
        clusterResults[cluster] = {
          data: withData[0].data,
          error: errors[0] ?? null,
          errors: errors.length > 0 ? errors : null,
          isError,
          isFetching: clusterQueryResults.some(result => result.isFetching),
          isLoading: clusterQueryResults.some(
            result => result.isLoading || result.isPlaceholderData
          ),
          isSuccess,
          items: withData
            .flatMap(result => result.data?.list?.items ?? [])
            .filter(item => isObjectIdentityCurrent(item, cluster)),
          status: isError ? 'error' : isSuccess ? 'success' : 'pending',
          hasCompleteSnapshot: clusterQueryResults.every(
            result => result.data !== null && result.data !== undefined
          ),
          isPartial: withData.some(result => result.data?.incomplete === true),
        };
      });

      return {
        data: results.map(result => result.data),
        dataUpdatedAt: results.reduce(
          (oldest, result) => Math.min(oldest, result.dataUpdatedAt),
          results[0]?.dataUpdatedAt ?? 0
        ),
        clusterResults,
        items:
          emptyWhenNoRequests && results.length === 0
            ? []
            : results.every(result => result.data === null)
            ? null
            : results
                .flatMap(result => result?.data?.list?.items ?? [])
                .filter(item => isObjectIdentityCurrent(item, (item as KubeObject).cluster)),
        errors: results.map(result => result.error).filter(Boolean),
        isError: results.some(result => result.isError),
        isLoading: results.some(result => result.isLoading),
        isFetching: results.some(result => result.isFetching),
        isSuccess: results.every(result => result.isSuccess),
        isPartial: results.some(result => result.data?.incomplete === true),
        // Whether any result set has more items available via pagination.
        hasMore,
        remainingItemCount:
          hasPendingListRequests || hasUnknownRemainingItemCount
            ? undefined
            : results.reduce(
                (sum, result) => sum + (result.data?.list?.metadata?.remainingItemCount ?? 0),
                0
              ),
      };
    },
  });

  // Don't watch when results are paginated — the watch stream would deliver events
  // for resources outside our fetched page, causing the list to grow unboundedly.
  const shouldWatch = watch && !asTable && !refetchInterval && !query.isLoading && !query.hasMore;
  const multiplexerEnabled = getWebsocketMultiplexerEnabled();
  const { paused, generation: visibilityGeneration } = useResourceWatchVisibility();

  useEffect(() => {
    if (paused || !shouldWatch || visibilityGeneration === 0) return;
    queries.forEach(({ queryKey, enabled }, index) => {
      const snapshot = query.data[index];
      if (
        queryKey &&
        enabled !== false &&
        snapshot &&
        !snapshot.skipWatch &&
        (snapshot.watchVisibilityGeneration ?? visibilityGeneration) !== visibilityGeneration
      ) {
        refreshWatchOnResume(queryClient, queryKey, visibilityGeneration);
      }
    });
  }, [paused, shouldWatch, visibilityGeneration, queries, query.data, queryClient]);

  const watchScope = hashKey([resourceKeysByCluster, perRequestQueryParams, visibilityGeneration]);
  const [listsScope, setListsScope] = useState(watchScope);
  const [listsToWatch, setListsToWatch] = useState<
    { cluster: string; namespace?: string; resourceVersion: string }[]
  >([]);

  useEffect(() => {
    setListsScope(watchScope);
    setListsToWatch(currentListsToWatch => {
      if (!shouldWatch && listsScope !== watchScope) return [];
      const keptListsToWatch = currentListsToWatch.filter(watching =>
        isWatchedListStillRequested(watching, requests)
      );

      if (!shouldWatch) {
        return keptListsToWatch.length === currentListsToWatch.length
          ? currentListsToWatch
          : keptListsToWatch;
      }

      const nextListsToWatch = query.data
        .filter(
          data =>
            data &&
            !data.skipWatch &&
            (data.watchVisibilityGeneration ?? visibilityGeneration) === visibilityGeneration
        )
        .map(data => ({
          cluster: data!.cluster,
          namespace: data!.namespace,
          resourceVersion: multiplexerEnabled
            ? data!.watchResourceVersion ?? data!.list.metadata.resourceVersion
            : data!.list.metadata.resourceVersion,
        }));

      if (
        nextListsToWatch.length === currentListsToWatch.length &&
        nextListsToWatch.every((nextList, index) => {
          const currentList = currentListsToWatch[index];
          return (
            currentList.cluster === nextList.cluster &&
            currentList.namespace === nextList.namespace &&
            currentList.resourceVersion === nextList.resourceVersion
          );
        })
      ) {
        return currentListsToWatch;
      }

      return nextListsToWatch;
    });
  }, [
    query.data,
    requests,
    shouldWatch,
    multiplexerEnabled,
    watchScope,
    listsScope,
    visibilityGeneration,
  ]);

  const subscriptionErrors = useWatchKubeObjectLists({
    lists: shouldWatch && !paused && listsScope === watchScope ? listsToWatch : [],
    endpointByCluster,
    kubeObjectClass,
    queryParams: perRequestQueryParams,
    watchQueryParams: withoutPaginationParams(perRequestQueryParams),
  });

  const [paginationError, setPaginationError] = useState<ApiError | null>(null);
  const paginationQueryKey = JSON.stringify(queries.map(q => q.queryKey));
  useEffect(() => {
    setPaginationError(null);
  }, [paginationQueryKey]);

  const errors = [
    ...endpointErrors,
    ...new Set([...query.errors, paginationError].filter(it => it !== null)),
  ];
  const error = endpointErrors[0] ?? paginationError ?? query.errors.find(Boolean) ?? null;
  // A failed recovery LIST can already be the same error reported by the query.
  const watchErrors = [...new Set(subscriptionErrors)].filter(
    warning => !endpointErrors.includes(warning) && !errors.includes(warning)
  );
  const clusterResults = watchErrors.length ? { ...query.clusterResults } : query.clusterResults;
  for (const warning of watchErrors) {
    const cluster = warning.cluster;
    if (!cluster || !clusterResults[cluster]) continue;
    const result = clusterResults[cluster];
    clusterResults[cluster] = { ...result, watchErrors: [...(result.watchErrors ?? []), warning] };
  }

  useEffect(() => registerIdentityQueryClient(queryClient), [queryClient]);
  const loadMorePromiseRef = useRef<Promise<void> | null>(null);
  const paginationAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const abortPagination = (event: Event) => {
      const cluster = (event as CustomEvent<{ cluster?: string }>).detail?.cluster;
      if (!cluster || listRequests.some(request => request.cluster === cluster)) {
        paginationAbortRef.current?.abort();
      }
    };
    window.addEventListener(IDENTITY_RESET_EVENT, abortPagination);
    return () => window.removeEventListener(IDENTITY_RESET_EVENT, abortPagination);
  }, [listRequests]);

  const loadMore = useCallback(async () => {
    if (clusters.every(cluster => !endpointFor(cluster))) return;

    if (loadMorePromiseRef.current) {
      return loadMorePromiseRef.current;
    }

    const paginationAbort = new AbortController();
    paginationAbortRef.current = paginationAbort;
    loadMorePromiseRef.current = (async () => {
      setPaginationError(null);

      if (hasPendingListRequests) {
        const targetAdditionalRequests = limit ?? listRequests.length;
        let additionalRequests = 0;
        let nextListRequestCount = activeListRequestCount;
        while (
          nextListRequestCount < listRequests.length &&
          additionalRequests < targetAdditionalRequests
        ) {
          const request = listRequests[nextListRequestCount];
          nextListRequestCount += 1;
          if (endpointByCluster[request.cluster]) {
            additionalRequests += 1;
          }
        }
        const nextListRequests = listRequests
          .slice(activeListRequestCount, nextListRequestCount)
          .filter(({ cluster }) => !errorByCluster[cluster]);
        const nextQueries = nextListRequests.map(({ cluster, namespace }) => {
          const clusterEndpoint = endpointFor(cluster);
          return clusterEndpoint
            ? kubeObjectListQuery<K>(
                kubeObjectClass,
                clusterEndpoint,
                namespace,
                cluster,
                perRequestQueryParams,
                refetchInterval,
                asTable
              )
            : undefined;
        });
        const identityGenerations = nextListRequests.map(({ cluster }) =>
          getClusterIdentityGeneration(cluster)
        );

        const results = await Promise.allSettled(
          nextQueries.map(q => (q ? queryClient.fetchQuery(q as any) : Promise.resolve(null)))
        );
        if (
          nextListRequests.some(
            ({ cluster }, index) =>
              getClusterIdentityGeneration(cluster) !== identityGenerations[index]
          )
        ) {
          return;
        }

        const rejectedResultIndex = results.findIndex(result => result.status === 'rejected');
        const rejectedResult = results[rejectedResultIndex];
        if (rejectedResult?.status === 'rejected') {
          const rejectedRequest = nextListRequests[rejectedResultIndex];
          setPaginationError(
            toPaginationApiError(
              rejectedResult.reason,
              rejectedRequest.cluster,
              rejectedRequest.namespace
            )
          );
          return;
        }

        setActiveListRequestCount(nextListRequestCount);
        return;
      }

      const pageRequests = queries.map(q => ({
        query: q,
        cached: queryClient.getQueryData<ListResponse<K>>(q.queryKey!),
        identityGeneration:
          (queryClient.getQueryData<ListResponse<K>>(q.queryKey!) as ListResponse<K> | undefined)
            ?.cluster &&
          getClusterIdentityGeneration(
            (queryClient.getQueryData<ListResponse<K>>(q.queryKey!) as ListResponse<K>).cluster
          ),
      }));
      const results = await Promise.allSettled(
        pageRequests.map(async ({ query: q, cached, identityGeneration }) => {
          const continueToken = cached?.list?.metadata?.continue;
          if (!continueToken || !cached) return;
          const clusterEndpoint = endpointFor(cached.cluster);
          if (!clusterEndpoint) return;

          const fetchParams: QueryParameters = {
            ...perRequestQueryParams,
            continue: continueToken,
          };
          let page: ListResponse<K>;
          try {
            // Reuse the first-page query's Table conversion for paginated Secret lists.
            const pageQueryFn = kubeObjectListQuery<K>(
              kubeObjectClass,
              clusterEndpoint,
              cached.namespace,
              cached.cluster,
              fetchParams,
              refetchInterval,
              asTable
            ).queryFn;
            if (typeof pageQueryFn !== 'function') {
              throw new ApiError('Cannot load another page without a list query');
            }
            page = (await pageQueryFn({ signal: paginationAbort.signal } as any))!;
          } catch (e) {
            if (cached && getClusterIdentityGeneration(cached.cluster) !== identityGeneration) {
              return;
            }
            const error =
              e instanceof ApiError
                ? e
                : new ApiError(e instanceof Error ? e.message : 'Failed to load more resources');
            error.cluster = cached.cluster;
            error.namespace = cached.namespace;

            if (error.status === 410) {
              queryClient.invalidateQueries({ queryKey: q.queryKey! });
            }

            throw error;
          }

          const { list: raw } = page;
          const newItems = raw.items;
          if (getClusterIdentityGeneration(cached.cluster) !== identityGeneration) {
            return;
          }

          queryClient.setQueryData<ListResponse<K>>(q.queryKey!, old => {
            if (!old) return old;
            return {
              ...old,
              watchResourceVersion: raw.metadata.resourceVersion,
              list: {
                ...old.list,
                metadata: {
                  resourceVersion: raw.metadata.resourceVersion,
                  continue: raw.metadata.continue,
                  remainingItemCount: raw.metadata.remainingItemCount,
                },
                items: [...old.list.items, ...newItems],
              },
            };
          });
        })
      );

      const rejectedResultIndex = results.findIndex(result => result.status === 'rejected');
      const rejectedResult = results[rejectedResultIndex];
      if (rejectedResult?.status === 'rejected') {
        const cached = pageRequests[rejectedResultIndex].cached!;
        setPaginationError(
          toPaginationApiError(rejectedResult.reason, cached.cluster, cached.namespace)
        );
      }
    })();

    try {
      return await loadMorePromiseRef.current;
    } finally {
      loadMorePromiseRef.current = null;
      if (paginationAbortRef.current === paginationAbort) paginationAbortRef.current = null;
    }
  }, [
    clusters,
    endpointFor,
    endpointByCluster,
    activeListRequestCount,
    hasPendingListRequests,
    limit,
    listRequests,
    errorByCluster,
    queries,
    queryClient,
    kubeObjectClass,
    perRequestQueryParams,
    refetchInterval,
    asTable,
  ]);

  const resultItems = allEndpointsFailed ? [] : query.items;
  const hasCompleteSnapshot =
    query.data !== null &&
    query.data !== undefined &&
    query.data.every(result => result !== null && result !== undefined);
  if (Array.isArray(resultItems)) {
    rememberListSnapshotCompleteness(resultItems, hasCompleteSnapshot);
  }

  // @ts-ignore - TS compiler gets confused with iterators
  return {
    items: resultItems,
    hasCompleteSnapshot,
    dataUpdatedAt: query.dataUpdatedAt,
    errors: errors.length > 0 ? errors : null,
    watchErrors,
    error,
    clusterResults,
    isError: query.isError || !!error,
    isLoading: query.isLoading || isResolvingEndpoints,
    isFetching: query.isFetching,
    isSuccess: query.isSuccess && !error && !isResolvingEndpoints,
    isPartial: query.isPartial,
    status: error ? 'error' : query.isSuccess ? 'success' : 'pending',
    hasMore: query.hasMore,
    remainingItemCount: query.remainingItemCount,
    loadMore: query.hasMore ? loadMore : undefined,
    *[Symbol.iterator](): ArrayIterator<ApiError | K[] | null> {
      yield resultItems;
      yield error;
    },
  };
}
