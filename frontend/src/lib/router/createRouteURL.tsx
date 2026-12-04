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

import { generatePath } from 'react-router';
import type { AppStore } from '../../redux/stores/store';
import { getCluster, getClusterPathParam } from '../cluster';
import { getRoute } from './getRoute';
import { getRoutePath } from './getRoutePath';
import { getRouteUseClusterURL } from './getRouteUseClusterURL';

export interface RouteURLProps {
  /**
   * A raw cluster name, or a legacy preformatted selection with literal `+`
   * separators (for example, `east+west`). For a name containing a literal `+`,
   * use `clusterPathParam: formatClusterPathParam([name])` to avoid ambiguity.
   * `getClusterPathParam()` can also supply an existing preformatted selection.
   */
  cluster?: string;
  /**
   * A preformatted cluster path parameter, used without further encoding. Use
   * `formatClusterPathParam(clusters)` for raw names or `getClusterPathParam()`
   * for the current selection. Takes precedence over `cluster`.
   */
  clusterPathParam?: string;
  [prop: string]: any;
}

const storeRef: { current?: AppStore } = { current: undefined };

function getStore() {
  return storeRef.current;
}
/**
 * This is so we can access the store from anywhere, but not import it directly.
 * @param newStore
 */
export function setStore(newStore: AppStore) {
  storeRef.current = newStore;
}

export function generateClusterPath(
  path: string,
  cluster: string,
  params: Record<string, any> = {}
): string {
  const clusterPlaceholder = '__headlamp_cluster_placeholder__';
  return generatePath(path, { ...params, cluster: clusterPlaceholder }).replace(
    clusterPlaceholder,
    () => cluster
  );
}

/**
 * Generates a route URL. `cluster` retains legacy `+` selection separators;
 * use `clusterPathParam: formatClusterPathParam([name])` when a raw cluster name
 * contains `+` or when passing an explicitly preformatted selection.
 */
export function createRouteURL(routeName?: string, params: RouteURLProps = {}) {
  if (!routeName) return '';

  const store = getStore();
  const storeRoutes = !store ? {} : store.getState().routes.routes;

  // First try to find by name
  const matchingStoredRouteByName =
    storeRoutes &&
    Object.entries(storeRoutes).find(
      ([, route]) => route.name?.toLowerCase() === routeName.toLowerCase()
    )?.[1];

  // Then try to find by path
  const matchingStoredRouteByPath =
    storeRoutes &&
    Object.entries(storeRoutes).find(([key]) => key.toLowerCase() === routeName.toLowerCase())?.[1];

  if (matchingStoredRouteByPath && !matchingStoredRouteByName) {
    console.warn(
      `[Deprecation] Route "${routeName}" was found by path instead of name. ` +
        'Please use route names instead of paths when calling createRouteURL.'
    );
  }

  const route = matchingStoredRouteByName || matchingStoredRouteByPath || getRoute(routeName);

  if (!route) {
    return '';
  }

  let clusterPathParam = params.clusterPathParam;
  if (clusterPathParam === undefined && params.cluster !== undefined) {
    const cluster = params.cluster;
    clusterPathParam = cluster.includes('+')
      ? cluster
          .split('+')
          .map(segment =>
            segment
              .split(/(%[0-9a-f]{2})/i)
              .map((part, index) => (index % 2 === 0 ? encodeURIComponent(part) : part))
              .join('')
          )
          .join('+')
      : encodeURIComponent(cluster);
  }
  if (!clusterPathParam && getRouteUseClusterURL(route)) {
    clusterPathParam = getClusterPathParam();
    if (!clusterPathParam) return '/';
  }
  const fullParams = {
    selected: undefined,
    ...params,
  };

  // @todo: Remove this hack once we support redirection in routes
  if (routeName === 'settingsCluster') {
    let queryCluster = params.cluster ?? getCluster();
    if (params.clusterPathParam !== undefined) {
      queryCluster = params.clusterPathParam.split('+')[0];
      try {
        queryCluster = decodeURIComponent(queryCluster);
      } catch {
        // Leave malformed manually supplied parameters unchanged.
      }
    }
    return `/settings/cluster?c=${encodeURIComponent(String(queryCluster))}`;
  }

  const url = getRoutePath(route);
  try {
    const encodedCluster = clusterPathParam;
    // generatePath throws when required params are missing (e.g. plugin :namespace routes during init).
    return typeof encodedCluster === 'string'
      ? generateClusterPath(url, encodedCluster, fullParams)
      : generatePath(url, fullParams);
  } catch (err) {
    console.warn(
      `[createRouteURL] Failed to generate URL for route "${routeName}" with path "${url}":`,
      err
    );
    return '';
  }
}
