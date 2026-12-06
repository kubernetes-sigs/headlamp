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

import { useQueries } from '@tanstack/react-query';
import { JSONPath } from 'jsonpath-plus';
import cloneDeep from 'lodash/cloneDeep';
import unset from 'lodash/unset';
import React, { useMemo } from 'react';
import {
  getClusterConnectionSignal,
  useClusterConnectionRevision,
} from '../../helpers/clusterAutoConnect';
import {
  getCombinedAllowedNamespaces,
  getDiscoveredNamespacesVersion,
  getDiscoveryGeneration,
  hasAllowedNamespacesRestriction,
  isRestrictedOnlyByDiscovery,
  subscribeDiscoveredNamespaces,
} from '../../helpers/clusterSettings';
import { formatClusterPathParam, getCluster, getSelectedClusters } from '../cluster';
import { captureObjectIdentityGeneration } from '../queryClient';
import { createRouteURL } from '../router/createRouteURL';
import { timeAgo } from '../util';
import {
  AllowedNamespacesResolutionContext,
  AllowedNamespacesSelectorContext,
} from './allowedNamespacesContext';
import { post } from './api/v1/clusterRequests';
import type { DeleteParameters } from './api/v1/deleteParameters';
import type {
  ApiClient,
  ApiWithNamespaceClient,
  CancelFunction,
  RecursivePartial,
} from './api/v1/factories';
import { apiFactory, apiFactoryWithNamespace } from './api/v1/factories';
import { useConnectApi, useSelectedClusters } from './api/v1/hooks';
import type { QueryParameters } from './api/v1/queryParameters';
import type { ApiError } from './api/v2/ApiError';
import { useKubeObject } from './api/v2/hooks';
import { makeListRequests, useKubeObjectList } from './api/v2/useKubeObjectList';
import type { KubeEvent } from './event';
import type { KubeMetadata, KubeMetadataCreate } from './KubeMetadata';
import { computePatchOperations, computeRawPatchCount } from './patchUtils';

function getAllowedNamespaces(cluster: string | null = getCluster()): string[] {
  if (!cluster) {
    return [];
  }

  return getCombinedAllowedNamespaces(cluster);
}

export class KubeObject<T extends KubeObjectInterface | KubeEvent = any> {
  jsonData: T;
  /** Readonly field defined as JSONPath paths */
  static readOnlyFields: string[] = [];
  _clusterName: string;

  /** The kind of the object. Corresponding to the resource kind in Kubernetes. */
  static readonly kind: string;

  /** Name of the resource, plural, used in API */
  static readonly apiName: string;

  /** Group and version of the resource formatted as "GROUP/VERSION", e.g. "policy.k8s.io/v1". */
  static readonly apiVersion: string | string[];

  /** Whether the object is namespaced. */
  static readonly isNamespaced: boolean;

  /** Whether the object is scalable, and should have a ScaleButton */
  static readonly isScalable: boolean;

  static _internalApiEndpoint?: ReturnType<typeof apiFactoryWithNamespace | typeof apiFactory>;

  static get apiEndpoint() {
    if (this._internalApiEndpoint) return this._internalApiEndpoint;

    const factory = this.isNamespaced ? apiFactoryWithNamespace : apiFactory;
    const versions = Array.isArray(this.apiVersion) ? this.apiVersion : [this.apiVersion];

    // Create factory arguments per API version, usually just one
    const factoryArgumentsArray = versions.map(apiVersion => {
      const [group, version] = apiVersion.includes('/') ? apiVersion.split('/') : ['', apiVersion];
      const includeScaleApi = this.isScalable;

      return [group, version, this.apiName, includeScaleApi];
    });

    // Extract the first argument list if we only have one version
    // Because for resources with only one API version
    // the factory expects flat arguments instead of an array
    const factoryArguments =
      factoryArgumentsArray.length === 1
        ? factoryArgumentsArray[0]
        : (factoryArgumentsArray as any);

    const endpoint = factory(...factoryArguments);
    this._internalApiEndpoint = endpoint;

    return endpoint;
  }
  static set apiEndpoint(endpoint: ReturnType<typeof apiFactoryWithNamespace | typeof apiFactory>) {
    this._internalApiEndpoint = endpoint;
  }

  constructor(json: T, cluster?: string) {
    this.jsonData = json;
    this._clusterName = cluster || getCluster() || '';
    captureObjectIdentityGeneration(this, this._clusterName);
  }

  get cluster(): string {
    return this._clusterName;
  }

  set cluster(cluster: string) {
    this._clusterName = cluster;
    captureObjectIdentityGeneration(this, cluster);
  }

  static get className(): string {
    return this.kind;
  }

  get detailsRoute(): string {
    return this._class().detailsRoute;
  }

  static get detailsRoute(): string {
    return this.kind;
  }

