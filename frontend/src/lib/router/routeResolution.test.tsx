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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NotFoundComponent from '../../components/404';
import routesReducer, { setRoute } from '../../redux/routesSlice';
import type { AppStore } from '../../redux/stores/store';
import { setStore } from './createRouteURL';
import { setDefaultRoutes } from './getDefaultRoutes';
import {
  createRouteURL,
  getDefaultRoutes,
  getRoute,
  getRoutePath,
  getRouteUseClusterURL,
  NotFoundRoute,
  type Route,
} from './index';

function makeRoute(overrides: Partial<Route> = {}): Route {
  return {
    path: '/test',
    sidebar: null,
    component: () => null,
    ...overrides,
  };
}

/** Points the current browser URL at the given path, so the cluster is read from it. */
function visit(path: string) {
  window.history.pushState({}, '', path);
}

afterEach(() => {
  vi.restoreAllMocks();
  visit('/');
});

describe('getRoute', () => {
  it('returns undefined when no route name is given', () => {
    expect(getRoute()).toBeUndefined();
    expect(getRoute('')).toBeUndefined();
  });

  it('returns the default route with the given name', () => {
    expect(getRoute('Pods')).toBe(getDefaultRoutes().Pods);
  });

  it('ignores the case of the route name', () => {
    expect(getRoute('pods')).toBe(getDefaultRoutes().Pods);
    expect(getRoute('PODS')).toBe(getDefaultRoutes().Pods);
    expect(getRoute('daemonsets')).toBe(getDefaultRoutes().DaemonSets);
  });

  it('keeps routes whose names differ only by case apart', () => {
    // "DaemonSet" (details) and "DaemonSets" (list) must not be confused.
    expect(getRoute('daemonset')).toBe(getDefaultRoutes().DaemonSet);
    expect(getRoute('daemonset')).not.toBe(getDefaultRoutes().DaemonSets);
  });

  it('returns undefined for an unknown route', () => {
    expect(getRoute('no-such-route')).toBeUndefined();
  });
});

describe('setDefaultRoutes', () => {
  it('replaces the default routes in place', () => {
    const routes = getDefaultRoutes();
    const original = { ...routes };
    const replacement = makeRoute({ path: '/replacement' });

    try {
      setDefaultRoutes({ replacement });

      // Callers keep the same object, but only the new routes are in it.
      expect(getDefaultRoutes()).toBe(routes);
      expect(Object.keys(routes)).toEqual(['replacement']);
      expect(getRoute('Pods')).toBeUndefined();
      expect(getRoute('replacement')).toBe(replacement);
    } finally {
      setDefaultRoutes(original);
    }

    expect(getRoute('Pods')).toBe(original.Pods);
  });
});

describe('getRouteUseClusterURL', () => {
  it('uses a cluster URL by default', () => {
    expect(getRouteUseClusterURL(makeRoute())).toBe(true);
  });

  it('follows useClusterURL when it is set', () => {
    expect(getRouteUseClusterURL(makeRoute({ useClusterURL: true }))).toBe(true);
    expect(getRouteUseClusterURL(makeRoute({ useClusterURL: false }))).toBe(false);
  });

  it('falls back to the deprecated noCluster and warns about it', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // noCluster: true means the route does *not* use a cluster URL.
    expect(getRouteUseClusterURL(makeRoute({ noCluster: true }))).toBe(false);
    expect(getRouteUseClusterURL(makeRoute({ noCluster: false }))).toBe(true);

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0][0]).toContain('noCluster is deprecated');
  });

  it('prefers useClusterURL over noCluster without warning', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // The two flags disagree in both cases, so only useClusterURL decides the result.
    expect(getRouteUseClusterURL(makeRoute({ useClusterURL: true, noCluster: true }))).toBe(true);
    expect(getRouteUseClusterURL(makeRoute({ useClusterURL: false, noCluster: false }))).toBe(
      false
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('matches the default routes that are outside of a cluster', () => {
    const routes = getDefaultRoutes();

    expect(getRouteUseClusterURL(routes.Pods)).toBe(true);
    expect(getRouteUseClusterURL(routes.chooser)).toBe(false);
    expect(getRouteUseClusterURL(routes.settings)).toBe(false);
  });
});

describe('getRoutePath', () => {
  it('prefixes cluster routes with the cluster parameter', () => {
    expect(getRoutePath(makeRoute({ path: '/pods' }))).toBe('/c/:cluster/pods');
    expect(getRoutePath(getDefaultRoutes().Pod)).toBe('/c/:cluster/pods/:namespace/:name');
  });

  it('keeps the path of routes that do not use a cluster URL', () => {
    expect(getRoutePath(makeRoute({ path: '/settings', useClusterURL: false }))).toBe('/settings');
    expect(getRoutePath(getDefaultRoutes().notifications)).toBe('/notifications');
  });

  it('never prefixes the not found route', () => {
    expect(getRoutePath(NotFoundRoute)).toBe('*');
  });
});

