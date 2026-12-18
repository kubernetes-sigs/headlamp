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

import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createBrowserHistory, createHashHistory, createMemoryHistory } from 'history';
import React from 'react';
import { MemoryRouter, Router } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getSelectedClusters } from '../../lib/cluster';
import { kubeObjectQueryKey } from '../../lib/k8s/api/v2/hooks';
import ConfigMap from '../../lib/k8s/configMap';
import Secret from '../../lib/k8s/secret';
import { createClusterHistory } from '../../lib/router/clusterHistory';
import { Activity } from '../activity/Activity';
import Link from './Link';

let mockDrawerMode: { isDetailDrawerEnabled: boolean; detailsDrawerLocation?: string } = {
  isDetailDrawerEnabled: false,
};

vi.mock('../../redux/hooks', () => ({
  useTypedSelector: (selector: (state: any) => any) => selector({ drawerMode: mockDrawerMode }),
}));
vi.mock('../../lib/router/getRoute', () => ({
  getRoute: (name: string) => {
    if (name === 'settingsCluster' || name === 'settingsClusterHomeContext') {
      return { path: '/settings/cluster', useClusterURL: false };
    }
    if (name === 'Pod') {
      return { path: '/pods/:namespace/:name', useClusterURL: true };
    }
    return undefined;
  },
}));
vi.mock('../../lib/k8s/api/v2/hooks', async importOriginal => ({
  ...(await importOriginal<typeof import('../../lib/k8s/api/v2/hooks')>()),
  useEndpoints: () => ({ endpoint: { version: 'v1', resource: 'secrets' } }),
}));

const clients: QueryClient[] = [];
afterEach(() => {
  clients.splice(0).forEach(client => client.clear());
  mockDrawerMode = { isDetailDrawerEnabled: false };
  vi.restoreAllMocks();
});

function renderSecretLink(dataCount?: number, cached = false, missingKind = false, active = false) {
  const client = new QueryClient();
  clients.push(client);
  const full = new Secret(
    {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: 'example',
        namespace: 'default',
        uid: 'example',
        creationTimestamp: '2026-01-01T00:00:00Z',
      },
      type: 'Opaque',
      data: { token: 'dmFsdWU=' },
    },
    'test'
  );
  const row =
    dataCount === undefined
      ? full
      : new Secret(
          {
            ...full.jsonData,
            data: {},
            dataCount,
          },
          'test'
        );
  if (missingKind) Reflect.deleteProperty(row.jsonData, 'kind');
  vi.spyOn(row, 'getDetailsLink').mockReturnValue('/secret/example');
  const key = kubeObjectQueryKey({
    cluster: 'test',
    endpoint: { version: 'v1', resource: 'secrets' },
    namespace: 'default',
    name: 'example',
  });
  if (cached) client.setQueryData(key, full);
  const fetch = vi.fn().mockResolvedValue(full);
  const observer = active
    ? new QueryObserver(client, {
        queryKey: key,
        queryFn: fetch,
        staleTime: Infinity,
      })
    : undefined;
  const unsubscribe = observer ? observer.subscribe(() => {}) : () => {};
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Link kubeObject={row}>example</Link>
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole('link', { name: 'example' }));
  return { client, key, full, fetch, unsubscribe };
}

it.each(['browser', 'hash'] as const)(
  'preserves resource detail link identity in %s history',
  mode => {
    const previousUrl = window.location.pathname + window.location.search + window.location.hash;
    for (const [path, cluster] of [
      ['/c/50%25off/pods/default/example', '50%off'],
      ['/c/M%C3%BCnchen/pods/default/example', 'München'],
      ['/c/team%2Bprod/pods/default/example', 'team+prod'],
      ['/c/%2541/pods/default/example', '%41'],
    ]) {
      window.history.replaceState({}, '', mode === 'browser' ? '/settings' : '/#/settings');
      const makeHistory = () => (mode === 'browser' ? createBrowserHistory() : createHashHistory());
      const navigation = createClusterHistory(makeHistory());
      const cleanup = navigation.start();
      const client = new QueryClient();
      clients.push(client);
      const object = new ConfigMap(
        {
          apiVersion: 'v1',
          kind: 'ConfigMap',
          metadata: {
            name: 'example',
            namespace: 'default',
            uid: 'example',
            creationTimestamp: '2026-01-01T00:00:00Z',
          },
        },
        cluster
      );
      vi.spyOn(object, 'getDetailsLink').mockReturnValue(path);
      const view = render(
        <QueryClientProvider client={client}>
          <Router history={navigation.history}>
            <Link kubeObject={object}>example</Link>
          </Router>
        </QueryClientProvider>
      );
      try {
        const href = `${mode === 'hash' ? '#' : ''}${path}`;
        const link = view.getByRole('link', { name: 'example' });
        expect(link.getAttribute('href')).toBe(href);
        fireEvent.click(link);
        expect(getSelectedClusters([], navigation.getPending()?.location.pathname)).toEqual([
          cluster,
        ]);
        navigation.commit(navigation.getPending()!);
        expect(getSelectedClusters()).toEqual([cluster]);
        expect(
          getSelectedClusters([], createClusterHistory(makeHistory()).history.location.pathname)
        ).toEqual([cluster]);
      } finally {
        view.unmount();
        cleanup();
      }
    }
    window.history.replaceState({}, '', previousUrl);
  }
);