  /**
   * Get name of the API group of this resource
   * for example will return batch for CronJob
   *
   * For core group, like Pods, it will return undefined
   *
   * API group reference https://kubernetes.io/docs/reference/using-api/#api-groups
   */
  static get apiGroupName(): string | undefined {
    // Get any of the versions, group will be the same
    const apiVersion = Array.isArray(this.apiVersion) ? this.apiVersion[0] : this.apiVersion;

    if (!apiVersion) return;
    if (!apiVersion.includes('/')) return;

    return apiVersion.split('/')[0];
  }

  /**
   * Type guard to check if a KubeObject instance belongs to this class.
   * Compares API group name and kind to determine if the instance matches.
   * This works even if class definitions are duplicated and should be used
   * instead of `instanceof`.
   *
   * @param maybeInstance - The KubeObject instance to check.
   * @returns True if the instance is of this class type, with narrowed type.
   */
  static isClassOf<K extends KubeObjectClass>(
    this: K,
    maybeInstance: KubeObject
  ): maybeInstance is InstanceType<K> {
    return (
      maybeInstance._class().apiGroupName === this.apiGroupName && maybeInstance.kind === this.kind
    );
  }

  static get pluralName(): string {
    // This is a naive way to get the plural name of the object by default. It will
    // work in most cases, but for exceptions (like Ingress), we must override this.
    return this.apiName;
  }

  get pluralName(): string {
    // In case we need to override the plural name in instances.
    return this._class().pluralName;
  }

  get listRoute(): string {
    return this._class().listRoute;
  }

  static get listRoute(): string {
    return this.apiName;
  }

  get kind() {
    return this.jsonData.kind;
  }

  getDetailsLink() {
    const selectedClusters = getSelectedClusters();

    const cluster = formatClusterPathParam(selectedClusters, this.cluster);

    const params = {
      namespace: this.getNamespace(),
      name: this.getName(),
      cluster,
    };
    const link = createRouteURL(this.detailsRoute, params);
    return link;
  }

  getListLink() {
    return createRouteURL(this.listRoute);
  }

  getName() {
    return this.metadata.name;
  }

  getNamespace() {
    return this.metadata.namespace;
  }

  getCreationTs() {
    return this.metadata.creationTimestamp;
  }

  getAge() {
    return timeAgo(this.getCreationTs());
  }

  getValue(prop: string) {
    return (this.jsonData as Record<string, any>)![prop];
  }

  get metadata() {
    return this.jsonData.metadata;
  }

  get isNamespaced() {
    return this._class().isNamespaced;
  }

  get isScalable() {
    return this._class().isScalable;
  }

  getEditableObject() {
    const fieldsToRemove = this._class().readOnlyFields;
    const code = this.jsonData ? cloneDeep(this.jsonData) : {};

    fieldsToRemove?.forEach(path => {
      JSONPath({
        path,
        json: code,
        callback: (result, type, fullPayload) => {
          if (fullPayload.parent && fullPayload.parentProperty) {
            delete fullPayload.parent[fullPayload.parentProperty];
          }
        },
        resultType: 'all',
      });
    });

    return code;
  }

  /**
   * Builds a list request for this object's API endpoint.
   *
   * @param onList - Callback function to be called when the list is retrieved.
   * @param onError - Callback function to be called when an error occurs.
   * @param opts - Options to be passed to the API endpoint.
   *
   * @returns A parameterless function that starts the list request and resolves
   *          to a {@link CancelFunction} for stopping it.
   */
  static apiList<K extends KubeObject>(
    this: (new (...args: any) => K) & typeof KubeObject<any>,
    onList: (arg: K[]) => void,
    onError?: (err: ApiError, cluster?: string) => void,
    opts?: ApiListSingleNamespaceOptions
  ): () => Promise<CancelFunction> {
    const createInstance = (item: any): any => this.create(item);

    const args: any[] = [(list: any[]) => onList(list.map((item: any) => createInstance(item)))];

    if (this.apiEndpoint.isNamespaced) {
      // An empty string means "all namespaces" and matches the namespace: string
      // contract on ApiWithNamespaceClient.list (a falsy value is treated the same).
      args.unshift(opts?.namespace || '');
    }

    args.push(onError);

    const queryParams: QueryParameters = {};
    if (opts?.queryParams?.labelSelector) {
      queryParams['labelSelector'] = opts.queryParams.labelSelector;
    }
    if (opts?.queryParams?.fieldSelector) {
      queryParams['fieldSelector'] = opts.queryParams.fieldSelector;
    }
    if (opts?.queryParams?.limit) {
      queryParams['limit'] = opts.queryParams.limit;
    }
    args.push(queryParams);

    args.push(opts?.cluster);

    return this.apiEndpoint.list.bind(null, ...args);
  }

  static useApiList<K extends KubeObject>(
    this: (new (...args: any) => K) & typeof KubeObject<any>,
    onList: (...arg: any[]) => any,
    onError?: (err: ApiError, cluster?: string) => void,
    opts?: ApiListOptions
  ) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const [objs, setObjs] = React.useState<{ [key: string]: K[] }>({});
    const listCallback = onList as (arg: any[]) => void;