describe('NotFoundRoute', () => {
  it('matches any path and does not need auth or a sidebar', () => {
    expect(NotFoundRoute.path).toBe('*');
    expect(NotFoundRoute.noAuthRequired).toBe(true);
    expect(NotFoundRoute.sidebar).toBeNull();
  });

  it('shows the not found page', () => {
    expect(NotFoundRoute.component().type).toBe(NotFoundComponent);
  });

  it('is not one of the default routes', () => {
    // It is matched last on purpose, so it must not be in the default routes table.
    const paths = Object.values(getDefaultRoutes()).map(route => route.path);
    expect(paths).not.toContain(NotFoundRoute.path);
  });
});

describe('createRouteURL with the default routes', () => {
  it('returns an empty string when no route name is given', () => {
    expect(createRouteURL()).toBe('');
    expect(createRouteURL('')).toBe('');
  });

  it('returns an empty string for an unknown route', () => {
    expect(createRouteURL('no-such-route')).toBe('');
  });

  it('builds a cluster URL from the given cluster', () => {
    expect(createRouteURL('Pods', { cluster: 'my-cluster' })).toBe('/c/my-cluster/pods');
  });

  it('ignores the case of the route name', () => {
    expect(createRouteURL('pods', { cluster: 'my-cluster' })).toBe('/c/my-cluster/pods');
  });

  it('fills in the route parameters', () => {
    expect(
      createRouteURL('Pod', { cluster: 'my-cluster', namespace: 'default', name: 'nginx' })
    ).toBe('/c/my-cluster/pods/default/nginx');
  });

  it('takes the cluster from the current URL when none is given', () => {
    visit('/c/from-url/workloads');

    expect(createRouteURL('nodes')).toBe('/c/from-url/nodes');
  });

  it('prefers the given cluster over the one in the current URL', () => {
    visit('/c/from-url/workloads');

    expect(createRouteURL('nodes', { cluster: 'given' })).toBe('/c/given/nodes');
  });

  it('returns the root URL for a cluster route when no cluster is known', () => {
    visit('/settings/general');

    expect(createRouteURL('nodes')).toBe('/');
  });

  it('builds URLs for routes outside of a cluster without a cluster', () => {
    expect(createRouteURL('settings')).toBe('/settings/general');
    expect(createRouteURL('pluginDetails', { name: 'my-plugin', type: 'shipped' })).toBe(
      '/settings/plugins/my-plugin/shipped'
    );
  });

  it('leaves out optional parameters that are not given', () => {
    expect(createRouteURL('pluginDetails', { name: 'my-plugin' })).toBe(
      '/settings/plugins/my-plugin'
    );
  });

  it('points the cluster settings route at the cluster settings page', () => {
    expect(createRouteURL('settingsCluster', { cluster: 'my-cluster' })).toBe(
      '/settings/cluster?c=my-cluster'
    );
  });

  it('uses the current cluster for the cluster settings route', () => {
    visit('/c/from-url/pods');

    expect(createRouteURL('settingsCluster')).toBe('/settings/cluster?c=from-url');
  });

  it('returns an empty string and warns when required parameters are missing', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(createRouteURL('Pod', { cluster: 'my-cluster' })).toBe('');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('"Pod"');
  });
});

describe('createRouteURL with routes from the store', () => {
  let store: ReturnType<typeof makeStore>;

  function makeStore() {
    return configureStore({ reducer: { routes: routesReducer } });
  }

  beforeEach(() => {
    store = makeStore();
    // createRouteURL only reads `routes` from the state.
    setStore(store as unknown as AppStore);
  });

  afterEach(() => {
    setStore(undefined as unknown as AppStore);
  });

  it('still finds the default routes when the store has no routes', () => {
    expect(createRouteURL('Pods', { cluster: 'my-cluster' })).toBe('/c/my-cluster/pods');
  });

  it('finds a stored route by its name, ignoring case', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.dispatch(
      setRoute(makeRoute({ path: '/my-plugin/:name', name: 'My Plugin', useClusterURL: false }))
    );

    expect(createRouteURL('my plugin', { name: 'foo' })).toBe('/my-plugin/foo');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('puts stored cluster routes under the cluster', () => {
    store.dispatch(setRoute(makeRoute({ path: '/my-plugin', name: 'My Plugin' })));

    expect(createRouteURL('My Plugin', { cluster: 'my-cluster' })).toBe('/c/my-cluster/my-plugin');
  });

  it('finds a stored route by its path but warns that it is deprecated', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.dispatch(
      setRoute(makeRoute({ path: '/My-Plugin', name: 'My Plugin', useClusterURL: false }))
    );

    expect(createRouteURL('/my-plugin')).toBe('/My-Plugin');
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain('[Deprecation]');
  });

  it('does not warn when the name matches even if a path also matches', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    store.dispatch(
      setRoute(makeRoute({ path: 'samename', name: 'samename', useClusterURL: false }))
    );

    expect(createRouteURL('samename')).toBe('samename');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('lets a stored route take over a default route with the same name', () => {
    store.dispatch(
      setRoute(makeRoute({ path: '/custom-pods', name: 'Pods', useClusterURL: false }))
    );

    expect(createRouteURL('Pods')).toBe('/custom-pods');
  });
});
