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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLocation } from 'react-router-dom';
import { FixedSizeList } from 'react-window';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../App';
import Endpoints from '../../lib/k8s/endpoints';
import { KubeObject, KubeObjectClass } from '../../lib/k8s/KubeObject';
import Pod from '../../lib/k8s/pod';
import { getDefaultRoutes } from '../../lib/router/getDefaultRoutes';
import { setConfig } from '../../redux/configSlice';
import { setDetailDrawerEnabled } from '../../redux/drawerModeSlice';
import { setRoute } from '../../redux/routesSlice';
import store from '../../redux/stores/store';
import { TestContext } from '../../test';
import { Activity } from '../activity/Activity';
import { setTheme } from '../App/themeSlice';
import {
  findRenderedOptionIndex,
  flattenAutocompleteOptions,
  GlobalSearchContent,
} from './GlobalSearchContent';

// cyclic imports fix
// eslint-disable-next-line no-unused-vars
const _dont_delete_me = App;

const PREFERRED_DARK_THEME_KEY = 'headlampPreferredDarkTheme';
const REMEMBER_THEME_CHOICES_KEY = 'headlampRememberThemeChoices';

function renderSearch(withCluster = false) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestContext routerMap={withCluster ? { cluster: 'test' } : undefined} urlPrefix="/c">
        <GlobalSearchContent defaultValue="" maxWidth={500} onBlur={() => {}} />
      </TestContext>
    </QueryClientProvider>
  );
}

async function pickThemeFromSearch(name: string) {
  await userEvent.type(screen.getByRole('combobox'), name);
  await userEvent.click(await screen.findByRole('option', { name: `Theme ${name}` }));
}

describe('GlobalSearchContent theme actions', () => {
  beforeEach(() => {
    localStorage.clear();
    store.dispatch(setTheme('Light'));
  });

  afterEach(() => {
    localStorage.clear();
    store.dispatch(
      setConfig({ clusters: store.getState().config.clusters, forceTheme: undefined })
    );
  });

  it('remembers a theme picked from search as the quick swap preference', async () => {
    renderSearch();

    await pickThemeFromSearch('Lights Out');

    expect(store.getState().theme.name).toBe('Lights Out');
    expect(localStorage.getItem(PREFERRED_DARK_THEME_KEY)).toBe('Lights Out');
  });

  it('does not store a preference when remember mode is off', async () => {
    localStorage.setItem(REMEMBER_THEME_CHOICES_KEY, 'false');
    renderSearch();

    await pickThemeFromSearch('Lights Out');

    expect(store.getState().theme.name).toBe('Lights Out');
    expect(localStorage.getItem(PREFERRED_DARK_THEME_KEY)).toBeNull();
  });

  it('does not offer to switch themes while a theme is forced', async () => {
    store.dispatch(setConfig({ clusters: store.getState().config.clusters, forceTheme: 'Dark' }));
    renderSearch();

    await userEvent.type(screen.getByRole('combobox'), 'Lights Out');

    await expect(
      screen.findByRole('option', { name: 'Theme Lights Out' }, { timeout: 500 })
    ).rejects.toThrow();
    expect(localStorage.getItem(PREFERRED_DARK_THEME_KEY)).toBeNull();
  });
});

