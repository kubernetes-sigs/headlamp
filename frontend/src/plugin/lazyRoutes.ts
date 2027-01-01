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

import type { ComponentType } from 'react';
import { createElement, lazy } from 'react';
import type { Route } from '../lib/router/Route';
import { fetchPluginResource } from './fetchPluginResource';

const routeNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
type RouteLoader = (routeName: string) => Promise<{ default: ComponentType }>;
let currentLoader: RouteLoader | undefined;

export function withPluginRouteLoader(load: RouteLoader | undefined, initialize: () => void) {
  const previous = currentLoader;
  currentLoader = load;
  try {
    initialize();
  } finally {
    currentLoader = previous;
  }
}

export function lazyPluginRoute(routeName: string): Route['component'] {
  const load = currentLoader;
  if (!load || !routeNamePattern.test(routeName)) {
    throw new Error('Lazy plugin routes must be registered from an installed plugin entry point.');
  }
  const Component = lazy(() => load(routeName));
  // Route specs live in Redux, which freezes objects. Keep React's mutable
  // lazy component behind a function so its load state stays outside Redux.
  return function LazyPluginRoute() {
    return createElement(Component);
  };
}

export function createPluginRouteLoader(
  pluginDirectory: string,
  routes: ReadonlySet<string>,
  headers: HeadersInit,
  execute: (source: string) => unknown
): RouteLoader {
  return async routeName => {
    if (!routeNamePattern.test(routeName) || !routes.has(routeName)) {
      throw new Error(`Plugin route "${routeName}" is missing from the plugin manifest.`);
    }

    const url = `${pluginDirectory}/lazy-routes/${routeName}.js`;
    const source = await fetchPluginResource(url, headers, response => {
      if (!response.ok) throw new Error(`Unable to load plugin route "${routeName}".`);
      return response.text();
    });
    const component = execute(`${source}\nreturn HeadlampLazyRoute;`);
    if (typeof component !== 'function') {
      throw new Error(`Plugin route "${routeName}" must export a component function.`);
    }

    return { default: component as ComponentType };
  };
}
