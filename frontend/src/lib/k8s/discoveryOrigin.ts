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

import { createSelector } from '@reduxjs/toolkit';
import { has } from 'lodash';
import type { ConfigState } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { findKubeconfigByClusterName } from '../../stateless/findKubeconfigByClusterName';

/** The connection displayed for each name, including browser overrides. */
export const selectVisibleClusters = createSelector(
  [
    (config: ConfigState) => config.clusters,
    (config: ConfigState) => config.allClusters,
    (config: ConfigState) => config.statelessClusters,
  ],
  (clusters, allClusters, browserClusters) =>
    clusters === null ? null : { ...allClusters, ...clusters, ...browserClusters }
);

/** Management connection names that plugins can use to read a visible discovery origin. */
export const selectDiscoveryManagementNames = createSelector(
  [
    selectVisibleClusters,
    (config: ConfigState) => config.statelessClusters,
    (config: ConfigState) => config.isDynamicClusterEnabled,
  ],
  (clusters, browserClusters, dynamic) => {
    const names = new Set<string>();
    if (!clusters || (dynamic && !browserClusters)) {
      return names;
    }
    for (const cluster of Object.values(clusters)) {
      const name = cluster.meta_data?.discoveryOrigin?.cluster;
      if (name && !has(browserClusters, [name])) {
        names.add(name);
      }
    }
    return names;
  }
);

/** Both the discovered workload and its published management origin use server connections. */
const selectDiscoveryServerNames = createSelector(
  [selectVisibleClusters, selectDiscoveryManagementNames],
  (clusters, managementNames) => {
    const names = new Set(managementNames);
    for (const [name, cluster] of Object.entries(clusters ?? {})) {
      if (cluster.meta_data?.discoveryOrigin) names.add(name);
    }
    return names;
  }
);

export function usesDiscoveryServerContext(clusterName: string) {
  return selectDiscoveryServerNames(store.getState().config).has(clusterName);
}

