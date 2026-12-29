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

import * as __rstestActual0 from 'react' with { rstest: 'importActual' };
import * as __rstestActual1 from '../../stateless/' with { rstest: 'importActual' };
import * as __rstestActual2 from '../../lib/themes' with { rstest: 'importActual' };
import * as __rstestActual3 from '../../lib/storage' with { rstest: 'importActual' };
import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import React from 'react';

import {
  getBackstageToken,
  setRuntimeBackstageOrigins,
} from '../../helpers/backstageMessageReceiver';
import { pluginsLoaded } from '../../plugin/pluginsSlice';
import { setConfig, setStatelessConfig, setStatelessConfigError } from '../../redux/configSlice';
import reducers from '../../redux/reducers/reducers';
import store from '../../redux/stores/store';
import { uiSlice } from '../../redux/uiSlice';
import { TestContext } from '../../test';
import { applyAdminTheme, applyBackendThemeConfig } from './themeSlice';

const { mockRouteMount } = rstest.hoisted(() => ({ mockRouteMount: testRunner.fn() }));

rstest.mock('../../lib/k8s/api/v1/clusterRequests', () => ({
  request: testRunner.fn(),
}));

rstest.mock('../../helpers/isBackstage', () => ({
  isBackstage: testRunner.fn(() => true),
}));

rstest.mock('../../lib/cluster', () => ({
  getCluster: testRunner.fn(() => null),
  getSelectedClusters: testRunner.fn(() => []),
}));

rstest.mock('../../lib/storage', () => {
  const actual = (__rstestActual3) as Record<string, any>;
  return {
    ...actual,
    getSavedNamespaces: testRunner.fn(() => []),
  };
});

rstest.mock('../../lib/themes', () => {
  const actual = (__rstestActual2) as Record<string, any>;
  return {
    ...actual,
    getUserSelectedThemeName: testRunner.fn(() => null),
  };
});

rstest.mock('../../stateless/', () => {
  const actual = (__rstestActual1) as Record<string, any>;
  return {
    ...actual,
    fetchStatelessClusterKubeConfigs: testRunner.fn(),
  };
});

rstest.mock('../../lib/k8s', () => ({
  useCluster: testRunner.fn(() => null),
  useClustersConf: testRunner.fn(() => ({})),
  useSelectedClusters: testRunner.fn(() => []),
}));

rstest.mock('../../settings/fetchClusterSettings', () => ({
  useClusterDefinedSettings: testRunner.fn(),
}));

rstest.mock('../../settings/useAdminSettings', () => ({
  useSetting: testRunner.fn(() => ({ value: '', disabled: false, hidden: false })),
}));

rstest.mock('../Sidebar', () => ({
  default: () => null,
  NavigationTabs: () => null,
}));

rstest.mock('./TopBar', () => ({ default: () => <div data-testid="topbar" /> }));
rstest.mock('./RouteSwitcher', () => {
  const ReactModule = __rstestActual0;
  return {
    default: function MockRouteSwitcher({ requiresToken }: { requiresToken: () => boolean }) {
      ReactModule.useEffect(() => mockRouteMount(), []);
      return <div data-testid="route-switcher" data-requires-token={String(requiresToken())} />;
    },
  };
});
rstest.mock('./VersionDialog', () => ({ default: () => null }));
rstest.mock('./AllowedNamespacesSelectorGate', () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="allowed-namespaces-gate">{children}</div>
  ),
  AllowedNamespacesSelectorProvider: ({
    clusters,
    children,
  }: {
    clusters: string[];
    children: React.ReactNode;
  }) => (
    <div data-testid="allowed-namespaces-provider" data-clusters={clusters.join(',')}>
      {children}
    </div>
  ),
}));
rstest.mock('./ResourceShortcuts', () => ({ default: () => null }));
rstest.mock('./Settings/ShortcutsSettings', () => ({ default: () => null }));
rstest.mock('../activity/Activity', () => ({ ActivitiesRenderer: () => null }));
rstest.mock('../common/ActionsNotifier', () => ({ default: () => null }));
rstest.mock('../common/AlertNotification', () => ({ default: () => null }));
rstest.mock('../common/Resource/DetailsDrawer', () => ({ default: () => null }));
rstest.mock('../common', () => ({
  ErrorPage: () => <div data-testid="error-page" />,
  Loader: ({ title }: { title: string }) => <div data-testid="loader">{title}</div>,
}));

