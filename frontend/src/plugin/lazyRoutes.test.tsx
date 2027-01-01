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

import { render, screen } from '@testing-library/react';
import React, { Suspense } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import store from '../redux/stores/store';
import { fetchAndExecutePlugins } from './index';
import { createPluginRouteLoader, lazyPluginRoute, withPluginRouteLoader } from './lazyRoutes';
import { runPlugin } from './runPlugin';

afterEach(() => vi.unstubAllGlobals());

describe('lazy plugin routes', () => {
  it('fetches the declared bundle once when the route renders', async () => {
    const fetch = vi.fn(
      async () =>
        new Response('var HeadlampLazyRoute = function Page() { return "Deferred page"; };')
    );
    vi.stubGlobal('fetch', fetch);

    const loader = createPluginRouteLoader(
      '/static-plugins/sample',
      new Set(['details']),
      {},
      source =>
        runPlugin(
          source,
          'sample',
          '1.0',
          error => {
            throw error;
          },
          Function,
          [],
          []
        )
    );
    let Route!: ReturnType<typeof lazyPluginRoute>;
    withPluginRouteLoader(loader, () => {
      Route = lazyPluginRoute('details');
    });
    expect(fetch).not.toHaveBeenCalled();

    const mount = () =>
      render(
        <Suspense fallback="Loading">
          <Route />
        </Suspense>
      );
    const first = mount();
    expect(await screen.findByText('Deferred page')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith(
      '/static-plugins/sample/lazy-routes/details.js',
      expect.anything()
    );
    first.unmount();
    mount();
    expect(await screen.findByText('Deferred page')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('registers an installed plugin route while deferring its component file', async () => {
    const plugin = {
      name: 'deferred',
      source: 'shipped',
      type: 'shipped',
      path: 'static-plugins/deferred',
    };
    const fetch = vi.fn(async (input: string) => {
      const url = new URL(input, 'http://localhost');
      if (url.pathname === '/plugins') return new Response(JSON.stringify([plugin]));
      if (url.pathname.endsWith('/package.json')) {
        return new Response(
          JSON.stringify({
            name: 'deferred',
            version: '1.0.0',
            devDependencies: { '@kinvolk/headlamp-plugin': '1.0.0' },
            headlamp: { lazyRoutes: { details: 'src/Details.tsx' } },
          })
        );
      }
      if (url.pathname.endsWith('/main.js')) {
        return new Response(
          'pluginLib.registerLazyRoute({ path: "/deferred-fixture", sidebar: null }, "details");'
        );
      }
      if (url.pathname.endsWith('/lazy-routes/details.js')) {
        return new Response(
          'var HeadlampLazyRoute = function Page() { return "Installed lazy route"; };'
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('desktopApi', undefined);
    await fetchAndExecutePlugins([], vi.fn(), vi.fn());
    expect(fetch.mock.calls.some(([url]) => url.includes('/lazy-routes/'))).toBe(false);

    const Route = store.getState().routes.routes['/deferred-fixture'].component;
    render(
      <Suspense fallback="Loading">
        <Route />
      </Suspense>
    );
    expect(await screen.findByText('Installed lazy route')).toBeInTheDocument();
  });

  it('rejects undeclared route names before fetching and rejects missing bundles', async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);

    const execute = vi.fn();
    const loader = createPluginRouteLoader(
      '/static-plugins/sample',
      new Set(['details']),
      {},
      execute
    );
    await expect(loader('unknown')).rejects.toThrow('missing from the plugin manifest');
    expect(fetch).not.toHaveBeenCalled();
    await expect(loader('details')).rejects.toThrow('Unable to load plugin route');
    expect(execute).not.toHaveBeenCalled();
  });

  it('restores the registration scope when plugin setup fails', () => {
    const loader = vi.fn();
    expect(() =>
      withPluginRouteLoader(loader, () => {
        throw Error('registration failed');
      })
    ).toThrow('registration failed');
    expect(() => lazyPluginRoute('details')).toThrow('installed plugin entry point');
  });
});
