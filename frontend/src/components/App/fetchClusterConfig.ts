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

import { Dispatch, UnknownAction } from '@reduxjs/toolkit';
import { isEqual } from 'lodash';
import { setRuntimeBackstageOrigins } from '../../helpers/backstageMessageReceiver';
import { getClusterConfigIdentity } from '../../helpers/clusterTags';
import { request } from '../../lib/k8s/api/v1/clusterRequests';
import type { Cluster } from '../../lib/k8s/cluster';
import { ConfigState, setConfig } from '../../redux/configSlice';
import store from '../../redux/stores/store';
import { setAdminSettings } from '../../settings/adminSettingsSlice';
import { parseAdminSettings } from '../../settings/parseAdminSettings';
import { fetchStatelessClusterKubeConfigs, isEqualClusterConfigs } from '../../stateless';
import { enqueueConfigOperation } from '../../stateless/configOperationQueue';
import { applyBackendThemeConfig } from './themeSlice';

let pendingConfigFetch: ReturnType<typeof fetchServerConfig> | undefined;

export function fetchClusterConfig(dispatch: Dispatch<UnknownAction>) {
  if (!pendingConfigFetch) {
    pendingConfigFetch = enqueueConfigOperation(() => fetchServerConfig(dispatch))
      .then(async config => {
        if (config.isDynamicClusterEnabled) {
          await fetchStatelessClusterKubeConfigs(dispatch);
        }
        return config;
      })
      .finally(() => {
        pendingConfigFetch = undefined;
      });
  }
  return pendingConfigFetch;
}

/**
 * Fetches /config and stores the server clusters, keeping stateless clusters
 * from local storage instead of any the server lists. Shared deployments list
 * stateless clusters only for the owner session that created them.
 *
 * @param dispatch - Redux dispatch for the config updates.
 * @returns The config that was stored.
 * @throws If the cluster config changed while the request was in flight.
 */
async function fetchServerConfig(dispatch: Dispatch<UnknownAction>) {
  const submittedIdentity = getClusterConfigIdentity(store.getState().config.clusters);
  const config = await request('/config', { timeout: 30 * 1000 }, false, false);
  const {
    clusters,
    statelessClusters,
    clusterSources,
    backstageOrigin,
    isDynamicClusterEnabled,
    defaultLightTheme,
    defaultDarkTheme,
    forceTheme,
  } = store.getState().config;
  if (getClusterConfigIdentity(clusters) !== submittedIdentity) {
    throw new Error('Cluster configuration changed while fetching cluster config');
  }
  const clustersToConfig: NonNullable<ConfigState['clusters']> = {};
  config?.clusters.forEach((cluster: Cluster) => {
    const name = cluster.meta_data?.extensions?.headlamp_info?.customName || cluster.name;
    if (
      cluster.meta_data?.source === 'dynamic_cluster' &&
      cluster.meta_data?.isStateless === true
    ) {
      return;
    }

    clustersToConfig[name] = { ...cluster, name };
  });

  const nextBackstageOrigin = config?.backstageOrigin ?? '';
  const nextDefaultLightTheme = config?.defaultLightTheme ?? '';
  const nextDefaultDarkTheme = config?.defaultDarkTheme ?? '';
  const nextForceTheme = config?.forceTheme ?? '';
  setRuntimeBackstageOrigins(nextBackstageOrigin);
  const configToStore = {
    ...config,
    clusterSources: config.clusterSources ?? [],
    clusters: clustersToConfig,
    oidcAutoLogin: config.oidcAutoLogin,
    backstageOrigin: nextBackstageOrigin,
    defaultLightTheme: nextDefaultLightTheme,
    defaultDarkTheme: nextDefaultDarkTheme,
    forceTheme: nextForceTheme,
  };
  if (clusters === null) {
    dispatch(setConfig(configToStore));
  } else if (
    isEqualClusterConfigs(clusters, clustersToConfig) ||
    (config.isDynamicClusterEnabled ?? isDynamicClusterEnabled) !== isDynamicClusterEnabled ||
    (backstageOrigin ?? '') !== nextBackstageOrigin ||
    (defaultLightTheme ?? '') !== nextDefaultLightTheme ||
    (defaultDarkTheme ?? '') !== nextDefaultDarkTheme ||
    (forceTheme ?? '') !== nextForceTheme ||
    !isEqual(clusterSources, configToStore.clusterSources)
  ) {
    const mergedClusters = { ...clustersToConfig };
    const browserClusters = config.isDynamicClusterEnabled === false ? null : statelessClusters;
    Object.entries(browserClusters ?? {}).forEach(([key, cluster]) => {
      if (!mergedClusters[key]) {
        mergedClusters[key] = cluster;
      }
    });
    Object.entries(mergedClusters).forEach(([key, cluster]) => {
      if (clusters[key]?.useToken !== undefined) {
        mergedClusters[key] = { ...cluster, useToken: clusters[key].useToken };
      }
    });
    dispatch(setConfig({ ...configToStore, clusters: mergedClusters }));
  }
  const nextAdminSettings = parseAdminSettings(config?.adminSettings ?? {});
  const currentAdminSettings = store.getState().adminSettings;
  if (
    !isEqual(
      {
        defaults: currentAdminSettings.defaults,
        display: currentAdminSettings.display,
        clusterDefinedSettings: currentAdminSettings.clusterDefinedSettings,
        clusterDefined: currentAdminSettings.clusterDefined,
        sources: currentAdminSettings.sources,
      },
      nextAdminSettings
    )
  ) {
    dispatch(setAdminSettings(nextAdminSettings));
  }
  dispatch(
    applyBackendThemeConfig({
      defaultLightTheme: config?.defaultLightTheme,
      defaultDarkTheme: config?.defaultDarkTheme,
      forceTheme: config?.forceTheme,
    })
  );

  return configToStore;
}
