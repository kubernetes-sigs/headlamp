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

import React, { useContext } from 'react';
import { useHistory, useLocation } from 'react-router-dom';
import { useClusterConnectionRevision } from '../../../../helpers/clusterAutoConnect';
import { getCluster, getSelectedClusters } from '../../../cluster';
import { SelectedClustersContext } from '../../SelectedClustersContext';

export type CancellablePromise = Promise<() => void>;

/**
 * Get the currently selected cluster name.
 *
 * If more than one cluster is selected it will return:
 *  - On details pages: the cluster of the currently viewed resource
 *  - On any other page: one of the selected clusters
 *
 * To get all currently selected clusters please use {@link useSelectedClusters}
 *
 * @returns currently selected cluster
 */
export function useCluster() {
  const history = useHistory();

  const [cluster, setCluster] = React.useState(getCluster());

  React.useEffect(() => {
    // Listen to route changes
    return history.listen(() => {
      const newCluster = getCluster(history.location.pathname);
      // Update the state only when the cluster changes
      setCluster((currentCluster: string | null) =>
        newCluster !== currentCluster ? newCluster : currentCluster
      );
    });
  }, [history]);

  return cluster;
}

/**
 * Get a list of selected clusters. Updates when the cluster changes.
 *
 * @returns list of selected clusters. if no clusters are selected, an empty list is returned.
 */
export function useSelectedClusters(): string[] {
  const clusterInURL = useCluster();
  const location = useLocation();
  const maybeSelectedClusters = useContext(SelectedClustersContext);

  const clusterGroup = React.useMemo(() => {
    return getSelectedClusters([], location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clusterInURL, location.pathname]);

  return maybeSelectedClusters && maybeSelectedClusters.length > 0
    ? maybeSelectedClusters
    : clusterGroup;
}

/**
 * Hook to manage multiple cancellable API calls tied to the active cluster.
 *
 * Supports the original variadic calls (used by in-tree callers and plugins):
 *
 *   useConnectApi(call1, call2) - each argument is a function returning a
 *   CancellablePromise.
 *
 * And the dependency-aware form:
 *
 *   useConnectApi([call1, call2], [dependency]) - a list of calls plus
 *   dependencies that should trigger cleanup and re-run.
 *
 * The form is detected from the first argument alone: a function argument is
 * always an API call, never a dependency list, so legacy variadic callers keep
 * working unchanged.
 *
 * @param apiCallsOrFirstCall - a single API call or a list of API calls
 *                             (functions returning cancellable promises).
 * @param apiCallsOrDeps - with the variadic form, further API calls; with the
 *                         list form, the optional dependency list followed by
 *                         the cluster or clusters whose connection changes
 *                         should restart these calls.
 */
export function useConnectApi(...apiCalls: (() => CancellablePromise)[]): void;
export function useConnectApi(
  apiCalls: (() => CancellablePromise)[],
  deps?: React.DependencyList,
  connectionClusters?: string | string[]
): void;
export function useConnectApi(
  apiCallsOrFirstCall: (() => CancellablePromise) | (() => CancellablePromise)[],
  ...apiCallsOrDeps: unknown[]
): void {
  let apiCalls: (() => CancellablePromise)[] = [];
  let deps: React.DependencyList = [];

  if (typeof apiCallsOrFirstCall === 'function') {
    // Original variadic form: useConnectApi(call1, call2, ...). Every argument
    // is an API call — in particular, a legacy function argument must never be
    // interpreted as a dependency list.
    apiCalls = [apiCallsOrFirstCall, ...(apiCallsOrDeps as (() => CancellablePromise)[])];
  } else {
    // Dependency-aware form: useConnectApi(apiCalls, deps?).
    apiCalls = apiCallsOrFirstCall ?? [];
    deps = (apiCallsOrDeps[0] as React.DependencyList | undefined) ?? [];
  }

  // Use the location to make sure the API calls are changed, as they may depend on the cluster
  // (defined in the URL ATM).
  const cluster = useCluster();
  const connectionClusters =
    typeof apiCallsOrFirstCall === 'function'
      ? cluster
      : (apiCallsOrDeps[1] as string | string[] | undefined) ?? cluster;
  const connectionClustersKey = Array.isArray(connectionClusters)
    ? JSON.stringify(connectionClusters)
    : connectionClusters;
  const connectionRevision = useClusterConnectionRevision(connectionClusters ?? undefined);

  React.useEffect(
    () => {
      const cancellables = apiCalls.map(func => func());

      return function cleanup() {
        for (const cancellablePromise of cancellables) {
          cancellablePromise.then(cancellable => cancellable());
        }
      };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cluster, connectionClustersKey, connectionRevision, ...deps]
  );
}