describe('settings links', () => {
  it.each([
    [undefined, undefined, 'east', { c: 'east' }],
    ['', undefined, 'east', { c: 'east' }],
    [{}, undefined, 'east', { c: 'east' }],
    ['?tab=access', undefined, 'east', { c: 'east', tab: 'access' }],
    [{ tab: 'access', c: 'other' }, 'east', 'other', { c: 'east', tab: 'access' }],
    ['?tab=access', 'east', undefined, { c: 'east', tab: 'access' }],
  ] as const)(
    'merges search %s without dropping the explicit cluster',
    (search, cluster, active, expected) => {
      const view = render(
        <MemoryRouter>
          <Link
            routeName="settingsCluster"
            params={{ cluster }}
            activeCluster={active}
            search={search}
          >
            settings
          </Link>
        </MemoryRouter>
      );
      const href = view.getByRole('link', { name: 'settings' }).getAttribute('href')!;
      expect(Object.fromEntries(new URL(href, 'http://localhost').searchParams)).toEqual(expected);
    }
  );

  it('adds an explicit cluster to the home-context settings URL', () => {
    const view = render(
      <MemoryRouter>
        <Link routeName="settingsClusterHomeContext" activeCluster="team+prod" search="?tab=access">
          settings
        </Link>
      </MemoryRouter>
    );
    const href = view.getByRole('link', { name: 'settings' }).getAttribute('href')!;
    expect(Object.fromEntries(new URL(href, 'http://localhost').searchParams)).toEqual({
      c: 'team+prod',
      tab: 'access',
    });
  });
});

describe('Secret detail cache when following a resource link', () => {
  it('uses the Secret class when compact row kind is absent', () => {
    const { client, key, full } = renderSecretLink(1, true, true);
    expect(client.getQueryData(key)).toBe(full);
  });

  it('refetches an active full Secret query after following a compact row', async () => {
    const { fetch, unsubscribe } = renderSecretLink(1, true, false, true);
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    unsubscribe();
  });

  it('still seeds non-Secret objects', () => {
    const client = new QueryClient();
    clients.push(client);
    const object = new ConfigMap(
      {
        apiVersion: 'v1',
        kind: 'ConfigMap',
        metadata: {
          name: 'example',
          namespace: 'default',
          uid: 'example',
          creationTimestamp: '2026-01-01T00:00:00Z',
        },
        data: {},
      },
      'test'
    );
    vi.spyOn(object, 'getDetailsLink').mockReturnValue('/configmap/example');
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Link kubeObject={object}>configmap</Link>
        </MemoryRouter>
      </QueryClientProvider>
    );
    fireEvent.click(screen.getByRole('link', { name: 'configmap' }));
    const key = kubeObjectQueryKey({
      cluster: 'test',
      endpoint: { version: 'v1', resource: 'secrets' },
      namespace: 'default',
      name: 'example',
    });
    expect(client.getQueryData(key)).toBe(object);
  });

  it.each([0, 1])(
    'does not replace a full cached Secret with a compact row showing %i keys',
    dataCount => {
      const { client, key, full } = renderSecretLink(dataCount, true);
      expect(client.getQueryData(key)).toBe(full);
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
    }
  );

  it.each([0, 1])(
    'does not seed an empty detail cache with a compact row showing %i keys',
    dataCount => {
      const { client, key } = renderSecretLink(dataCount);
      expect(client.getQueryData(key)).toBeUndefined();
      expect(client.getQueryState(key)).toBeUndefined();
    }
  );

  it('still seeds and invalidates the detail cache for a full Secret', () => {
    const { client, key, full } = renderSecretLink();
    expect(client.getQueryData(key)).toBe(full);
    expect(client.getQueryState(key)?.isInvalidated).toBe(true);
  });
});

describe('drawer mode with search query parameters', () => {
  it.each([
    ['Window mode', true, { view: 'logs', container: 'worker' }],
    ['Window mode with string search', true, '?view=logs&container=worker'],
    ['Full page mode', false, { view: 'logs', container: 'worker' }],
  ] as const)(
    'navigates with log query parameters in %s instead of intercepting with a generic details drawer',
    (_label, drawerEnabled, search) => {
      mockDrawerMode = {
        isDetailDrawerEnabled: drawerEnabled,
        detailsDrawerLocation: 'window',
      };
      const launchSpy = vi.spyOn(Activity, 'launch').mockImplementation(() => {});
      const history = createMemoryHistory({
        initialEntries: ['/c/my-cluster/deployments/default/web'],
      });

      render(
        <Router history={history}>
          <Link
            routeName="Pod"
            params={{ namespace: 'default', name: 'web-abc' }}
            activeCluster="my-cluster"
            search={search}
          >
            web-abc
          </Link>
        </Router>
      );

      fireEvent.click(screen.getByRole('link', { name: 'web-abc' }));

      expect(launchSpy).not.toHaveBeenCalled();
      expect(history.location.pathname).toBe('/c/my-cluster/pods/default/web-abc');
      expect(Object.fromEntries(new URLSearchParams(history.location.search))).toEqual({
        view: 'logs',
        container: 'worker',
      });
    }
  );

  it.each([undefined, '', '?', {}] as const)(
    'still opens ordinary Pod links in Window mode when search is %s',
    search => {
      mockDrawerMode = {
        isDetailDrawerEnabled: true,
        detailsDrawerLocation: 'window',
      };
      const launchSpy = vi.spyOn(Activity, 'launch').mockImplementation(() => {});
      const history = createMemoryHistory({
        initialEntries: ['/c/my-cluster/deployments/default/web'],
      });

      render(
        <Router history={history}>
          <Link
            routeName="Pod"
            params={{ namespace: 'default', name: 'web-abc' }}
            activeCluster="my-cluster"
            search={search}
          >
            web-abc
          </Link>
        </Router>
      );

      fireEvent.click(screen.getByRole('link', { name: 'web-abc' }));

      expect(launchSpy).toHaveBeenCalledOnce();
      expect(launchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'details',
          location: 'window',
          cluster: 'my-cluster',
        })
      );
      expect(history.location.pathname).toBe('/c/my-cluster/deployments/default/web');
    }
  );
});