    // Mirrors the objs state synchronously. React may defer state updaters when other
    // updates are pending, so the merged list delivered to the consumer must be
    // computed from this ref instead of assuming the updater has run.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const objsRef = React.useRef(objs);

    // Subscribe to the allowed-namespaces resolution context before reading the
    // restriction (as useList does): the App only updates the context value, its
    // existing children need not rerender, so without this subscription a
    // restriction change would not re-evaluate this hook until an unrelated render.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    React.useContext(AllowedNamespacesResolutionContext);
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const registerCluster = React.useContext(AllowedNamespacesSelectorContext)?.registerCluster;
    // Consumers outside the provider (for example a drawer) still need to
    // recalculate once discovery starts restricting their cluster.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const discoveredNamespacesVersion = React.useSyncExternalStore(
      subscribeDiscoveredNamespaces,
      getDiscoveredNamespacesVersion
    );
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const discoveryGeneration = React.useSyncExternalStore(
      subscribeDiscoveredNamespaces,
      getDiscoveryGeneration
    );

    // Track the restriction generation to gate stale callbacks from cancelled streams.
    // Incremented each time restrictedToNoNamespaces changes.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const restrictionGeneration = React.useRef(0);
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const currentRestrictedToNoNamespaces = React.useRef(false);

    // Monotonic revision of the connected namespace streams. Advanced on every
    // committed reconnect (a cluster or effective namespace change) — including
    // transitions whose namespace set later repeats (['ns-a'] -> ['ns-b'] ->
    // ['ns-a']): a set identity matching again must not revive a superseded
    // stream's callback.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const streamRevisionRef = React.useRef(0);

    // Revision this render's stream thunks are connected under. Stamped when
    // useConnectApi invokes a thunk — after the layout effect has advanced the
    // revision for the transition committed by this render — so callbacks bound
    // to a replacement stream carry the revision they were connected under,
    // while callbacks bound to superseded streams keep their own older one.
    const connectRevision = { current: -1 };

    // Capture the generation at render time so each render's callbacks
    // can check if they're still valid.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const renderGeneration = restrictionGeneration.current;

    function isLiveStream() {
      const connected =
        !currentRestrictedToNoNamespaces.current &&
        renderGeneration === restrictionGeneration.current &&
        connectRevision.current === streamRevisionRef.current &&
        namespaceSetKeyRef.current === namespaceSetKey;
      if (!connected || !selectorCluster) {
        return connected;
      }
      if (canListClusterWide) {
        return (
          isRestrictedOnlyByDiscovery(selectorCluster) &&
          discoveryGeneration === getDiscoveryGeneration()
        );
      }
      // A suspended consumer may not have committed the latest restriction.
      const currentNamespaces = getAllowedNamespaces(selectorCluster);
      return (
        currentNamespaces.join('\u0000') === namespaceSetKey &&
        (currentNamespaces.length > 0 || !hasAllowedNamespacesRestriction(selectorCluster))
      );
    }

    const errorCallback = onError
      ? (error: ApiError, cluster?: string) => {
          if (isLiveStream()) {
            onError(error, cluster);
          }
        }
      : undefined;

    function onObjs(namespace: string, objList: K[]) {
      if (!isLiveStream()) {
        return;
      }

      let newObjs: typeof objs = {};
      // Set the objects so we have them for the next API response. The merge is
      // computed synchronously from objsRef because React may defer the state
      // updater when other updates are pending.
      newObjs = { ...objsRef.current, [namespace || '']: objList };
      objsRef.current = newObjs;
      setObjs(newObjs);

      let allObjs: K[] = [];
      Object.values(newObjs).map(currentObjs => {
        allObjs = allObjs.concat(currentObjs);
      });

      listCallback(allObjs);
    }

    const listCalls = [];
    const queryParams = cloneDeep(opts);
    let namespaces: string[] = [];
    unset(queryParams, 'namespace');

    const cluster = opts?.cluster;
    const currentCluster = getCluster();
    const requestCluster = cluster || currentCluster;
    const targetConnectionCluster = requestCluster || currentCluster || undefined;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const connectionRevision = useClusterConnectionRevision(targetConnectionCluster);
    const connectionSignal = getClusterConnectionSignal(targetConnectionCluster ?? '');

    if (!!opts?.namespace) {
      if (typeof opts.namespace === 'string') {
        namespaces = [opts.namespace];
      } else if (Array.isArray(opts.namespace)) {
        namespaces = opts.namespace as string[];
      } else {
        throw Error('namespace should be a string or array of strings');
      }
    }

    namespaces = namespaces.filter(namespace => namespace !== '');
    const selectorCluster = this.isNamespaced && namespaces.length === 0 ? requestCluster : null;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    React.useEffect(() => {
      if (selectorCluster) {
        return registerCluster?.(selectorCluster);
      }
    }, [registerCluster, selectorCluster]);

    const discoveryOnly = selectorCluster !== null && isRestrictedOnlyByDiscovery(selectorCluster);
    const permissionKey = discoveryOnly
      ? JSON.stringify([
          requestCluster,
          connectionRevision,
          discoveryGeneration,
          discoveredNamespacesVersion,
          this.apiGroupName ?? '',
          this.apiName,
        ])
      : '';
    // Namespace discovery probes only a few kinds. Match useList's
    // per-resource fallback so an existing cluster-wide stream is not hidden
    // merely because none of those probes matched this kind.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const [clusterWidePermission, setClusterWidePermission] = React.useState<{
      key: string;
      allowed: boolean;
    } | null>(null);
    const kind = this;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    React.useEffect(() => {
      if (!permissionKey) {
        return;
      }
      let active = true;
      const requestController = new AbortController();
      const requestSignal = AbortSignal.any([requestController.signal, connectionSignal]);
      const check = async () => {
        if (connectionSignal.aborted) {
          return;
        }

        try {
          const review = await kind.fetchAuthorization(
            { verb: 'list', group: kind.apiGroupName ?? '', resource: kind.apiName },
            requestCluster ?? undefined,
            requestSignal
          );
          if (active && !connectionSignal.aborted) {
            setClusterWidePermission({
              key: permissionKey,
              allowed: review?.status?.allowed === true,
            });
          }
        } catch {
          if (active && !connectionSignal.aborted) {
            setClusterWidePermission({ key: permissionKey, allowed: false });
          }
        }
      };
      void check();
      const interval = window.setInterval(check, 60 * 1000);
      return () => {
        active = false;
        requestController.abort();
        window.clearInterval(interval);
      };
    }, [connectionSignal, kind, permissionKey, requestCluster]);
    const canListClusterWide =
      clusterWidePermission?.key === permissionKey && clusterWidePermission.allowed;

    // If the request itself has no namespaces set, we check whether to apply the
    // allowed namespaces.
    let restrictedToNoNamespaces = false;
    if (namespaces.length === 0 && this.isNamespaced && !canListClusterWide) {
      // Use the same falsy fallback as the request layer (streamResultsForCluster): an
      // empty-string cluster there means the current cluster, so an empty opts.cluster
      // must be checked for restrictions too, not treated as "no cluster".
      namespaces = getAllowedNamespaces(requestCluster);

      // An active allowed-namespaces restriction that currently resolves to no
      // namespaces must fail closed: issue no request rather than falling back to an
      // unrestricted cluster-wide list. This mirrors makeListRequests (see #7361, #7382).
      // The restriction is checked against the same cluster used for the list request.
      restrictedToNoNamespaces =
        namespaces.length === 0 && hasAllowedNamespacesRestriction(requestCluster ?? '');
    }

    // Identity of this render's effective namespace set. Callbacks are bound to
    // the set they were connected for so results from a superseded set can be
    // dropped even while cancellation of the old streams is still pending.
    const namespaceSetKey = namespaces.join('\u0000');
    // Key of the namespace set whose results are currently live; kept in sync by
    // the layout effect below, which runs before the new streams connect.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const namespaceSetKeyRef = React.useRef(namespaceSetKey);
    const connectionKey = JSON.stringify([
      namespaceSetKey,
      restrictedToNoNamespaces,
      requestCluster,
      currentCluster,
      selectorCluster,
      canListClusterWide,
    ]);
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const committedConnection = React.useRef<{ key: string; cluster: string | null } | null>(null);

    // When the actual restriction state changes — fail-closed (no namespaces) or
    // remapping between namespace sets — invalidate the results of the previous
    // state: bump the generation to gate its callbacks, clear the cached objects
    // so they cannot leak into the next result set, and notify the consumer.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    React.useLayoutEffect(() => {
      const previousConnection = committedConnection.current;
      // Suspense reveal replays layout effects without reconnecting passive effects.
      if (previousConnection?.key === connectionKey) {
        return;
      }
      committedConnection.current = { key: connectionKey, cluster: requestCluster };
      currentRestrictedToNoNamespaces.current = restrictedToNoNamespaces;
      if (restrictedToNoNamespaces) {
        restrictionGeneration.current += 1;
        // Advance the stream revision too: the fail-closed commit invalidates
        // every stream connected before it.
        streamRevisionRef.current += 1;
        namespaceSetKeyRef.current = namespaceSetKey;
        objsRef.current = {};
        setObjs({});
        listCallback([]);
      } else if (
        namespaceSetKeyRef.current !== namespaceSetKey ||
        (previousConnection && previousConnection.cluster !== requestCluster)
      ) {
        // The allowed namespace set changed between two non-empty states (for
        // example ['ns-a'] -> ['ns-b']). Do NOT bump the generation here: this
        // render's callbacks already captured the current generation, and they
        // are the ones that must pass. Instead, advance the stream revision,
        // which callbacks check from their connection-time stamp rather than a
        // render-time capture, so only the replacement stream passes after this
        // transition — including later round trips that repeat an earlier set.
        streamRevisionRef.current += 1;
        namespaceSetKeyRef.current = namespaceSetKey;
        // Only clear and notify when there is something to invalidate: with an
        // empty cache the consumer already holds an empty list, and clearing
        // again would only cause a superfluous rerender (and thus a new set of
        // list-call thunks) without any data change.
        if (Object.keys(objsRef.current).length > 0) {
          objsRef.current = {};
          setObjs({});
          listCallback([]);
        }
      } else {
        streamRevisionRef.current += 1;
      }
      // listCallback intentionally omitted: it's a new function reference every render.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [connectionKey]);

    if (namespaces.length > 0) {
      // If we have a namespace set, then we have to make an API call for each
      // namespace and then set the objects once we have all of the responses.
      for (const namespace of namespaces) {
        listCalls.push(
          this.apiList(objList => onObjs(namespace, objList as K[]), errorCallback, {
            namespace,
            queryParams,
            cluster,
          })
        );
      }
    } else if (!restrictedToNoNamespaces) {
      // If we don't have a namespace set, then we only have one API call
      // response to set and we return it right away.
      // Guard this callback like onObjs: a late unrestricted response must not
      // deliver objects after the namespace restriction becomes active but
      // empty, including while cancellation is still pending.
      const unrestrictedListCallback = (objList: K[]) => {
        if (!isLiveStream()) {
          return;
        }

        // Record the delivered result in the cache mirror too; an unrestricted
        // result set is the whole namespace space, so a later transition between
        // restriction states must be able to invalidate it like any other set.
        objsRef.current = { '': objList };

        listCallback(objList);
      };

      listCalls.push(
        this.apiList(unrestrictedListCallback, errorCallback, { queryParams, cluster })
      );
    }

    // Stamp each thunk with the revision it is connected under: the wrapper
    // runs when useConnectApi's effect invokes it, after this render's layout
    // effect has already advanced the revision for the committed transition, so
    // the replacement stream's callbacks carry the new revision while every
    // superseded stream keeps the one it was connected under.
    const connectedCalls = listCalls.map(call => {
      return () => {
        connectRevision.current = streamRevisionRef.current;
        return call();
      };
    });

    // Context updates recalculate restrictions, but only an actual request change
    // should reconnect the streams.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useConnectApi(connectedCalls, [connectionKey], requestCluster || currentCluster || undefined);
  }

  static useList<K extends KubeObject>(
    this: (new (...args: any) => K) & typeof KubeObject<any>,
    {
      cluster,
      clusters,
      namespace,
      requests: requestedLists,
      refetchInterval,
      asTable,
      ...queryParams
    }: {
      cluster?: string;
      clusters?: string[];
      namespace?: string | string[];
      /** Exact cluster and namespace combinations to list instead of building a cross-product. */
      requests?: Array<{ cluster: string; namespaces?: string[] }>;
      /** How often to refetch the list. Won't refetch by default. Disables watching if set. */
      refetchInterval?: number;
      /** Request a compact Kubernetes Table response for this list only. */
      asTable?: boolean;
    } & QueryParameters = {}
  ) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const fallbackClusters = useSelectedClusters();
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const allowedNamespacesResolutionKey = React.useContext(AllowedNamespacesResolutionContext);
    // Consumers outside AllowedNamespacesSelectorGate (e.g. the global search in
    // the top bar) must also re-route when discovered namespaces change.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const discoveredNamespacesVersion = React.useSyncExternalStore(
      subscribeDiscoveredNamespaces,
      getDiscoveredNamespacesVersion
    );
    const isNamespaced = this.isNamespaced;
    const clusterList = cluster
      ? [cluster]
      : clusters || (fallbackClusters.length === 0 ? [''] : fallbackClusters);

    // Namespace discovery only checks a few resource kinds. Where it is the only
    // restriction, ask whether the user may list this kind cluster-wide; if so,
    // keep the cluster-wide request for it instead of limiting it to the
    // discovered namespaces. Until the answer arrives the discovered set applies.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const discoveryGeneration = React.useSyncExternalStore(
      subscribeDiscoveredNamespaces,
      getDiscoveryGeneration
    );
    const discoveryOnlyClusters =
      isNamespaced && !requestedLists ? clusterList.filter(isRestrictedOnlyByDiscovery) : [];
    const kind = this;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const connectionRevision = useClusterConnectionRevision(clusterList);
    void connectionRevision;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const clusterWideListQueries = useQueries({
      queries: discoveryOnlyClusters.map(currentCluster => {
        const connectionSignal = getClusterConnectionSignal(currentCluster);
        return {
          queryKey: [
            'clusterWideList',
            currentCluster,
            discoveryGeneration,
            kind.apiGroupName ?? '',
            kind.apiName,
          ],
          enabled: !connectionSignal.aborted,
          queryFn: async ({ signal }: { signal: AbortSignal }) => {
            const review = await kind.fetchAuthorization(
              { verb: 'list', group: kind.apiGroupName ?? '', resource: kind.apiName },
              currentCluster,
              AbortSignal.any([signal, connectionSignal])
            );
            return review?.status?.allowed === true;
          },
          // Re-check periodically so granted or revoked access changes routing
          // while the list stays mounted.
          staleTime: 60 * 1000,
          refetchInterval: 60 * 1000,
          retry: false,
        };
      }),
    });
    const clusterWideListKey = discoveryOnlyClusters
      .filter((_, index) => clusterWideListQueries[index]?.data === true)
      .join('\0');

    // Create requests for each cluster and namespace
    // eslint-disable-next-line react-hooks/rules-of-hooks
    const { requests, emptyWhenNoRequests } = useMemo(() => {
      if (requestedLists) {
        return {
          requests: requestedLists.map(request => ({
            cluster: request.cluster,
            namespaces: isNamespaced ? request.namespaces : undefined,
          })),
          emptyWhenNoRequests: false,
        };
      }

      const clusterWideList = new Set(clusterWideListKey ? clusterWideListKey.split('\0') : []);
      // An empty string means "all namespaces", not an explicitly named one.
      const requestedNamespaces = (
        typeof namespace === 'string' ? [namespace] : Array.isArray(namespace) ? namespace : []
      ).filter(Boolean);
      const namespacesFromParams = requestedNamespaces.length > 0 ? requestedNamespaces : undefined;

      // The discovered set is not exhaustive, so it never removes namespaces the
      // caller asked for explicitly, nor kinds the user may list cluster-wide.
      // Restrictions configured in the settings still apply as before.
      const liftsDiscovery = (currentCluster: string) =>
        clusterWideList.has(currentCluster) ||
        ((namespacesFromParams?.length ?? 0) > 0 && isRestrictedOnlyByDiscovery(currentCluster));
      const allowedNamespacesFor = (currentCluster: string | null) =>
        liftsDiscovery(currentCluster ?? '') ? [] : getAllowedNamespaces(currentCluster);
      const isRestricted = (currentCluster: string) =>
        !liftsDiscovery(currentCluster) && hasAllowedNamespacesRestriction(currentCluster);

      const requests = makeListRequests(
        clusterList,
        allowedNamespacesFor,
        isNamespaced,
        namespacesFromParams,
        isRestricted
      );
      return {
        requests,
        emptyWhenNoRequests: requests.length === 0 && clusterList.some(isRestricted),
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
      cluster,
      clusters,
      fallbackClusters,
      namespace,
      requestedLists,
      isNamespaced,
      allowedNamespacesResolutionKey,
      discoveredNamespacesVersion,
      clusterWideListKey,
    ]);

    // eslint-disable-next-line react-hooks/rules-of-hooks
    const result = useKubeObjectList<K>({
      queryParams: queryParams,
      kubeObjectClass: this,
      requests,
      emptyWhenNoRequests,
      refetchInterval,
      asTable,
    });

    return result;
  }

  static useGet<K extends KubeObject>(
    this: new (...args: any) => K,
    name: string,
    namespace?: string,
    opts?: {
      queryParams?: QueryParameters;
      cluster?: string;
      /**
       * Seed data to use before the query resolves. Must be reference-stable across
       * renders (memoize it or capture it once) — an object rebuilt on every render
       * will cause repeated re-renders.
       */
      initialData?: K;
    }
  ) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useKubeObject<K>({
      kubeObjectClass: this as (new (...args: any) => K) & typeof KubeObject<any>,
      name: name,
      namespace: namespace,
      cluster: opts?.cluster,
      queryParams: opts?.queryParams,
      initialData: opts?.initialData,
    });
  }

  static create<Args extends any[], T extends KubeObject>(
    this: new (...args: Args) => T,
    ...item: Args
  ) {
    return new this(...item) as T;
  }

  static apiGet<K extends KubeObject>(
    this: (new (...args: any) => K) & typeof KubeObject<any>,
    onGet: (...args: any) => void,
    name: string,
    namespace?: string,
    onError?: (err: ApiError | null, cluster?: string) => void,
    opts?: {
      queryParams?: QueryParameters;
      cluster?: string;
    }
  ) {
    const createInstance = (item: any) => this.create(item);
    const args: any[] = [name, (obj: any) => onGet(createInstance(obj))];

    if (this.apiEndpoint.isNamespaced) {
      args.unshift(namespace);
    }

    args.push(onError);
    args.push(opts?.queryParams);
    args.push(opts?.cluster);

    return this.apiEndpoint.get.bind(null, ...args);
  }

  static useApiGet<K extends KubeObject>(
    this: (new (...args: any) => K) & typeof KubeObject<any>,
    onGet: (item: K | null) => any,
    name: string,
    namespace?: string,
    onError?: (err: ApiError | null, cluster?: string) => void,
    opts?: {
      queryParams?: QueryParameters;
      cluster?: string;
    }
  ) {
    // We do the type conversion here because we want to be able to use hooks that may not have
    // the exact signature as get callbacks.
    const getCallback = onGet as (item: K) => void;
    // eslint-disable-next-line react-hooks/rules-of-hooks
    useConnectApi(
      [this.apiGet(getCallback, name, namespace, onError, opts)],
      undefined,
      opts?.cluster
    );
  }

  _class() {
    return this.constructor as KubeObjectClass;
  }

  delete(force?: boolean) {
    const args: string[] = [this.getName()];
    if (this.isNamespaced) {
      args.unshift(this.getNamespace()!);
    }
    const params: DeleteParameters = {};

    if (this._class().kind === 'Job') {
      params.propagationPolicy = 'Background';
    }

    if (force) {
      params.gracePeriodSeconds = 0;
    }

    // @ts-ignore
    return this._class().apiEndpoint.delete(...args, params, this._clusterName);
  }

  update(data: KubeObjectInterface) {
    return this._class().apiEndpoint.put(data, {}, this._clusterName);
  }

  /**
   * Updates a resource using JSON Patch (RFC 6902), sending only the diff between
   * the original and modified objects. This avoids 409 Conflict errors on resources
   * that are frequently updated by controllers (e.g. HPA).
   */
  patchUpdate(
    original: KubeObjectInterface,
    modified: KubeObjectInterface
  ): Promise<KubeObjectInterface> {
    const filteredOps = computePatchOperations(original, modified);
    if (filteredOps.length === 0) {
      const rawCount = computeRawPatchCount(original, modified);
      if (rawCount > 0) {
        // The user changed something, but every change was in a
        // server-managed field that we filter out (status,
        // resourceVersion, managedFields, generation). Reject so the
        // editor can surface a clear error rather than silently
        // dropping the user's edits.
        return Promise.reject(
          new Error(
            `No editable changes to apply: all ${rawCount} change(s) for ${this.getName()} ` +
              `were in server-managed fields (status, resourceVersion, managedFields, generation).`
          )
        );
      }
      // True no-op: nothing changed at all.
      console.debug(`patchUpdate: No differences detected for ${this.getName()}. No patch sent.`);
      return Promise.resolve(this.jsonData as KubeObjectInterface);
    }

    const endpoint = this._class().apiEndpoint;
    if (this.isNamespaced) {
      return (endpoint as ApiWithNamespaceClient<KubeObjectInterface>).jsonPatch(
        filteredOps,
        this.getNamespace()!,
        this.getName(),
        {},
        this._clusterName
      );
    }
    return (endpoint as ApiClient<KubeObjectInterface>).jsonPatch(
      filteredOps,
      this.getName(),
      {},
      this._clusterName
    );
  }

  static put(data: KubeObjectInterface) {
    return this.apiEndpoint.put(data);
  }

  scale(numReplicas: number) {
    const hasScaleApi = Object.keys(this._class().apiEndpoint).includes('scale');
    if (!hasScaleApi) {
      throw new Error(`This class has no scale API: ${this._class().className}`);
    }

    const spec = {
      replicas: numReplicas,
    };

    type ApiEndpointWithScale = {
      scale: {
        patch: (
          body: { spec: { replicas: number } },
          metadata: KubeMetadata,
          clusterName?: string
        ) => Promise<any>;
      };
    };

    return (this._class().apiEndpoint as ApiEndpointWithScale).scale.patch(
      {
        spec,
      },
      this.metadata,
      this._clusterName
    );
  }

  patch(body: RecursivePartial<T>) {
    const args: any[] = [body];

    if (this.isNamespaced) {
      args.push(this.getNamespace());
    }

    args.push(this.getName());

    // @ts-ignore
    return this._class().apiEndpoint.patch(...args, {}, this._clusterName);
  }

  /** Performs a request to check if the user has the given permission.
   * @param reResourceAttrs The attributes describing this access request. See https://kubernetes.io/docs/reference/kubernetes-api/authorization-resources/self-subject-access-review-v1/#SelfSubjectAccessReviewSpec .
   * @returns The result of the access request.
   */
  static async fetchAuthorization(
    reqResourseAttrs?: AuthRequestResourceAttrs,
    cluster?: string,
    signal?: AbortSignal
  ) {
    // @todo: We should get the API info from the API endpoint.
    const authApiVersions = ['v1', 'v1beta1'];
    for (let j = 0; j < authApiVersions.length; j++) {
      const authVersion = authApiVersions[j];

      try {
        return await post(
          `/apis/authorization.k8s.io/${authVersion}/selfsubjectaccessreviews`,
          {
            kind: 'SelfSubjectAccessReview',
            apiVersion: `authorization.k8s.io/${authVersion}`,
            spec: {
              resourceAttributes: reqResourseAttrs,
            },
          },
          false,
          { cluster, ...(signal ? { signal } : {}) }
        );
      } catch (err) {
        // If this is the last attempt or the error is not 404, let it throw.
        if ((err as ApiError).status !== 404 || j === authApiVersions.length - 1) {
          throw err;
        }
      }
    }
  }

  static async getAuthorization(
    verb: string,
    reqResourseAttrs?: AuthRequestResourceAttrs,
    cluster?: string
  ) {
    const resourceAttrs: AuthRequestResourceAttrs = {
      verb,
      ...reqResourseAttrs,
    };

    if (!resourceAttrs.resource) {
      resourceAttrs['resource'] = this.apiName;
    }

    // @todo: We should get the API info from the API endpoint.

    // If we already have the group and version, then we can make the request without
    // trying the API info, which may have several versions and thus be less optimal.
    if (!!resourceAttrs.group && !!resourceAttrs.version && !!resourceAttrs.resource) {
      return this.fetchAuthorization(resourceAttrs, cluster);
    }

    // If we don't have the group or version, then we have to try all of the
    // API info versions until we find one that works.
    const apiInfo = this.apiEndpoint.apiInfo;
    for (let i = 0; i < apiInfo.length; i++) {
      const { group, version } = apiInfo[i];
      // The group and version are tied, so we take both if one is missing.
      const attrs = { ...resourceAttrs, group: group, version: version };

      let authResult;

      try {
        authResult = await this.fetchAuthorization(attrs, cluster);
      } catch (err) {
        // If this is the last attempt or the error is not 404, let it throw.
        if ((err as ApiError).status !== 404 || i === apiInfo.length - 1) {
          throw err;
        }
      }

      if (!!authResult) {
        return authResult;
      }
    }
  }

  async getAuthorization(
    verb: string,
    reqResourseAttrs?: AuthRequestResourceAttrs,
    cluster?: string
  ) {
    const resourceAttrs: AuthRequestResourceAttrs = {
      name: this.getName(),
      verb,
      ...reqResourseAttrs,
    };

    const namespace = this.getNamespace();
    if (!resourceAttrs.namespace && !!namespace) {
      resourceAttrs['namespace'] = namespace;
    }

    // Set up the group and version from the object's API version.
    let [group, version] = this.jsonData?.apiVersion?.split('/') ?? [];
    if (!version) {
      version = group;
      group = '';
    }

    if (!!group) {
      resourceAttrs['group'] = group;
    }
    if (!!version) {
      resourceAttrs['version'] = version;
    }

    return this._class().getAuthorization(verb, resourceAttrs, cluster ?? this.cluster);
  }

  static getErrorMessage(err: ApiError | null) {
    if (!err) {
      return null;
    }

    switch (err.status) {
      case 404:
        return 'Error: Not found';
      case 403:
        return 'Error: No permissions';
      default:
        return 'Error';
    }
  }

  static getBaseObject(): Omit<KubeObjectInterface, 'metadata'> & {
    metadata: Partial<KubeMetadata>;
  } {
    return {
      apiVersion: Array.isArray(this.apiVersion) ? this.apiVersion[0] : this.apiVersion,
      kind: this.kind,
      metadata: {
        name: '',
      },
    };
  }
}

