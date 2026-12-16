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

import { configureStore } from '@reduxjs/toolkit';
import { SnackbarProvider } from 'notistack';
import { PropsWithChildren, useEffect, useRef, useState } from 'react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route } from 'react-router-dom';
import type { ConfigState } from '../redux/configSlice';
import { setConfig } from '../redux/configSlice';
import { addEventCallback, HeadlampEvent } from '../redux/headlampEventSlice';
import defaultStore from '../redux/stores/store';

/**
 * Origin (scheme/host/port) of the dev/test backend that MSW handlers intercept
 * in stories and tests. Matches the default dev backend port used by `getAppUrl`
 * (4466) but intentionally omits any baseUrl/trailing slash.
 */
export const API_BASE = 'http://localhost:4466';

/**
 * Collects the Headlamp events dispatched while a test runs, so tests can assert
 * on the plugin-facing event contract (type + payload).
 *
 * Event callbacks cannot be unregistered, so every call gets its own array.
 */
export function recordHeadlampEvents(store: { dispatch: (action: any) => any } = defaultStore) {
  const events: HeadlampEvent[] = [];
  store.dispatch(addEventCallback(event => events.push(event)));
  return events;
}

export type TestContextProps = PropsWithChildren<{
  store?: ReturnType<typeof configureStore>;
  routerMap?: Record<string, string>;
  urlPrefix?: string;
  urlSearchParams?: {
    [key: string]: string;
  };
  /**
   * Clusters to expose through the production singleton store while rendering.
   * Some components read it directly instead of through the Provider.
   */
  singletonClusters?: ConfigState['clusters'];
}>;

function replaceSingletonClusters(clusters: ConfigState['clusters']) {
  const config = defaultStore.getState().config;
  defaultStore.dispatch(
    setConfig({
      clusters,
      clusterSources: config.clusterSources,
      isDynamicClusterEnabled: config.isDynamicClusterEnabled,
      namespaceDiscoveryEnabled: config.namespaceDiscoveryEnabled,
      allowKubeconfigChanges: config.allowKubeconfigChanges,
      defaultPodDebugImage: config.defaultPodDebugImage,
      defaultNodeShellImage: config.defaultNodeShellImage,
      defaultNodeShellNamespace: config.defaultNodeShellNamespace,
      defaultLightTheme: config.defaultLightTheme,
      defaultDarkTheme: config.defaultDarkTheme,
      forceTheme: config.forceTheme,
      oidcAutoLogin: config.oidcAutoLogin ?? undefined,
      backstageOrigin: config.backstageOrigin,
    })
  );
}

export function TestContext(props: TestContextProps) {
  const { store, routerMap, urlPrefix = '', urlSearchParams, singletonClusters, children } = props;
  const previousSingletonClusters = useRef(defaultStore.getState().config.clusters);
  const restoresSingletonClusters = useRef(singletonClusters !== undefined);
  useState(() => {
    if (singletonClusters !== undefined) {
      replaceSingletonClusters(singletonClusters);
    }
    return true;
  });
  useEffect(
    () => () => {
      if (restoresSingletonClusters.current) {
        replaceSingletonClusters(previousSingletonClusters.current);
      }
    },
    []
  );
  let url = '';
  let routePath = '';

  for (const [key, value] of Object.entries(routerMap || {})) {
    // Add the prefix : to the key to make it a param if needed.
    routePath += '/' + (key.startsWith(':') ? key : ':' + key);
    url += '/' + value;
  }

  if (!!urlPrefix) {
    const prefix = urlPrefix.endsWith('/') ? urlPrefix.slice(0, -1) : urlPrefix;
    url = prefix + url;
    routePath = prefix + routePath;
  }

  if (!!urlSearchParams) {
    url += '?' + new URLSearchParams(urlSearchParams).toString();
  }

  return (
    <Provider store={store || defaultStore}>
      <SnackbarProvider>
        <MemoryRouter initialEntries={url ? [url] : undefined}>
          {routePath ? <Route path={routePath}>{children}</Route> : children}
        </MemoryRouter>
      </SnackbarProvider>
    </Provider>
  );
}