import { isBackstage } from '../../helpers/isBackstage';
import { getCluster, getSelectedClusters } from '../../lib/cluster';
import { useCluster, useClustersConf, useSelectedClusters } from '../../lib/k8s';
import { request } from '../../lib/k8s/api/v1/clusterRequests';
import { getSavedNamespaces } from '../../lib/storage';
import { getUserSelectedThemeName } from '../../lib/themes';
import { useSetting } from '../../settings/useAdminSettings';
import { fetchStatelessClusterKubeConfigs } from '../../stateless/';
import Layout, { initialSettingsPreparationTarget } from './Layout';

function renderLayout(
  urlPrefix?: string,
  customStore?: ReturnType<typeof configureStore>,
  urlSearchParams?: Record<string, string>
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <TestContext urlPrefix={urlPrefix} urlSearchParams={urlSearchParams} store={customStore}>
        <Layout />
      </TestContext>
    </QueryClientProvider>
  );
}

describe('Layout Backstage readiness and message receiver', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setRuntimeBackstageOrigins(undefined);
    store.dispatch(setConfig({ clusters: null, backstageOrigin: '' }));
    testRunner.clearAllMocks();
    testRunner.mocked(isBackstage).mockReturnValue(true);
    testRunner.mocked(request).mockResolvedValue({ clusters: [] });
    testRunner.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
  });

  afterEach(() => {
    setRuntimeBackstageOrigins(undefined);
    store.dispatch(setConfig({ clusters: null, backstageOrigin: '' }));
    testRunner.useRealTimers();
    testRunner.unstubAllEnvs();
    testRunner.restoreAllMocks();
    localStorage.clear();
  });

  it('notifies the single configured origin once', async () => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', 'https://backstage.example.com');

    await act(async () => {
      renderLayout();
    });

    expect(window.parent.postMessage).toHaveBeenCalledTimes(1);
    expect(window.parent.postMessage).toHaveBeenCalledWith(
      { type: 'HEADLAMP_READY' },
      'https://backstage.example.com'
    );
  });

  it('notifies every configured origin once each', async () => {
    testRunner.stubEnv(
      'REACT_APP_BACKSTAGE_ORIGIN',
      'https://backstage.example.com,https://other-backstage.example.com'
    );

    await act(async () => {
      renderLayout();
    });

    expect(window.parent.postMessage).toHaveBeenCalledTimes(2);
    expect(window.parent.postMessage).toHaveBeenCalledWith(
      { type: 'HEADLAMP_READY' },
      'https://backstage.example.com'
    );
    expect(window.parent.postMessage).toHaveBeenCalledWith(
      { type: 'HEADLAMP_READY' },
      'https://other-backstage.example.com'
    );
  });

  it('sends nothing when no origin is configured', async () => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', '');

    await act(async () => {
      renderLayout();
    });

    expect(window.parent.postMessage).not.toHaveBeenCalled();
  });

  it('announces readiness and receives credentials for asynchronous single-cluster /config', async () => {
    testRunner.stubEnv('REACT_APP_BACKSTAGE_ORIGIN', '');

    let resolveConfig!: (value: unknown) => void;
    testRunner.mocked(request).mockReturnValue(
      new Promise(resolve => {
        resolveConfig = resolve;
      })
    );

    renderLayout();
    expect(window.parent.postMessage).not.toHaveBeenCalled();

    await act(async () => {
      resolveConfig({
        clusters: [{ name: 'single-cluster', server: 'https://cluster.example.com' }],
        backstageOrigin: 'https://runtime-backstage.example.com/',
      });
    });

    expect(window.parent.postMessage).toHaveBeenCalledTimes(1);
    expect(window.parent.postMessage).toHaveBeenCalledWith(
      { type: 'HEADLAMP_READY' },
      'https://runtime-backstage.example.com'
    );

    testRunner.useFakeTimers();
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'BACKSTAGE_AUTH_TOKEN', payload: { token: 'runtime-token' } },
        origin: 'https://runtime-backstage.example.com',
      })
    );
    await testRunner.runAllTimersAsync();

    expect(getBackstageToken()).toBe('runtime-token');
  });
});