/**
 * @deprecated This function is no longer recommended, it's kept for backwards compatibility.
 * Please extend KubeObject instead
 *
 * @returns A KubeObject implementation for the given object name.
 *
 * @param objectName The name of the object to create a KubeObject implementation for.
 */

export function makeKubeObject<T extends KubeObjectInterface | KubeEvent>() {
  class KubeObjectInternal extends KubeObject<T> {}
  return KubeObjectInternal;
}
/**
 * This type refers to the *class* of a KubeObject.
 */

export type KubeObjectClass = typeof KubeObject<any>;
/**
 * This is the base interface for all Kubernetes resources, i.e. it contains fields
 * that all Kubernetes resources have.
 */

export interface KubeObjectInterface {
  /**
   * Kind is a string value representing the REST resource this object represents.
   * Servers may infer this from the endpoint the client submits requests to.
   *
   * In CamelCase.
   *
   * Cannot be updated.
   *
   * @see {@link https://git.k8s.io/community/contributors/devel/sig-architecture/api-conventions.md#types-kinds | more info}
   */
  kind: string;
  apiVersion?: string;
  metadata: KubeMetadata;
  spec?: any;
  status?: any;
  items?: any[];
  actionType?: any;
  lastTimestamp?: string;
  key?: any;
  [otherProps: string]: any;
}

/**
 * KubeObjectInterfaceCreate is a version of KubeObjectInterface for creating objects
 * where uid, creationTimestamp, etc. are optional
 */
export interface KubeObjectInterfaceCreate extends Omit<KubeObjectInterface, 'metadata'> {
  metadata: KubeMetadataCreate;
}

export interface ApiListOptions extends QueryParameters {
  /**
   * The clusters to list objects from. By default uses the current clusters being viewed.
   */
  clusters?: string[];
  /** The namespace to list objects from. */
  namespace?: string | string[];
  /**
   * The cluster to list objects from. By default uses the current cluster being viewed.
   * If clusters is set, then we use that and "cluster" is ignored.
   */
  cluster?: string;
}
export interface ApiListSingleNamespaceOptions {
  /** The namespace to get the object from. */
  namespace?: string;
  /** The parameters to be passed to the API endpoint. */
  queryParams?: QueryParameters;
  /** The cluster to get the object from. By default uses the current cluster being viewed. */
  cluster?: string;
}
export interface AuthRequestResourceAttrs {
  name?: string;
  resource?: string;
  subresource?: string;
  namespace?: string;
  version?: string;
  group?: string;
  verb?: string;
}