/** Discard the old cluster's cached resources when a visible name changes routes. */
export function observeDiscoveryRouteChanges(onChange: (cluster: string) => void) {
  let previous = store.getState().config;
  let stopped = false;
  const pendingLookups = new Map<
    string,
    { lookup: Promise<string | null>; canUseBrowserAfter: boolean }
  >();
  const reentrantHandledStack: Array<Set<string>> = [];
  const reentrantNotifiedStack: Array<Set<string>> = [];

  function notify(name: string) {
    for (let i = 0; i < reentrantNotifiedStack.length - 1; i++) {
      reentrantNotifiedStack[i].add(name);
    }
    onChange(name);
  }

  function canUseBrowserRoute(name: string, config: ConfigState) {
    return config.isDynamicClusterEnabled && !selectDiscoveryServerNames(config).has(name);
  }

  function checkBrowserRoute(
    name: string,
    unpinnedConfig: ConfigState,
    canUseBrowserAfter: boolean
  ) {
    pendingLookups.delete(name);
    if (has(unpinnedConfig.statelessClusters, [name])) {
      notify(name);
      return;
    }

    // A stored context can also match by its original name, before or after a browser rename.
    const lookup = findKubeconfigByClusterName(name, undefined, true);
    pendingLookups.set(name, { lookup, canUseBrowserAfter });
    const finishLookup = (browserRoutePossible: boolean) => {
      if (stopped || pendingLookups.get(name)?.lookup !== lookup) return;
      pendingLookups.delete(name);
      const currentConfig = store.getState().config;
      if (
        browserRoutePossible &&
        has(selectVisibleClusters(currentConfig), [name]) &&
        canUseBrowserAfter === canUseBrowserRoute(name, currentConfig)
      ) {
        notify(name);
      }
    };
    void lookup.then(
      kubeconfig => finishLookup(kubeconfig !== null),
      error => {
        if (stopped || pendingLookups.get(name)?.lookup !== lookup) return;
        console.error('Could not check the browser route for cluster', name, error);
        // A failed read cannot rule out resources cached from a browser connection.
        finishLookup(true);
      }
    );
  }

  const unsubscribe = store.subscribe(() => {
    const config = store.getState().config;
    const previousConfig = previous;
    previous = config; // onChange may dispatch another action.
    const before = selectDiscoveryServerNames(previousConfig);
    const after = selectDiscoveryServerNames(config);
    const previousClusters = selectVisibleClusters(previousConfig);
    const modeChanged = previousConfig.isDynamicClusterEnabled !== config.isDynamicClusterEnabled;
    if (!previousClusters || (!modeChanged && before === after)) return;
    // Changing dynamic mode can switch ordinary browser connections as well as discovery origins.
    const names = modeChanged ? Object.keys(previousClusters) : new Set([...before, ...after]);
    const handledByNested = new Set<string>();
    const notifiedByNested = new Set<string>();
    reentrantHandledStack.push(handledByNested);
    reentrantNotifiedStack.push(notifiedByNested);
    try {
      for (const name of names) {
        if (stopped) return;
        if (!has(previousClusters, [name])) continue;
        const wasBrowserEligible = canUseBrowserRoute(name, previousConfig);
        const isBrowserEligible = canUseBrowserRoute(name, config);
        if (wasBrowserEligible === isBrowserEligible) continue;
        const wasKnownBrowser = wasBrowserEligible && has(previousConfig.statelessClusters, [name]);
        const currentConfig = store.getState().config;
        if (
          currentConfig !== config &&
          (!has(selectVisibleClusters(currentConfig), [name]) ||
            (!wasKnownBrowser && isBrowserEligible !== canUseBrowserRoute(name, currentConfig)))
        ) {
          continue;
        }
        const pendingMatchesLiveRoute =
          pendingLookups.get(name)?.canUseBrowserAfter === canUseBrowserRoute(name, currentConfig);
        if (
          wasKnownBrowser
            ? notifiedByNested.has(name)
            : handledByNested.has(name) && (notifiedByNested.has(name) || pendingMatchesLiveRoute)
        ) {
          continue;
        }
        for (let i = 0; i < reentrantHandledStack.length - 1; i++) {
          reentrantHandledStack[i].add(name);
        }
        checkBrowserRoute(
          name,
          wasBrowserEligible ? previousConfig : currentConfig,
          isBrowserEligible
        );
      }
    } finally {
      reentrantHandledStack.pop();
      reentrantNotifiedStack.pop();
    }
  });
  return () => {
    stopped = true;
    unsubscribe();
    pendingLookups.clear();
  };
}

export const HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL = 'headlamp.server-context.k8s.io';

export async function getRequestKubeconfig(clusterName: string): Promise<string | null> {
  if (usesDiscoveryServerContext(clusterName)) {
    return null;
  }
  let kubeconfig: string | null;
  try {
    kubeconfig = await findKubeconfigByClusterName(clusterName);
  } catch (error) {
    if (usesDiscoveryServerContext(clusterName)) {
      return null;
    }
    throw error;
  }
  return usesDiscoveryServerContext(clusterName) ? null : kubeconfig;
}

export async function getClusterWebSocketProtocol(
  clusterName: string,
  getUserId: () => string
): Promise<string | null> {
  if (usesDiscoveryServerContext(clusterName)) {
    return HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL;
  }
  let kubeconfig: string | null;
  try {
    kubeconfig = await findKubeconfigByClusterName(clusterName);
  } catch (error) {
    if (usesDiscoveryServerContext(clusterName)) {
      return HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL;
    }
    throw error;
  }
  if (usesDiscoveryServerContext(clusterName)) {
    return HEADLAMP_SERVER_CONTEXT_WS_PROTOCOL;
  }
  return kubeconfig !== null ? `base64url.headlamp.authorization.k8s.io.${getUserId()}` : null;
}