describe('GlobalSearchContent virtualized navigation', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('scrolls the virtualized recent list as arrow keys move its highlight', async () => {
    const recentIds = Object.values(getDefaultRoutes())
      .filter(route => route.name && !route.path.includes(':') && !route.disabled)
      .map(route => route.path)
      .slice(0, 12);
    expect(recentIds).toHaveLength(12);
    localStorage.setItem(
      'search-recent-items',
      JSON.stringify(Object.fromEntries(recentIds.map((id, index) => [id, index + 1])))
    );
    const scrollToItem = vi.spyOn(FixedSizeList.prototype, 'scrollToItem');

    renderSearch(true);
    const input = screen.getByRole('combobox');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(10));
    scrollToItem.mockClear();

    for (let i = 0; i < 11; i++) {
      await userEvent.type(input, '{arrowdown}');
    }

    expect(scrollToItem).toHaveBeenLastCalledWith(11);
  });

  it('scrolls an auto-highlighted first result after the query replaces recent items', async () => {
    const recentIds = Object.values(getDefaultRoutes())
      .filter(route => route.name && !route.path.includes(':') && !route.disabled)
      .map(route => route.path)
      .slice(0, 12);
    localStorage.setItem(
      'search-recent-items',
      JSON.stringify(Object.fromEntries(recentIds.map((id, index) => [id, index + 1])))
    );
    const scrollToItem = vi.spyOn(FixedSizeList.prototype, 'scrollToItem');

    renderSearch(true);
    const input = screen.getByRole('combobox');
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(10));
    await userEvent.type(input, '{arrowdown}');
    scrollToItem.mockClear();

    await userEvent.type(input, 'Light');

    expect(scrollToItem).toHaveBeenCalledWith(0);
  });

  it('looks up highlights in the flattened rendered order rather than the source options', () => {
    const sourceOptions = [{ id: 'first' }, { id: 'filtered-out' }, { id: 'grouped-first' }];
    const renderedOptions = flattenAutocompleteOptions([
      { group: 'recent', options: [{ ...sourceOptions[2] }] },
      { group: 'other', options: [{ ...sourceOptions[0] }] },
    ]);

    expect(findRenderedOptionIndex(sourceOptions, sourceOptions[2])).toBe(2);
    expect(findRenderedOptionIndex(renderedOptions, sourceOptions[2])).toBe(0);
  });

  it('prefers object identity when rendered options share an ID', () => {
    const renderedOptions = [{ id: 'shared-route' }, { id: 'other-route' }, { id: 'shared-route' }];

    expect(findRenderedOptionIndex(renderedOptions, renderedOptions[2])).toBe(2);
    expect(findRenderedOptionIndex(renderedOptions, { ...renderedOptions[2] })).toBe(0);
  });
});

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="current-location">{location.pathname + location.search}</div>;
}

function renderSearchWithLocation(routerMap?: Record<string, string>, urlPrefix = '/c') {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TestContext routerMap={routerMap} urlPrefix={urlPrefix}>
        <LocationDisplay />
        <GlobalSearchContent defaultValue="" maxWidth={500} onBlur={() => {}} />
      </TestContext>
    </QueryClientProvider>
  );
}