describe('Layout rendering, config merging, and theme handling', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    setRuntimeBackstageOrigins(undefined);
    testRunner.mocked(isBackstage).mockReturnValue(false);
    testRunner.mocked(getSelectedClusters).mockReturnValue([]);
    testRunner.mocked(getCluster).mockReturnValue(null);
    testRunner.mocked(getSavedNamespaces).mockReturnValue([]);
    testRunner.mocked(getUserSelectedThemeName).mockReturnValue(undefined as any);
    testRunner.mocked(useCluster).mockReturnValue(null);
    testRunner.mocked(useClustersConf).mockReturnValue({});
    testRunner.mocked(useSelectedClusters).mockReturnValue([]);
    testRunner.mocked(useSetting).mockReturnValue({ value: '', disabled: false, hidden: false });
    store.dispatch(pluginsLoaded());
    store.dispatch(applyBackendThemeConfig({}));
    store.dispatch(uiSlice.actions.setIsFullWidth(false));
    store.dispatch(
      setConfig({
        clusters: null,
        clusterSources: [],
        isDynamicClusterEnabled: false,
        defaultLightTheme: undefined,
        defaultDarkTheme: undefined,
        forceTheme: undefined,
        backstageOrigin: '',
      })
    );
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessConfigError(null));
    testRunner.clearAllMocks();
    testRunner.mocked(isBackstage).mockReturnValue(false);
    testRunner.mocked(request).mockResolvedValue({ clusters: [] });
  });

  afterEach(() => {
    delete (window as { desktopApi?: unknown }).desktopApi;
    store.dispatch(
      setConfig({
        clusters: null,
        clusterSources: [],
        isDynamicClusterEnabled: false,
        defaultLightTheme: undefined,
        defaultDarkTheme: undefined,
        forceTheme: undefined,
        backstageOrigin: '',
      })
    );
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessConfigError(null));
    testRunner.restoreAllMocks();
  });

  it('renders Layout when plugins are loaded and theme config is ready', () => {
    const { getByTestId } = renderLayout();
    expect(getByTestId('route-switcher')).toBeTruthy();
  });

  it('dispatches applyBackendThemeConfig on fetchConfig error when theme config is not ready', async () => {
    const customStore = configureStore({
      reducer: reducers,
      preloadedState: {
        ...store.getState(),
        theme: {
          ...store.getState().theme,
          backendConfigReady: false,
        },
      },
    });
    let rejectRequest: (err: Error) => void = () => {};
    testRunner.mocked(request).mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRequest = reject;
      })
    );

    const { getByTestId } = renderLayout(undefined, customStore);
    expect(getByTestId('loader')).toBeTruthy();

    await act(async () => {
      rejectRequest(new Error('network error'));
    });

    await waitFor(() => {
      expect(getByTestId('route-switcher')).toBeTruthy();
    });
    expect(customStore.getState().theme.backendConfigReady).toBe(true);
    expect(testRunner.mocked(request)).toHaveBeenCalled();
  });

  it('merges updated cluster configs, preserves useToken, merges stateless clusters, and fetches dynamic clusters', async () => {
    store.dispatch(
      setConfig({
        clusters: {
          existing: {
            name: 'existing',
            server: 'https://old.example.com',
            auth_type: '',
            useToken: false,
          },
        },
        backstageOrigin: '',
        clusterSources: [],
      })
    );
    store.dispatch(
      setStatelessConfig({
        statelessClusters: {
          stateless1: {
            name: 'stateless1',
            server: 'https://stateless.example.com',
            auth_type: '',
          },
        },
      })
    );

    testRunner.mocked(request).mockResolvedValue({
      clusters: [{ name: 'existing', server: 'https://new.example.com' }],
      clusterSources: [{ source: 'kubeconfig' }],
      adminSettings: { theme: 'dark' },
      isDynamicClusterEnabled: true,
      defaultLightTheme: 'light',
      defaultDarkTheme: 'dark',
      forceTheme: false,
    });

    await act(async () => {
      renderLayout();
    });

    const state = store.getState().config;
    expect(state.clusters?.existing?.server).toBe('https://new.example.com');
    expect(state.clusters?.existing?.useToken).toBe(false);
    expect(state.clusters?.stateless1?.name).toBe('stateless1');
    expect(testRunner.mocked(fetchStatelessClusterKubeConfigs)).toHaveBeenCalled();
  });

  it('does not overwrite config when fetched config is identical', async () => {
    const cluster = { name: 'same', server: 'https://same.example.com', auth_type: '' };
    store.dispatch(
      setConfig({
        clusters: { same: cluster },
        backstageOrigin: '',
        clusterSources: [],
      })
    );
    const initialClusters = store.getState().config.clusters;

    testRunner.mocked(request).mockResolvedValue({
      clusters: [cluster],
      clusterSources: [],
    });

    await act(async () => {
      renderLayout();
    });

    expect(testRunner.mocked(request)).toHaveBeenCalled();
    expect(store.getState().config.clusters).toBe(initialClusters);
  });

  it('applies admin theme when restricted, or falls back to user theme when unrestricted, and skips when forceTheme is set', async () => {
    testRunner.mocked(request).mockRejectedValue(new Error('skip config fetch'));
    testRunner.mocked(useSetting).mockReturnValue({ value: 'dark', disabled: true, hidden: false });
    await act(async () => {
      renderLayout();
    });
    expect(store.getState().theme.name).toBe('dark');

    testRunner.mocked(useSetting).mockReturnValue({ value: 'dark', disabled: false, hidden: false });
    testRunner.mocked(getUserSelectedThemeName).mockReturnValue('light');
    await act(async () => {
      renderLayout();
    });
    expect(store.getState().theme.name).toBe('light');

    store.dispatch(applyAdminTheme('light'));
    store.dispatch(setConfig({ clusters: null, forceTheme: 'light' }));
    testRunner.mocked(useSetting).mockReturnValue({ value: 'dark', disabled: true, hidden: false });
    await act(async () => {
      renderLayout();
    });
    expect(store.getState().theme.name).toBe('light');
  });

  it('keeps the routed subtree mounted while cluster configuration becomes available', async () => {
    testRunner.mocked(useClustersConf).mockReturnValue(null);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <Layout />
        </TestContext>
      </QueryClientProvider>
    );
    const view = render(tree());

    expect(mockRouteMount).not.toHaveBeenCalled();

    testRunner.mocked(useCluster).mockReturnValue('cluster-a');
    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': { name: 'cluster-a' } } as any);
    await act(async () => {
      view.rerender(tree());
    });

    expect(mockRouteMount).toHaveBeenCalledTimes(1);
  });

  it('reports a failed initial configuration request without mounting routes', async () => {
    testRunner.mocked(useClustersConf).mockReturnValue(null);
    testRunner.mocked(request).mockRejectedValue(new Error('connection refused'));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <TestContext>
          <Layout />
        </TestContext>
      </QueryClientProvider>
    );
    const view = render(tree());

    expect(await view.findByTestId('error-page')).toBeInTheDocument();
    expect(view.queryByTestId('loader')).not.toBeInTheDocument();
    expect(mockRouteMount).not.toHaveBeenCalled();

    testRunner.mocked(useClustersConf).mockReturnValue({ 'cluster-a': { name: 'cluster-a' } } as any);
    await act(async () => {
      view.rerender(tree());
    });

    expect(view.queryByTestId('error-page')).not.toBeInTheDocument();
    expect(mockRouteMount).toHaveBeenCalledTimes(1);
  });

  it('keeps a direct settings target actionable when initial configuration fails', async () => {
    testRunner.mocked(useClustersConf).mockReturnValue(null);
    testRunner.mocked(request).mockRejectedValue(new Error('connection refused'));

    const view = renderLayout('/settings/cluster', undefined, { c: 'cluster-a' });

    expect(
      await view.findByRole('heading', { name: 'Could not open cluster' })
    ).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(mockRouteMount).not.toHaveBeenCalled();
  });

  it('stops observing a loaded settings target when its selector is cleared', () => {
    const target = 'cluster-a';
    const clusters = { [target]: { name: target, auth_type: '' } };

    expect(initialSettingsPreparationTarget(target, true, null)).toEqual([target]);
    expect(initialSettingsPreparationTarget(target, true, clusters)).toBeUndefined();
    expect(initialSettingsPreparationTarget(null, true, clusters)).toBeUndefined();
  });

  it('reports an initial stored-config failure with Retry and Back actions', async () => {
    store.dispatch(setConfig({ clusters: {}, isDynamicClusterEnabled: true }));
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessConfigError('stored configuration unavailable'));
    testRunner.mocked(useCluster).mockReturnValue('cluster-a');
    testRunner.mocked(getCluster).mockReturnValue('cluster-a');
    testRunner.mocked(useClustersConf).mockReturnValue({});
    testRunner.mocked(useSelectedClusters).mockReturnValue(['cluster-a']);

    const view = renderLayout();

    expect(view.getByRole('heading', { name: 'Could not open cluster' })).toBeInTheDocument();
    expect(view.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(view.getByRole('link', { name: 'Back to clusters' })).toBeInTheDocument();
    expect(view.queryByTestId('loader')).not.toBeInTheDocument();
    expect(mockRouteMount).not.toHaveBeenCalled();
  });

  it('returns to the cluster chooser after an initial stored-config failure', () => {
    store.dispatch(setConfig({ clusters: {}, isDynamicClusterEnabled: true }));
    store.dispatch(setStatelessConfig({ statelessClusters: null }));
    store.dispatch(setStatelessConfigError('stored configuration unavailable'));
    testRunner.mocked(useCluster).mockReturnValue(null);
    testRunner.mocked(getCluster).mockReturnValue(null);
    testRunner.mocked(useClustersConf).mockReturnValue({});
    testRunner.mocked(useSelectedClusters).mockReturnValue([]);

    const view = renderLayout();

    expect(view.queryByRole('heading', { name: 'Could not open cluster' })).not.toBeInTheDocument();
    expect(view.queryByTestId('loader')).not.toBeInTheDocument();
    expect(view.getByTestId('route-switcher')).toBeInTheDocument();
  });

  it('mounts routes only once browser-stored clusters have loaded', async () => {
    store.dispatch(setConfig({ clusters: {}, isDynamicClusterEnabled: true }));
    const view = renderLayout('/project/create-yaml');

    expect(view.getByTestId('loader')).toBeInTheDocument();
    expect(mockRouteMount).not.toHaveBeenCalled();

    await act(async () => {
      store.dispatch(setStatelessConfig({ statelessClusters: {} }));
    });

    expect(view.getByTestId('route-switcher')).toBeInTheDocument();
    expect(mockRouteMount).toHaveBeenCalledTimes(1);
  });

  it('does not remount a project route when more cluster configuration arrives', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={queryClient}>
        <TestContext urlPrefix="/project/my-proj">
          <Layout />
        </TestContext>
      </QueryClientProvider>
    );
    const view = render(tree());
    expect(mockRouteMount).toHaveBeenCalledTimes(1);

    testRunner.mocked(useClustersConf).mockReturnValue({
      'cluster-a': { name: 'cluster-a' },
      'cluster-b': { name: 'cluster-b' },
    } as any);
    await act(async () => {
      view.rerender(tree());
    });

    expect(mockRouteMount).toHaveBeenCalledTimes(1);
  });

  it('loads saved namespaces when cluster is active and renders AllowedNamespacesSelectorGate for selected clusters', async () => {
    testRunner.mocked(request).mockRejectedValue(new Error('skip config fetch'));
    testRunner.mocked(useCluster).mockReturnValue('my-cluster');
    testRunner.mocked(getSavedNamespaces).mockReturnValue(['default', 'kube-system']);
    testRunner.mocked(useClustersConf).mockReturnValue({
      'my-cluster': { name: 'my-cluster', useToken: false } as any,
      'other-cluster': { name: 'other-cluster' } as any,
    });
    testRunner.mocked(useSelectedClusters).mockReturnValue(['my-cluster']);
    testRunner.mocked(getCluster).mockReturnValue('my-cluster');

    store.dispatch(
      setConfig({
        clusters: {
          'my-cluster': { name: 'my-cluster', auth_type: '', useToken: false },
        },
      })
    );

    let result!: ReturnType<typeof renderLayout>;
    await act(async () => {
      result = renderLayout('/project/my-proj');
    });

    expect(testRunner.mocked(getSavedNamespaces)).toHaveBeenCalledWith('my-cluster');
    const provider = result.getByTestId('allowed-namespaces-provider');
    // Project views resolve every configured cluster themselves, so Layout only
    // resolves URL-derived clusters and cluster config can't change the route gate.
    expect(provider.getAttribute('data-clusters')).toBe('my-cluster');
    expect(result.getByTestId('route-switcher').getAttribute('data-requires-token')).toBe('false');
  });

  it('renders up to 2 ClusterNotFoundPopup alerts for missing URL clusters and handles desktopApi link', async () => {
    testRunner.mocked(useClustersConf).mockReturnValue({
      valid: { name: 'valid' } as any,
    });
    testRunner.mocked(getSelectedClusters).mockReturnValue(['missing-1', 'missing-2', 'missing-3']);
    (window as { desktopApi?: unknown }).desktopApi = {};
    store.dispatch(uiSlice.actions.setIsFullWidth(true));

    let result!: ReturnType<typeof renderLayout>;
    await act(async () => {
      result = renderLayout();
    });

    expect(result.getByText(/missing-1/)).toBeTruthy();
    expect(result.getByText(/missing-2/)).toBeTruthy();
    expect(result.queryByText(/missing-3/)).toBeNull();
    const links = result.getAllByText('Choose another cluster');
    expect(links[0].closest('a')?.getAttribute('href')).toBe('#');
  });

  it('renders UI panels on left, top, bottom, and right sides', async () => {
    const customStore = configureStore({
      reducer: reducers,
      preloadedState: store.getState(),
    });
    customStore.dispatch(
      uiSlice.actions.addUIPanel({
        id: 'panel-l',
        side: 'left',
        component: () => <div data-testid="p-left" />,
      })
    );
    customStore.dispatch(
      uiSlice.actions.addUIPanel({
        id: 'panel-t',
        side: 'top',
        component: () => <div data-testid="p-top" />,
      })
    );
    customStore.dispatch(
      uiSlice.actions.addUIPanel({
        id: 'panel-b',
        side: 'bottom',
        component: () => <div data-testid="p-bottom" />,
      })
    );
    customStore.dispatch(
      uiSlice.actions.addUIPanel({
        id: 'panel-r',
        side: 'right',
        component: () => <div data-testid="p-right" />,
      })
    );

    let result!: ReturnType<typeof renderLayout>;
    await act(async () => {
      result = renderLayout(undefined, customStore);
    });

    expect(result.getByTestId('p-left')).toBeTruthy();
    expect(result.getByTestId('p-top')).toBeTruthy();
    expect(result.getByTestId('p-bottom')).toBeTruthy();
    expect(result.getByTestId('p-right')).toBeTruthy();
  });
});