describe('GlobalSearchContent navigation and reactive options', () => {
  const originalClusters = store.getState().config.clusters;
  const originalDrawerEnabled = store.getState().drawerMode.isDetailDrawerEnabled;

  beforeEach(() => {
    localStorage.clear();
    store.dispatch(setDetailDrawerEnabled(false));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
    localStorage.clear();
    store.dispatch(setConfig({ clusters: originalClusters, forceTheme: undefined }));
    store.dispatch(setDetailDrawerEnabled(originalDrawerEnabled));
    store.dispatch(
      setRoute({
        path: '/custom-global-search-page',
        name: 'Custom Search Page',
        sidebar: null,
        useClusterURL: false,
        disabled: true,
        component: () => null,
      })
    );
  });

  it('navigates Endpoints search results to the details route instead of the list route', async () => {
    window.history.replaceState({}, '', '/c/test/workloads');
    const endpointsItem = new Endpoints(
      {
        apiVersion: 'v1',
        kind: 'Endpoints',
        metadata: { name: 'api-ep', namespace: 'default', uid: 'ep-uid-1' },
      } as any,
      'test'
    );
    vi.spyOn(KubeObject, 'useList').mockImplementation(function (this: KubeObjectClass) {
      if (this === Endpoints) {
        return { items: [endpointsItem], isFetching: false, data: [endpointsItem] } as any;
      }
      return { items: null, isFetching: false, data: null } as any;
    });

    renderSearchWithLocation({ cluster: 'test' });
    await userEvent.type(screen.getByRole('combobox'), 'api-ep');
    await userEvent.click(await screen.findByRole('option', { name: /Endpoints • default/ }));

    expect(screen.getByTestId('current-location').textContent).toBe(
      '/c/test/endpoints/default/api-ep'
    );
  });

  it('prioritizes the item cluster when clicking a multi-cluster search result', async () => {
    window.history.replaceState({}, '', '/c/clusterA+clusterB/workloads');
    const podInClusterB = new Pod(
      {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { name: 'worker-b', namespace: 'prod', uid: 'pod-uid-b' },
      } as any,
      'clusterB'
    );
    vi.spyOn(KubeObject, 'useList').mockImplementation(function (this: KubeObjectClass) {
      if (this === Pod) {
        return { items: [podInClusterB], isFetching: false, data: [podInClusterB] } as any;
      }
      return { items: null, isFetching: false, data: null } as any;
    });

    renderSearchWithLocation({ cluster: 'clusterA+clusterB' });
    await userEvent.type(screen.getByRole('combobox'), 'worker-b');
    await userEvent.click(await screen.findByRole('option', { name: /Pod • prod/ }));

    expect(screen.getByTestId('current-location').textContent).toBe(
      '/c/clusterB+clusterA/pods/prod/worker-b'
    );
  });

  it('respects toggling detail drawer mode without remounting', async () => {
    window.history.replaceState({}, '', '/c/clusterA+clusterB/workloads');
    const podInClusterB = new Pod(
      {
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { name: 'drawer-pod', namespace: 'prod', uid: 'pod-uid-drawer' },
      } as any,
      'clusterB'
    );
    vi.spyOn(KubeObject, 'useList').mockImplementation(function (this: KubeObjectClass) {
      if (this === Pod) {
        return { items: [podInClusterB], isFetching: false, data: [podInClusterB] } as any;
      }
      return { items: null, isFetching: false, data: null } as any;
    });
    const launchSpy = vi.spyOn(Activity, 'launch').mockImplementation(() => {});

    renderSearchWithLocation({ cluster: 'clusterA+clusterB' });
    act(() => {
      store.dispatch(setDetailDrawerEnabled(true));
    });

    await userEvent.type(screen.getByRole('combobox'), 'drawer-pod');
    await userEvent.click(await screen.findByRole('option', { name: /Pod • prod/ }));

    expect(launchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'pod-uid-drawer',
        cluster: 'clusterB',
      })
    );
    expect(screen.getByTestId('current-location').textContent).toBe('/c/clusterA+clusterB');
  });

  it('updates cluster search options when clusters load or change after mount', async () => {
    store.dispatch(setConfig({ clusters: { alpha: { name: 'alpha' } as any } }));
    renderSearchWithLocation();

    act(() => {
      store.dispatch(
        setConfig({
          clusters: {
            alpha: { name: 'alpha' } as any,
            beta: { name: 'beta' } as any,
          },
        })
      );
    });

    await userEvent.type(screen.getByRole('combobox'), 'beta');
    await userEvent.click(await screen.findByRole('option', { name: 'Cluster beta' }));

    expect(screen.getByTestId('current-location').textContent).toBe('/c/beta');
  });

  it('updates route search options when routes are registered after mount', async () => {
    renderSearchWithLocation(undefined, '');

    act(() => {
      store.dispatch(
        setRoute({
          path: '/custom-global-search-page',
          name: 'Custom Search Page',
          sidebar: null,
          useClusterURL: false,
          component: () => null,
        })
      );
    });

    await userEvent.type(screen.getByRole('combobox'), 'Custom Search Page');
    await userEvent.click(await screen.findByRole('option', { name: 'Page Custom Search Page' }));

    expect(screen.getByTestId('current-location').textContent).toBe('/custom-global-search-page');
  });
});
